/**
 * Read-only fallback lookup of a goose turn's assistant reply text from
 * `~/.local/share/goose/sessions/sessions.db`.
 *
 * When honkd's side-connection `_goose/unstable/session/export` fails or times
 * out (e.g., on a very large session), honkd emits `turn.ended` with `final_text`
 * omitted/null even though goose committed the assistant reply to SQLite.
 * Scanning only the tail of `messages` for the session by `id DESC` is an
 * O(log N + K) index lookup (<5ms even on multi-GB DBs) and matches
 * `honk_wire::export::turn_text` semantics: find the last user-visible,
 * non-steer, non-toolResponse client prompt matching `promptText`, then
 * concatenate user-visible assistant text blocks up to the next client prompt.
 *
 * Returns:
 * - non-empty string: recovered assistant reply text
 * - `""`: matching prompt found and at least one assistant message followed,
 *   all with empty user-visible text (confirmed empty reply)
 * - `undefined`: could not confirm (missing/locked DB, prompt not found in the
 *   tail window, or no assistant message after the prompt). Every failure fails
 *   open so DB trouble never blocks notification delivery.
 */

import BetterSqlite3 from "better-sqlite3";
import { defaultGooseSessionsDbPath } from "./model-lookup.js";

const MAX_SCAN_MESSAGES = 1000;
const HONKD_MAX_TEXT_BYTES = 256 * 1024;

const loggedErrors = new Set<string>();

function warnOnce(key: string, message: string, err: unknown): void {
  if (loggedErrors.has(key)) return;
  loggedErrors.add(key);
  console.warn(`[goose-turn-text-lookup] ${message}:`, err instanceof Error ? err.message : String(err));
}

interface RawMessageRow {
  id: number;
  role: string;
  content_json: string;
  metadata_json: string | null;
}

interface ParsedMessage {
  role: string;
  content: unknown[];
  meta: Record<string, unknown> | null;
}

function parseJsonSafe(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isMessageUserVisible(meta: Record<string, unknown> | null): boolean {
  if (!meta) return true;
  if (meta.userVisible === false) return false;
  if (meta.user_visible === false) return false;
  return true;
}

function isContentUserVisible(block: unknown): boolean {
  if (!block || typeof block !== "object") return false;
  const annotations = (block as { annotations?: unknown }).annotations;
  if (annotations && typeof annotations === "object") {
    const audience = (annotations as { audience?: unknown }).audience;
    if (Array.isArray(audience)) {
      return audience.includes("user");
    }
  }
  return true;
}

function isSteerMessage(meta: Record<string, unknown> | null): boolean {
  return meta?.steer === true;
}

function hasToolResponseBlock(content: unknown[]): boolean {
  return content.some((block) => {
    if (!block || typeof block !== "object") return false;
    const b = block as Record<string, unknown>;
    return (
      b.type === "toolResponse" ||
      b.type === "toolResult" ||
      b.toolResult !== undefined ||
      b.toolResponse !== undefined
    );
  });
}

function extractUserVisibleText(content: unknown[]): string {
  let text = "";
  for (const block of content) {
    if (!isContentUserVisible(block)) continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      text += b.text;
    }
  }
  return text;
}

function pushStep(out: string, segment: string): string {
  if (segment.length === 0) return out;
  if (out.length === 0) return segment;
  let trailing = 0;
  for (let i = out.length - 1; i >= 0 && trailing < 2 && out[i] === "\n"; i--) {
    trailing++;
  }
  return out + "\n".repeat(2 - trailing) + segment;
}

function promptMatches(dbUserText: string, hookPromptText: string, hookWasCapped: boolean): boolean {
  if (dbUserText === hookPromptText) return true;
  if (hookWasCapped && dbUserText.startsWith(hookPromptText)) return true;
  return false;
}

export function lookupGooseSessionTurnText(
  backendSessionId: string,
  promptText: string,
  dbPath: string = defaultGooseSessionsDbPath(),
): string | undefined {
  const sid = typeof backendSessionId === "string" ? backendSessionId.trim() : "";
  if (!sid || typeof promptText !== "string" || promptText.length === 0) {
    return undefined;
  }

  let db: BetterSqlite3.Database | undefined;
  try {
    db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 100");

    const rows = db
      .prepare(
        "SELECT id, role, content_json, metadata_json FROM messages " +
          "WHERE session_id = ? ORDER BY id DESC LIMIT ?",
      )
      .all(sid, MAX_SCAN_MESSAGES) as RawMessageRow[];

    if (rows.length === 0) return undefined;
    rows.reverse();

    const parsed: ParsedMessage[] = rows.map((r) => {
      const contentRaw = parseJsonSafe(r.content_json);
      const metaRaw = parseJsonSafe(r.metadata_json);
      return {
        role: r.role,
        content: Array.isArray(contentRaw) ? contentRaw : [],
        meta:
          metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw)
            ? (metaRaw as Record<string, unknown>)
            : null,
      };
    });

    // honkd caps prompt_text at 256 KiB UTF-8 on a char boundary (up to 4 bytes short).
    const hookWasCapped = Buffer.byteLength(promptText, "utf8") >= HONKD_MAX_TEXT_BYTES - 4;

    let matchIdx = -1;
    for (let i = 0; i < parsed.length; i++) {
      const msg = parsed[i]!;
      if (msg.role !== "user") continue;
      if (!isMessageUserVisible(msg.meta)) continue;
      if (isSteerMessage(msg.meta)) continue;
      if (hasToolResponseBlock(msg.content)) continue;
      if (promptMatches(extractUserVisibleText(msg.content), promptText, hookWasCapped)) {
        matchIdx = i;
      }
    }

    if (matchIdx === -1) return undefined;

    let out = "";
    let sawAssistant = false;
    for (let i = matchIdx + 1; i < parsed.length; i++) {
      const msg = parsed[i]!;
      if (!isMessageUserVisible(msg.meta)) continue;
      if (msg.role === "user" && !isSteerMessage(msg.meta) && !hasToolResponseBlock(msg.content)) {
        break;
      }
      if (msg.role === "assistant") {
        sawAssistant = true;
        out = pushStep(out, extractUserVisibleText(msg.content));
      }
    }

    return sawAssistant ? out : undefined;
  } catch (err) {
    const code = (err as { code?: string })?.code ?? "ERR";
    warnOnce(`${dbPath}:${code}`, `failed to read ${dbPath}`, err);
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}
