import os from "os";
import { openSync } from "fs";
import { spawn as nodeSpawn, type ChildProcess } from "child_process";
import { describeOcTagsFailure, type OcTagsRunner } from "./oc-tags";
import { isValidTag, truncate } from "./tag-ingest";
import { parseWhichLine } from "../tag-resolver";
import { coordinatorProgramOf, lookupSession, tagKeyFor, type TagKeySessionLookup } from "../tag-key";

/**
 * Budget for the `oc-tags which` behind tag inheritance. Same as the footer
 * resolver's: `which` never reads the message table, so a slow one means a
 * contended DB, and the launch confirmation should not wait 20s on it.
 */
export const INHERIT_WHICH_TIMEOUT_MS = 3_000;

/** stall-watch's tag for its own coordinator sessions. Never inherited. */
const COORDINATOR_OWN_TAG = "stall-watcher-runs";

/** Path of the log file shared with the home.base.nix shell wrapper. */
const AUTO_ATTACH_LOG_PATH = "/tmp/oc-auto-attach.log";

export type AutoAttachSpawn = (
  cmd: string,
  args: ReadonlyArray<string>,
  opts?: { stdio?: "ignore" | "inherit" | "pipe" | Array<"ignore" | "inherit" | "pipe" | number>; detached?: boolean },
) => ChildProcess;

/** Treat a bare word (no slashes, no ~) as ~/projects/<word> (or ~/Code/<word> on macOS). */
export function expandShorthand(dir: string): string {
  if (!dir.includes("/") && !dir.startsWith("~")) {
    const isDarwin = os.platform() === "darwin";
    return isDarwin ? `~/Code/${dir}` : `~/projects/${dir}`;
  }
  return dir;
}

/** Resolve leading `~` or `~/` to the user's home directory. */
export function resolveHome(dir: string): string {
  if (dir === "~") return os.homedir();
  if (dir.startsWith("~/")) return os.homedir() + dir.slice(1);
  return dir;
}

/**
 * Last non-empty line, which for a Python traceback is the only useful one.
 *
 * Truncated with tag-ingest's surrogate-safe helper rather than slice(): a lone
 * surrogate makes the JSON body invalid UTF-8 and the chat rejects the WHOLE
 * message with a 400 — and on this path that message is the one carrying the
 * session id.
 */
function lastLine(...candidates: Array<string | undefined>): string {
  for (const candidate of candidates) {
    const lines = (candidate ?? "").split("\n").map((l) => l.trim()).filter((l) => l !== "");
    if (lines.length > 0) return truncate(lines[lines.length - 1]!, 300);
  }
  return "";
}

/**
 * Tags the freshly launched session, and NEVER throws or rejects.
 *
 * Two invariants:
 *
 *  - **It cannot throw.** A throw would propagate out of launch ingestion to
 *    the poller, which skips the ack, and the redelivered launch is a DUPLICATE
 *    SESSION. Losing a launch — or doubling one — to a bookkeeping write is a
 *    strictly worse trade than losing the tag row.
 *  - **It always returns a line naming a reason.** Nobody reads stderr on a
 *    phone, so an unexplained failure here is simply invisible.
 */
export async function applyTag(
  tag: string,
  sessionId: string,
  runOcTags: OcTagsRunner | null | undefined,
  machineLabel: string,
  onTagged?: (sessionId: string) => void,
): Promise<string> {
  if (!isValidTag(tag)) {
    return `Tag not applied: invalid tag ${truncate(String(tag), 64)}`;
  }
  if (!runOcTags) {
    return `Tag not applied: oc-tags is not installed${machineLabel}.`;
  }

  try {
    // argv, never a command string, and `set -- <tag> <session-id>` — tag FIRST.
    const result = await runOcTags(["set", "--", tag, sessionId]);
    if (result.code !== 0) {
      return `Tag not applied: ${lastLine(result.stderr, result.stdout) || `oc-tags exited ${result.code}`}`;
    }
    try {
      onTagged?.(sessionId);
    } catch (err) {
      console.warn(`[launch-ingest] onTagged threw session=${sessionId}:`, err);
    }
    return lastLine(result.stdout) || `Tagged ${sessionId} as ${tag}`;
  } catch (err) {
    return `Tag not applied: ${describeOcTagsFailure(err)}`;
  }
}

export type ResolvedInheritedTag =
  | { kind: "none" }
  | { kind: "resolved"; tag: string; sourceSuffix: string; errorSuffix: string }
  | { kind: "unusable"; message: string };

/**
 * Resolves the context session's explicit tag WITHOUT writing to session-tags.
 * Used when the caller needs the tag before minting (e.g. to pass `--tag` to
 * the default-model hook) and then calls `applyResolvedInheritedTag` after the
 * session exists so `oc-tags which` is never run twice. NEVER throws.
 */
export async function resolveInheritedTag(
  input: LaunchTagInput,
  machineLabel: string,
): Promise<ResolvedInheritedTag> {
  const parent = input.inheritFromSessionId;
  try {
    if (parent === undefined) return { kind: "none" };
    if (typeof parent !== "string") {
      return { kind: "unusable", message: `Tag not inherited: invalid session id ${truncate(String(parent), 64)}` };
    }

    const row = lookupSession(parent, input.sessions);
    const coordinator = coordinatorProgramOf(row);
    if (coordinator) {
      if ("invalid" in coordinator) {
        return {
          kind: "unusable",
          message: `Tag not inherited: coordinator ${parent} has an unusable program tag ${truncate(coordinator.invalid, 64) || "(empty)"}`,
        };
      }
      return {
        kind: "resolved",
        tag: coordinator.program,
        sourceSuffix: `(program of coordinator ${parent})`,
        errorSuffix: `(inheriting the program of coordinator ${parent})`,
      };
    }

    const key = tagKeyFor(parent, input.sessions);
    if (!key.ok) {
      return { kind: "unusable", message: `Tag not inherited: ${key.reason}` };
    }
    const parentKey = key.key;
    const runWhich = input.runOcTagsWhich !== undefined ? input.runOcTagsWhich : input.runOcTags;
    if (!runWhich) {
      return { kind: "unusable", message: `Tag not inherited: oc-tags is not installed${machineLabel}.` };
    }

    let result;
    try {
      result = await runWhich(["which", "--", parentKey]);
    } catch (err) {
      return {
        kind: "unusable",
        message: `Tag not inherited from ${parent}: ${describeOcTagsFailure(err, INHERIT_WHICH_TIMEOUT_MS)}`,
      };
    }
    if (!result || result.code !== 0) {
      const reason = result ? lastLine(result.stderr, result.stdout) || `oc-tags exited ${result.code}` : "no result";
      return { kind: "unusable", message: `Tag not inherited from ${parent}: ${reason}` };
    }

    const which = parseWhichLine(String(result.stdout ?? ""));
    if (!which) {
      return { kind: "unusable", message: `Tag not inherited from ${parent}: could not read oc-tags which output` };
    }
    if (which.kind === undefined) {
      return {
        kind: "unusable",
        message: `Tag not inherited from ${parent}: oc-tags is too old to tell a session tag from a directory tag`,
      };
    }
    if (which.kind !== "session") {
      return { kind: "unusable", message: `No tag inherited: ${parent} has no session tag` };
    }
    if (which.tag === COORDINATOR_OWN_TAG) {
      return {
        kind: "unusable",
        message: `Tag not inherited: ${parent} is a stall-watch coordinator with no program binding; pass --tag`,
      };
    }

    const source = which.rootSessionId && which.rootSessionId !== parentKey ? which.rootSessionId : parent;
    return {
      kind: "resolved",
      tag: which.tag,
      sourceSuffix: `(inherited from ${source})`,
      errorSuffix: `(inheriting from ${source})`,
    };
  } catch (err) {
    console.warn(`[launch-ingest] tag inheritance lookup failed parent=${String(parent)}:`, err);
    return { kind: "unusable", message: `Tag not inherited: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Applies a pre-resolved inherited tag result and formats the confirmation line. NEVER throws. */
export async function applyResolvedInheritedTag(
  resolved: ResolvedInheritedTag,
  input: LaunchTagInput,
  sessionKey: string,
  machineLabel: string,
): Promise<string | null> {
  if (resolved.kind === "none") return null;
  if (resolved.kind === "unusable") return resolved.message;
  const line = await applyTag(resolved.tag, sessionKey, input.runOcTags, machineLabel, input.onTagged);
  return line.startsWith("Tag not applied")
    ? `${line} ${resolved.errorSuffix}`
    : `${line} ${resolved.sourceSuffix}`;
}

/**
 * Copies the context session's explicit tag onto the new session, and NEVER
 * throws or rejects.
 */
async function inheritTag(
  input: LaunchTagInput,
  sessionKey: string,
  machineLabel: string,
): Promise<string | null> {
  const resolved = await resolveInheritedTag(input, machineLabel);
  return applyResolvedInheritedTag(resolved, input, sessionKey, machineLabel);
}

/** What goose launch paths need to tag the new session. */
export interface LaunchTagInput {
  commandId: string;
  tag?: string;
  inheritFromSessionId?: string;
  /** This daemon's session rows: maps a gse_ context session to goose:<native>, and spots coordinators. */
  sessions?: TagKeySessionLookup;
  runOcTags?: OcTagsRunner | null;
  runOcTagsWhich?: OcTagsRunner | null;
  /** Called with the session-tags key once a tag is written. A throw is swallowed. */
  onTagged?: (sessionKey: string) => void;
}

/**
 * Tags a freshly launched session: an explicit `--tag` wins, otherwise the
 * context session's tag is inherited. Returns the line for the confirmation, or
 * null when there was nothing to do. NEVER throws.
 */
export async function tagLaunchedSession(
  input: LaunchTagInput,
  sessionKey: string,
  machineLabel: string,
): Promise<string | null> {
  try {
    const tagLine = input.tag === undefined
      ? await inheritTag(input, sessionKey, machineLabel)
      : await applyTag(input.tag, sessionKey, input.runOcTags, machineLabel, input.onTagged);
    if (tagLine) {
      const what = input.tag === undefined ? `inherit=${input.inheritFromSessionId}` : `tag=${input.tag}`;
      console.log(`[launch-ingest] tag commandId=${input.commandId} session=${sessionKey} ${what}: ${tagLine}`);
    }
    return tagLine;
  } catch (err) {
    console.warn(`[launch-ingest] tag step failed session=${sessionKey}:`, err);
    return null;
  }
}

export function autoAttach(
  sessionId: string,
  spawn?: AutoAttachSpawn,
): void {
  try {
    const spawnFn = spawn ?? nodeSpawn;
    const bin = process.env.OC_AUTO_ATTACH_BIN ?? "oc-auto-attach";
    let logFd: number | "ignore" = "ignore";
    try {
      logFd = openSync(AUTO_ATTACH_LOG_PATH, "a");
    } catch (logErr: unknown) {
      console.warn(`[launch-ingest] could not open ${AUTO_ATTACH_LOG_PATH}:`, logErr);
    }
    const child = spawnFn(bin, [sessionId], {
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    child.on?.("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") {
        console.warn(`[launch-ingest] auto-attach spawn failed (async):`, err);
      }
    });
    child.unref?.();
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.warn(`[launch-ingest] auto-attach spawn failed (sync):`, err);
    }
  }
}
