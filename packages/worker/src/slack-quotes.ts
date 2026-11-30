export interface StoredQuotePassage {
  header: string;
  lines: string[];
  first: boolean;
  prefill?: string;
  prefillSource?: "notes" | "draft";
}

export interface StoredQuote {
  v: 1;
  sessionId: string;
  passages: StoredQuotePassage[];
  total: number;
  unmatchedNotes?: string[];
  notesRaw?: string;
  lastReplyId?: string;
  lastReplyInProgress?: boolean;
  parentQuoteId?: string;
}

export interface QuoteDraft {
  /** 1-based passage index (as string) -> typed text ("" when explicitly cleared). */
  answers: Record<string, string>;
  /** Combined text of general/general2..K boxes ("" when explicitly cleared). */
  general?: string;
}

export interface QuoteDraftRecord {
  draft: QuoteDraft | null;
  submittedAt: number | null;
  supersededBy: string | null;
}

export const SLACK_QUOTE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const SLACK_QUOTE_SWEEP_CAP = 5000;
export const MAX_QUOTE_PAYLOAD_CHARS = 200_000;
export const QUOTE_MAX_PASSAGES = 45;
export const QUOTE_MAX_TOTAL_CHARS = 100_000;

export function isValidStoredQuote(raw: unknown): raw is StoredQuote {
  if (typeof raw !== "object" || raw === null) return false;
  const q = raw as Record<string, unknown>;

  if (q.v !== 1) return false;
  if (typeof q.sessionId !== "string" || q.sessionId.length === 0) return false;
  if (typeof q.total !== "number" || !Number.isInteger(q.total) || q.total < 0) return false;
  if (!Array.isArray(q.passages)) return false;

  if (q.unmatchedNotes !== undefined) {
    if (!Array.isArray(q.unmatchedNotes) || !q.unmatchedNotes.every((n) => typeof n === "string")) {
      return false;
    }
  }
  if (q.notesRaw !== undefined && typeof q.notesRaw !== "string") {
    return false;
  }
  if (q.lastReplyId !== undefined && (typeof q.lastReplyId !== "string" || q.lastReplyId.length === 0)) {
    return false;
  }
  if (q.lastReplyInProgress !== undefined && typeof q.lastReplyInProgress !== "boolean") {
    return false;
  }
  if (q.parentQuoteId !== undefined && (typeof q.parentQuoteId !== "string" || q.parentQuoteId.length === 0)) {
    return false;
  }

  const hasUnmatched = Array.isArray(q.unmatchedNotes) && q.unmatchedNotes.length > 0;
  if (q.passages.length === 0 && !hasUnmatched) return false;

  for (const p of q.passages) {
    if (typeof p !== "object" || p === null) return false;
    const passage = p as Record<string, unknown>;
    if (typeof passage.header !== "string") return false;
    if (typeof passage.first !== "boolean") return false;
    if (!Array.isArray(passage.lines) || !passage.lines.every((line) => typeof line === "string")) {
      return false;
    }
    if (passage.prefill !== undefined && typeof passage.prefill !== "string") {
      return false;
    }
    if (
      passage.prefillSource !== undefined &&
      passage.prefillSource !== "notes" &&
      passage.prefillSource !== "draft"
    ) {
      return false;
    }
  }

  return true;
}

export function isValidQuoteDraft(raw: unknown): raw is QuoteDraft {
  if (typeof raw !== "object" || raw === null) return false;
  const d = raw as Record<string, unknown>;
  if (typeof d.answers !== "object" || d.answers === null || Array.isArray(d.answers)) return false;
  for (const val of Object.values(d.answers as Record<string, unknown>)) {
    if (typeof val !== "string") return false;
  }
  if (d.general !== undefined && typeof d.general !== "string") return false;
  return true;
}

export function extractQuoteIdFromReplyMarkup(replyMarkup: unknown): string | null {
  if (!replyMarkup || typeof replyMarkup !== "object") return null;
  const markup = replyMarkup as { inline_keyboard?: unknown[][] };
  if (!Array.isArray(markup.inline_keyboard)) return null;

  for (const row of markup.inline_keyboard) {
    if (!Array.isArray(row)) continue;
    for (const button of row) {
      if (!button || typeof button !== "object") continue;
      const btn = button as { callback_data?: string };
      if (typeof btn.callback_data !== "string") continue;
      if (btn.callback_data.startsWith("quote:")) {
        const id = btn.callback_data.slice("quote:".length);
        if (id) return id;
      }
    }
  }
  return null;
}

export async function putQuote(
  db: D1Database,
  quoteId: string,
  quote: StoredQuote,
  now: number = Date.now(),
): Promise<void> {
  try {
    await db
      .prepare(
        "INSERT OR IGNORE INTO slack_quotes (quote_id, session_id, payload_json, created_at) VALUES (?, ?, ?, ?)",
      )
      .bind(quoteId, quote.sessionId, JSON.stringify(quote), now)
      .run();
  } catch (err) {
    if (/no such table/i.test(String(err))) {
      console.log("[worker] slack_quotes put skipped: table missing");
      return;
    }
    throw err;
  }
}

export async function getQuote(db: D1Database, quoteId: string): Promise<StoredQuote | null> {
  try {
    const row = await db
      .prepare("SELECT payload_json FROM slack_quotes WHERE quote_id = ?")
      .bind(quoteId)
      .first<{ payload_json: string }>();
    if (!row) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      return null;
    }
    if (!isValidStoredQuote(parsed)) return null;
    return parsed;
  } catch (err) {
    if (/no such table/i.test(String(err))) {
      return null;
    }
    throw err;
  }
}

export async function getLatestQuoteForSession(
  db: D1Database,
  sessionId: string,
): Promise<{ quoteId: string; quote: StoredQuote; createdAt: number } | null> {
  try {
    const row = await db
      .prepare(
        `SELECT quote_id, payload_json, created_at
         FROM slack_quotes
         WHERE session_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .bind(sessionId)
      .first<{ quote_id: string; payload_json: string; created_at: number }>();
    if (!row) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      return null;
    }
    if (!isValidStoredQuote(parsed)) return null;
    return { quoteId: row.quote_id, quote: parsed, createdAt: row.created_at };
  } catch (err) {
    if (/no such table/i.test(String(err))) {
      return null;
    }
    throw err;
  }
}

export async function saveQuoteDraft(
  db: D1Database,
  quoteId: string,
  draft: QuoteDraft,
  now: number = Date.now(),
  actionTs?: string,
): Promise<void> {
  try {
    const draftJson = JSON.stringify(draft);
    if (draftJson.length > MAX_QUOTE_PAYLOAD_CHARS) {
      console.warn("[worker] slack_quote_drafts save skipped: draft too large", {
        quoteId,
        chars: draftJson.length,
      });
      return;
    }
    const tsVal = typeof actionTs === "string" && actionTs.length > 0 ? actionTs : null;
    await db
      .prepare(
        `INSERT INTO slack_quote_drafts (quote_id, draft_json, submitted_at, superseded_by, action_ts, updated_at)
         VALUES (?, ?, NULL, NULL, ?, ?)
         ON CONFLICT(quote_id) DO UPDATE SET
           draft_json = CASE
             WHEN submitted_at IS NULL AND superseded_by IS NULL
               AND (action_ts IS NULL OR excluded.action_ts IS NULL OR CAST(excluded.action_ts AS REAL) >= CAST(action_ts AS REAL))
             THEN excluded.draft_json
             ELSE draft_json
           END,
           action_ts = CASE
             WHEN submitted_at IS NULL AND superseded_by IS NULL
               AND (action_ts IS NULL OR excluded.action_ts IS NULL OR CAST(excluded.action_ts AS REAL) >= CAST(action_ts AS REAL))
             THEN COALESCE(excluded.action_ts, action_ts)
             ELSE action_ts
           END,
           updated_at = CASE
             WHEN submitted_at IS NULL AND superseded_by IS NULL
               AND (action_ts IS NULL OR excluded.action_ts IS NULL OR CAST(excluded.action_ts AS REAL) >= CAST(action_ts AS REAL))
             THEN excluded.updated_at
             ELSE updated_at
           END`,
      )
      .bind(quoteId, draftJson, tsVal, now)
      .run();
  } catch (err) {
    if (/no such table/i.test(String(err))) {
      console.log("[worker] slack_quote_drafts save skipped: table missing");
      return;
    }
    throw err;
  }
}

export async function getQuoteDraft(
  db: D1Database,
  quoteId: string,
): Promise<QuoteDraftRecord | null> {
  try {
    const row = await db
      .prepare("SELECT draft_json, submitted_at, superseded_by FROM slack_quote_drafts WHERE quote_id = ?")
      .bind(quoteId)
      .first<{ draft_json: string | null; submitted_at: number | null; superseded_by: string | null }>();
    if (!row) return null;
    let draft: QuoteDraft | null = null;
    if (row.draft_json !== null) {
      try {
        const parsed: unknown = JSON.parse(row.draft_json);
        if (isValidQuoteDraft(parsed)) draft = parsed;
      } catch {
        draft = null;
      }
    }
    return { draft, submittedAt: row.submitted_at, supersededBy: row.superseded_by };
  } catch (err) {
    if (/no such table/i.test(String(err))) {
      return null;
    }
    throw err;
  }
}

export async function markQuoteSuperseded(
  db: D1Database,
  parentQuoteId: string,
  childQuoteId: string,
  now: number = Date.now(),
): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO slack_quote_drafts (quote_id, draft_json, submitted_at, superseded_by, action_ts, updated_at)
         VALUES (?, NULL, NULL, ?, NULL, ?)
         ON CONFLICT(quote_id) DO UPDATE SET
           draft_json = CASE WHEN submitted_at IS NULL THEN NULL ELSE draft_json END,
           superseded_by = CASE WHEN submitted_at IS NULL THEN excluded.superseded_by ELSE superseded_by END,
           updated_at = CASE WHEN submitted_at IS NULL THEN excluded.updated_at ELSE updated_at END`,
      )
      .bind(parentQuoteId, childQuoteId, now)
      .run();
  } catch (err) {
    if (/no such table/i.test(String(err))) {
      console.log("[worker] slack_quote_drafts supersede skipped: table missing");
      return;
    }
    throw err;
  }
}

export function markQuoteSubmittedStatement(
  db: D1Database,
  quoteId: string,
  now: number = Date.now(),
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO slack_quote_drafts (quote_id, draft_json, submitted_at, superseded_by, action_ts, updated_at)
       VALUES (?, NULL, ?, NULL, NULL, ?)
       ON CONFLICT(quote_id) DO UPDATE SET
         draft_json = NULL,
         submitted_at = excluded.submitted_at,
         updated_at = excluded.updated_at`,
    )
    .bind(quoteId, now, now);
}

/**
 * Applies a saved modal draft onto a StoredQuote so reopening the modal or merging into
 * `/quote more` reflects what the user actually typed (including clearing a prefill).
 */
export function applyDraftToQuote(stored: StoredQuote, draft: QuoteDraft): StoredQuote {
  const passages: StoredQuotePassage[] = stored.passages.map((passage, idx) => {
    const key = String(idx + 1);
    if (!Object.prototype.hasOwnProperty.call(draft.answers, key)) {
      return passage;
    }
    const val = draft.answers[key]!;
    if (val.trim() === "") {
      const { prefill: _p, prefillSource: _s, ...rest } = passage;
      return rest;
    }
    const changed = val !== (passage.prefill ?? "");
    return {
      ...passage,
      prefill: val,
      prefillSource: changed ? "draft" : (passage.prefillSource ?? "notes"),
    };
  });

  let unmatchedNotes = stored.unmatchedNotes;
  if (draft.general !== undefined) {
    unmatchedNotes = draft.general.trim() !== "" ? [draft.general] : undefined;
  }

  return {
    ...stored,
    passages,
    ...(unmatchedNotes !== undefined ? { unmatchedNotes } : { unmatchedNotes: undefined }),
  };
}

function passageCharSize(p: StoredQuotePassage): number {
  return p.lines.reduce((sum, l) => sum + l.length, 0) + (p.prefill?.length ?? 0);
}

/**
 * Merges a `/quote more` child quote with its parent quote.
 * - If the parent was already submitted (`submittedAt != null`) or superseded (`supersededBy != null`),
 *   returns the child standalone so submitted/already-carried answers are NOT duplicated.
 * - Otherwise applies any saved draft to the parent, prepends parent passages before child
 *   passages, combines unmatched notes, and enforces storage caps while ALWAYS preserving child
 *   passages: when over cap, drops oldest unanswered parent passages first, then oldest drafted
 *   parent passages (spilling their prefill into unmatchedNotes so nothing typed is lost).
 */
export function mergeWithParentQuote(
  child: StoredQuote,
  parent: StoredQuote,
  parentState: QuoteDraftRecord | null,
): StoredQuote {
  const { parentQuoteId: _ignored, ...cleanChild } = child;

  if (parentState?.submittedAt != null || parentState?.supersededBy != null) {
    return cleanChild;
  }

  const effectiveParent =
    parentState?.draft ? applyDraftToQuote(parent, parentState.draft) : parent;

  const parentPassages = [...effectiveParent.passages];
  const childPassages = [...cleanChild.passages];
  const combinedUnmatched: string[] = [
    ...(effectiveParent.unmatchedNotes ?? []),
    ...(cleanChild.unmatchedNotes ?? []),
  ].filter((n) => n.trim() !== "");

  const dropOneParentPassage = (): boolean => {
    if (parentPassages.length === 0) return false;
    // Prefer dropping the oldest parent passage that has no draft/prefill.
    const unansweredIdx = parentPassages.findIndex(
      (p) => !p.prefill || p.prefill.trim() === "",
    );
    if (unansweredIdx !== -1) {
      parentPassages.splice(unansweredIdx, 1);
      return true;
    }
    // Otherwise drop the oldest drafted parent passage and spill its draft into unmatchedNotes.
    const dropped = parentPassages.shift()!;
    if (dropped.prefill && dropped.prefill.trim() !== "") {
      combinedUnmatched.push(dropped.prefill);
    }
    return true;
  };

  const totalPassageChars = (): number =>
    parentPassages.reduce((s, p) => s + passageCharSize(p), 0) +
    childPassages.reduce((s, p) => s + passageCharSize(p), 0);

  while (
    parentPassages.length > 0 &&
    (parentPassages.length + childPassages.length > QUOTE_MAX_PASSAGES ||
      totalPassageChars() > QUOTE_MAX_TOTAL_CHARS)
  ) {
    dropOneParentPassage();
  }

  const notesParts = [effectiveParent.notesRaw, cleanChild.notesRaw].filter(
    (s): s is string => typeof s === "string" && s.trim() !== "",
  );
  let notesRaw: string | undefined =
    notesParts.length > 0 ? notesParts.join("\n") : undefined;

  const lastReplyId = cleanChild.lastReplyId ?? effectiveParent.lastReplyId;
  const lastReplyInProgress = cleanChild.lastReplyId
    ? cleanChild.lastReplyInProgress
    : effectiveParent.lastReplyInProgress;

  const buildResult = (
    passages: StoredQuotePassage[],
    unmatched: string[],
    rawNotes: string | undefined,
  ): StoredQuote => ({
    v: 1,
    sessionId: cleanChild.sessionId,
    passages,
    total: Math.max(passages.length, effectiveParent.total + cleanChild.total),
    ...(unmatched.length > 0 ? { unmatchedNotes: unmatched } : {}),
    ...(rawNotes ? { notesRaw: rawNotes } : {}),
    ...(lastReplyId ? { lastReplyId } : {}),
    ...(lastReplyInProgress ? { lastReplyInProgress: true } : {}),
  });

  let merged = buildResult([...parentPassages, ...childPassages], combinedUnmatched, notesRaw);
  if (JSON.stringify(merged).length > MAX_QUOTE_PAYLOAD_CHARS && notesRaw) {
    notesRaw = undefined;
    merged = buildResult([...parentPassages, ...childPassages], combinedUnmatched, notesRaw);
  }
  while (
    JSON.stringify(merged).length > MAX_QUOTE_PAYLOAD_CHARS &&
    parentPassages.length > 0
  ) {
    dropOneParentPassage();
    merged = buildResult([...parentPassages, ...childPassages], combinedUnmatched, notesRaw);
  }

  return merged;
}

export interface SlackQuoteSweepOptions {
  now?: number;
  ttlMs?: number;
  cap?: number;
}

export async function sweepSlackQuotes(
  db: D1Database,
  opts: SlackQuoteSweepOptions | number = {},
): Promise<number> {
  const options = typeof opts === "number" ? { now: opts } : opts;
  const now = options.now ?? Date.now();
  const cutoff = now - (options.ttlMs ?? SLACK_QUOTE_TTL_MS);
  const cap = options.cap ?? SLACK_QUOTE_SWEEP_CAP;

  let deleted = 0;
  try {
    const res = await db
      .prepare(
        `DELETE FROM slack_quotes WHERE quote_id IN (
           SELECT quote_id FROM slack_quotes WHERE created_at < ? ORDER BY created_at LIMIT ?
         )`,
      )
      .bind(cutoff, cap)
      .run();
    deleted += res.meta?.changes ?? 0;
  } catch (err) {
    if (/no such table/i.test(String(err))) {
      console.log("[worker] slack_quotes retention skipped: table missing");
      return 0;
    }
    console.error("[worker] slack_quotes retention sweep failed", { error: String(err) });
    return 0;
  }

  try {
    await db
      .prepare(
        `DELETE FROM slack_quote_drafts WHERE quote_id IN (
           SELECT quote_id FROM slack_quote_drafts WHERE updated_at < ? ORDER BY updated_at LIMIT ?
         )`,
      )
      .bind(cutoff, cap)
      .run();
  } catch (err) {
    if (!/no such table/i.test(String(err))) {
      console.error("[worker] slack_quote_drafts retention sweep failed", { error: String(err) });
    }
  }

  return deleted;
}
