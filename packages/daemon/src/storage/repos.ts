import type BetterSqlite3 from "better-sqlite3";
import {
  INBOX_DONE_RETENTION_MS,
  PENDING_QUESTION_TTL_MS,
  REPLY_TOKEN_TTL_MS,
  SESSION_TTL_MS,
  TOKEN_TTL_MS,
} from "./schema";
import type {
  InboxRecord,
  MintSessionTokenInput,
  PendingQuestionRecord,
  PersistInboxCommandInput,
  ReplyTokenRecord,
  SessionRecord,
  SessionTokenRecord,
  StorePendingQuestionInput,
  UpsertSessionInput,
} from "./types";
import { ALLOWED_PULL_SOURCES, DEFAULT_PULL_SOURCES, normalizePullSource } from "./types";

type SqlRow = Record<string, unknown>;

const allowedSources = new Set<string>(ALLOWED_PULL_SOURCES);

function parsePullSources(value: unknown): string[] {
  if (value === null || value === undefined) {
    return [...DEFAULT_PULL_SOURCES];
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        // Fails closed to known allowed values so corrupt or stale stored entries cannot read as opted-in.
        // A legacy "telegram-reply" stored before pigeon-4ogz.14 reads as "chat-reply".
        const known = parsed
          .filter((elem): elem is string => typeof elem === "string")
          .map(normalizePullSource)
          .filter((elem) => allowedSources.has(elem));
        return Array.from(new Set(known));
      }
    } catch {
      return [...DEFAULT_PULL_SOURCES];
    }
  }
  return [...DEFAULT_PULL_SOURCES];
}

function asSession(row: SqlRow): SessionRecord {
  return {
    sessionId: String(row.session_id),
    ppid: (row.ppid as number | null) ?? null,
    pid: (row.pid as number | null) ?? null,
    startTime: (row.start_time as number | null) ?? null,
    cwd: (row.cwd as string | null) ?? null,
    label: (row.label as string | null) ?? null,
    title: (row.title as string | null) ?? null,
    lastHumanMsgId: (row.last_human_msg_id as string | null) ?? null,
    notify: Number(row.notify) === 1,
    state: String(row.state),
    ptyPath: (row.pty_path as string | null) ?? null,
    nvimSocket: (row.nvim_socket as string | null) ?? null,
    backendKind: (row.backend_kind as string | null) ?? null,
    backendProtocolVersion: (row.backend_protocol_version as number | null) ?? null,
    backendEndpoint: (row.backend_endpoint as string | null) ?? null,
    backendSessionId: (row.backend_session_id as string | null) ?? null,
    backendAuthToken: (row.backend_auth_token as string | null) ?? null,
    pullSources: parsePullSources(row.pull_sources),
    alwaysOn: Number(row.always_on) === 1,
    pullReadAt: row.pull_read_at == null ? null : Number(row.pull_read_at),
    boundTopicKey: (row.bound_topic_key as string | null | undefined) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastSeen: Number(row.last_seen),
    expiresAt: Number(row.expires_at),
  };
}

function asSessionToken(row: SqlRow): SessionTokenRecord {
  return {
    token: String(row.token),
    sessionId: String(row.session_id),
    chatId: String(row.chat_id),
    scopes: JSON.parse(String(row.scopes_json)) as string[],
    context: JSON.parse(String(row.context_json)) as Record<string, unknown>,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

function asReplyToken(row: SqlRow): ReplyTokenRecord {
  return {
    channelId: String(row.channel_id),
    replyKey: String(row.reply_key),
    token: String(row.token),
    createdAt: Number(row.created_at),
  };
}

function asInbox(row: SqlRow): InboxRecord {
  return {
    commandId: String(row.command_id),
    receivedAt: Number(row.received_at),
    payload: String(row.payload),
    status: String(row.status),
    updatedAt: Number(row.updated_at),
    retryCount: Number(row.retry_count ?? 0),
    lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
  };
}

export class SessionRepository {
  constructor(private readonly db: BetterSqlite3.Database) {}

  upsert(input: UpsertSessionInput, now = Date.now(), ttlMs = SESSION_TTL_MS): void {
    const expiresAt = now + ttlMs;

    this.db.prepare(
      `INSERT INTO sessions (
         session_id, ppid, pid, start_time, cwd, label, title, notify, state,
         pty_path, nvim_socket, backend_kind, backend_protocol_version,
         backend_endpoint, backend_auth_token, backend_session_id, created_at, updated_at, last_seen, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         ppid = excluded.ppid,
         pid = excluded.pid,
         start_time = excluded.start_time,
         cwd = excluded.cwd,
         label = excluded.label,
         title = excluded.title,
         notify = excluded.notify,
         state = excluded.state,
         pty_path = excluded.pty_path,
         nvim_socket = excluded.nvim_socket,
         backend_kind = excluded.backend_kind,
         backend_protocol_version = excluded.backend_protocol_version,
         backend_endpoint = excluded.backend_endpoint,
         backend_auth_token = excluded.backend_auth_token,
         -- COALESCE rather than a bare overwrite, so this column is STICKY:
         -- an upsert that does not mention it keeps what is there. Every other
         -- column here takes excluded unconditionally, which means any writer
         -- omitting a field nulls it -- and nulling THIS one silently wedges a
         -- live goose session, because the runner then falls back to pigeon's
         -- id and goose has never heard of it. Structure rather than a
         -- convention each future caller has to remember, and nulling it is
         -- never something a caller wants.
         backend_session_id = COALESCE(excluded.backend_session_id, sessions.backend_session_id),
         updated_at = excluded.updated_at,
         last_seen = excluded.last_seen,
         expires_at = excluded.expires_at`,
    ).run(
      input.sessionId,
      input.ppid ?? null,
      input.pid ?? null,
      input.startTime ?? null,
      input.cwd ?? null,
      input.label ?? null,
      input.title ?? null,
      input.notify ? 1 : 0,
      input.state ?? "running",
      input.ptyPath ?? null,
      input.nvimSocket ?? null,
      input.backendKind ?? null,
      input.backendProtocolVersion ?? null,
      input.backendEndpoint ?? null,
      input.backendAuthToken ?? null,
      input.backendSessionId ?? null,
      now,
      now,
      now,
      expiresAt,
    );
  }

  get(sessionId: string): SessionRecord | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) as SqlRow | null;
    return row ? asSession(row) : null;
  }

  /**
   * Ids of sessions that START WITH `prefix` and are longer than it (pigeon-k0qn.14), so a
   * sender who truncated an id can be told which one it probably meant. `substr`, not
   * `LIKE`: `_` is a LIKE wildcard and every session id contains one.
   */
  idsWithPrefix(prefix: string, limit = 3): string[] {
    const rows = this.db
      .prepare(
        `SELECT session_id FROM sessions
         WHERE substr(session_id, 1, ?) = ? AND length(session_id) > ?
         ORDER BY session_id LIMIT ?`,
      )
      .all(prefix.length, prefix, prefix.length, limit) as Array<{ session_id: string }>;
    return rows.map((r) => r.session_id);
  }

  /**
   * Finds a session by the id its BACKEND knows it by.
   *
   * Exists so registering the same goose session twice reuses one pigeon row
   * rather than minting a second: the caller of `/goose/sessions` knows only
   * goose's id, and without this a re-registration would create a duplicate
   * session that the human would then have to notice and clean up.
   *
   * Deliberately does NOT fall back to matching `session_id`. A legacy row has
   * NULL here and is found by `get`; making this method also match the primary
   * key would let a pigeon id be mistaken for a backend id, which is the exact
   * conflation the column exists to end.
   */
  getByBackendSessionId(backendSessionId: string): SessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE backend_session_id = ?")
      .get(backendSessionId) as SqlRow | null;
    return row ? asSession(row) : null;
  }

  list(options: { active?: boolean; notify?: boolean; now?: number } = {}): SessionRecord[] {
    const clauses: string[] = [];
    const args: unknown[] = [];
    const now = options.now ?? Date.now();

    if (options.active) {
      clauses.push("state = 'running'", "expires_at > ?");
      args.push(now);
    }

    if (options.notify) {
      clauses.push("notify = 1");
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT * FROM sessions ${where} ORDER BY last_seen DESC`;
    const rows = this.db.prepare(sql).all(...args) as SqlRow[];
    return rows.map(asSession);
  }

  /**
   * Sessions the reaper should remove. A session bound to a named topic is
   * excluded: see `bound_topic_key` and setBoundTopicKey.
   */
  listStale(cutoff: number): SessionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE last_seen < ? AND bound_topic_key IS NULL")
      .all(cutoff) as SqlRow[];
    return rows.map(asSession);
  }

  touch(sessionId: string, now = Date.now(), ttlMs = SESSION_TTL_MS): boolean {
    const result = this.db
      .prepare("UPDATE sessions SET updated_at = ?, last_seen = ?, expires_at = ? WHERE session_id = ?")
      .run(now, now, now + ttlMs, sessionId);
    return result.changes > 0;
  }

  setNotify(sessionId: string, notify: boolean, now = Date.now()): boolean {
    const result = this.db
      .prepare("UPDATE sessions SET notify = ?, updated_at = ? WHERE session_id = ?")
      .run(notify ? 1 : 0, now, sessionId);
    return result.changes > 0;
  }

  setTitle(sessionId: string, title: string, now = Date.now()): boolean {
    const result = this.db
      .prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE session_id = ?")
      .run(title, now, sessionId);
    return result.changes > 0;
  }

  /**
   * Remember the message id of the most recent HUMAN-AUTHORED user turn, for use
   * as a scroll anchor. Phase 1b of unread navigation.
   *
   * MONOTONIC, deliberately, and this is not the same thing as "last write wins".
   * The caller is /mirror, driven by independent async HTTP requests from the
   * plugin, so an OLDER turn's request can land after a newer one's and would
   * regress the anchor by a turn under a plain UPDATE. Message ids are ascending,
   * sortable and fixed-width (`msg_` + 26 chars, with an embedded ms timestamp),
   * so a lexicographic MAX gives newest-wins for free -- the same discipline as
   * advanceRead, which the sole caller invokes one line away.
   *
   * Monotonicity has two known wedge cases, both accepted. The id's embedded
   * timestamp field is 48 bits and wraps roughly every 2.2 years (last wrap
   * 2026-08-14, next 2028-10), across which newer ids sort BELOW older ones; and
   * opencode accepts client-minted ids, so a skewed client clock can mint a
   * future id. Either pins the anchor at an OLD turn until the session row ages
   * out. Both fail toward a too-early anchor -- the reader re-reads, and never
   * skips unseen content -- which is the safe direction and the same one a NULL
   * anchor takes.
   *
   * No-ops when the session row is absent. /mirror tolerates an unknown session
   * (unlike /stop, which 404s), and a throw here would break both mirroring and
   * phase 1a's badge clearing -- two live features -- for a bookmark.
   */
  setLastHumanMsgId(sessionId: string, messageId: string, now = Date.now()): boolean {
    const result = this.db
      .prepare(
        `UPDATE sessions
            SET last_human_msg_id = MAX(COALESCE(last_human_msg_id, ''), ?),
                updated_at = ?
          WHERE session_id = ?`,
      )
      .run(messageId, now, sessionId);
    return result.changes > 0;
  }

  delete(sessionId: string): boolean {
    const result = this.db.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
    return result.changes > 0;
  }

  /**
   * Null out the cached plugin endpoint/auth token without deleting the
   * session row. Used by the revive-on-reply fallback after a successful
   * plugin-free delivery: the dead endpoint values would force every
   * subsequent reply to re-try the dead port, so we clear them and let the
   * plugin's lateDiscoverSession path repopulate them on the next event.
   * `backend_kind` and `backend_protocol_version` are preserved so the
   * upsert keeps the same routing semantics.
   *
   * Returns true if a row was updated, false if the session did not exist.
   *
   * The optional `now` parameter exists for test determinism; production
   * callers should omit it to use the current wall-clock time.
   */
  clearBackendEndpoint(sessionId: string, now = Date.now()): boolean {
    const result = this.db
      .prepare(
        "UPDATE sessions SET backend_endpoint = NULL, backend_auth_token = NULL, updated_at = ? WHERE session_id = ?",
      )
      .run(now, sessionId);
    return result.changes > 0;
  }

  setModelOverride(sessionId: string, model: string): void {
    this.db
      .prepare("UPDATE sessions SET model_override = ? WHERE session_id = ?")
      .run(model, sessionId);
  }

  getModelOverride(sessionId: string): string | null {
    const row = this.db
      .prepare("SELECT model_override FROM sessions WHERE session_id = ?")
      .get(sessionId) as { model_override: string | null } | null;
    return row?.model_override ?? null;
  }

  /**
   * Updates pull_sources for a session.
   *
   * Stored as a JSON-encoded array of strings, or NULL when resetting to default.
   * Only called by /session-start; left out of `sessions.upsert` so that other
   * writers (goose registration, touch, title updates, state updates) do not
   * clobber or alter it.
   */
  setPullSources(sessionId: string, sources: string[] | null, now = Date.now()): boolean {
    const json = sources !== null ? JSON.stringify(sources) : null;
    const result = this.db
      .prepare("UPDATE sessions SET pull_sources = ?, updated_at = ? WHERE session_id = ?")
      .run(json, now, sessionId);
    return result.changes > 0;
  }

  /**
   * Updates always_on for a session (pigeon-9dnz). Only called by /session-start,
   * like setPullSources, and for the same reason: an unattended client that stops
   * advertising it goes back to the default on its next registration.
   */
  setAlwaysOn(sessionId: string, alwaysOn: boolean, now = Date.now()): boolean {
    const result = this.db
      .prepare("UPDATE sessions SET always_on = ?, updated_at = ? WHERE session_id = ?")
      .run(alwaysOn ? 1 : null, now, sessionId);
    return result.changes > 0;
  }

  /**
   * Record that the pull client just read its bank (pigeon-9dnz). Touches
   * nothing else: not updated_at, and not the reaper's clock.
   */
  markPullRead(sessionId: string, now = Date.now()): void {
    this.db.prepare("UPDATE sessions SET pull_read_at = ? WHERE session_id = ?").run(now, sessionId);
  }

  /**
   * Record (or clear, with null) the named-topic key this session is bound to.
   *
   * Binding a key that another row holds MOVES it, in one transaction: the
   * worker's bind is an upsert on the key, so the previous holder is no longer
   * bound there, and leaving its pin behind would keep a dead row out of the
   * reaper forever. A rotation (new goose session, same topic) is exactly that.
   */
  setBoundTopicKey(sessionId: string, key: string | null, now = Date.now()): boolean {
    const tx = this.db.transaction(() => {
      if (key !== null) {
        this.db
          .prepare("UPDATE sessions SET bound_topic_key = NULL, updated_at = ? WHERE bound_topic_key = ? AND session_id != ?")
          .run(now, key, sessionId);
      }
      return this.db
        .prepare("UPDATE sessions SET bound_topic_key = ?, updated_at = ? WHERE session_id = ?")
        .run(key, now, sessionId).changes > 0;
    });
    return tx();
  }

  /**
   * Pin `key` on a session WITHOUT taking it from any other holder.
   *
   * Used before the worker bind call, so a bind whose outcome is unknown (a
   * timeout, or a transport error after the worker wrote the binding) cannot
   * leave a live, bound session unpinned. Both rows stay pinned until a bind
   * succeeds and setBoundTopicKey moves the key. An extra pinned row costs a row;
   * an unpinned bound coordinator is reaped and its topic silently unbound.
   */
  pinTopicKey(sessionId: string, key: string, now = Date.now()): boolean {
    return this.db
      .prepare("UPDATE sessions SET bound_topic_key = ?, updated_at = ? WHERE session_id = ?")
      .run(key, now, sessionId).changes > 0;
  }

  /** Every pinned session; the reaper keeps their worker rows alive. */
  listPinned(): SessionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE bound_topic_key IS NOT NULL")
      .all() as SqlRow[];
    return rows.map(asSession);
  }

  /** The session this daemon most recently pinned `key` on, or null. */
  getByBoundTopicKey(key: string): SessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE bound_topic_key = ? ORDER BY updated_at DESC LIMIT 1")
      .get(key) as SqlRow | null;
    return row ? asSession(row) : null;
  }

  /** Deletes expired rows, except bound ones (see setBoundTopicKey). */
  cleanupExpired(now = Date.now()): number {
    const result = this.db
      .prepare("DELETE FROM sessions WHERE expires_at < ? AND bound_topic_key IS NULL")
      .run(now);
    return result.changes;
  }
}

export class SessionTokenRepository {
  constructor(private readonly db: BetterSqlite3.Database) {}

  mint(input: MintSessionTokenInput, now = Date.now(), ttlMs = TOKEN_TTL_MS): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_tokens
         (token, session_id, chat_id, scopes_json, context_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.token,
        input.sessionId,
        input.chatId,
        JSON.stringify(input.scopes ?? ["command"]),
        JSON.stringify(input.context ?? {}),
        now,
        now + ttlMs,
      );
  }

  validate(token: string, chatId: string | null = null, now = Date.now()): SessionTokenRecord | null {
    const row = this.db.prepare("SELECT * FROM session_tokens WHERE token = ?").get(token) as SqlRow | null;
    if (!row) return null;

    const record = asSessionToken(row);
    if (record.expiresAt < now) {
      this.delete(token);
      return null;
    }

    if (chatId !== null && record.chatId !== chatId) {
      return null;
    }

    return record;
  }

  delete(token: string): boolean {
    const result = this.db.prepare("DELETE FROM session_tokens WHERE token = ?").run(token);
    return result.changes > 0;
  }

  cleanupExpired(now = Date.now()): number {
    const result = this.db.prepare("DELETE FROM session_tokens WHERE expires_at < ?").run(now);
    return result.changes;
  }
}

export class ReplyTokenRepository {
  constructor(private readonly db: BetterSqlite3.Database) {}

  store(channelId: string, replyKey: string, token: string, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO reply_tokens (channel_id, reply_key, token, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(channelId, replyKey, token, now);
  }

  lookup(channelId: string, replyKey: string, now = Date.now(), ttlMs = REPLY_TOKEN_TTL_MS): string | null {
    const row = this.db
      .prepare("SELECT * FROM reply_tokens WHERE channel_id = ? AND reply_key = ?")
      .get(channelId, replyKey) as SqlRow | null;
    if (!row) return null;

    const record = asReplyToken(row);
    if (record.createdAt + ttlMs < now) {
      this.delete(channelId, replyKey);
      return null;
    }

    return record.token;
  }

  delete(channelId: string, replyKey: string): boolean {
    const result = this.db
      .prepare("DELETE FROM reply_tokens WHERE channel_id = ? AND reply_key = ?")
      .run(channelId, replyKey);
    return result.changes > 0;
  }

  cleanup(now = Date.now(), ttlMs = REPLY_TOKEN_TTL_MS): number {
    const result = this.db.prepare("DELETE FROM reply_tokens WHERE created_at < ?").run(now - ttlMs);
    return result.changes;
  }
}

export class InboxRepository {
  constructor(private readonly db: BetterSqlite3.Database) {}

  persist(input: PersistInboxCommandInput, now = Date.now()): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO inbox (command_id, received_at, payload, status, updated_at)
         VALUES (?, ?, ?, 'received', ?)`,
      )
      .run(input.commandId, now, input.payload, now);
    return result.changes > 0;
  }

  get(commandId: string): InboxRecord | null {
    const row = this.db
      .prepare("SELECT * FROM inbox WHERE command_id = ?")
      .get(commandId) as SqlRow | null;
    return row ? asInbox(row) : null;
  }

  /**
   * Counts one redelivery and returns the new total.
   *
   * Returns the count rather than making the caller re-read, because the caller
   * is deciding whether to give up and a separate read could race another
   * delivery of the same command.
   *
   * Returns 0 for a row that no longer exists: the caller is on the delivery
   * path, and a row cleaned up underneath it is not worth a throw.
   */
  bumpRetry(commandId: string, now = Date.now()): number {
    const row = this.db
      .prepare(
        `UPDATE inbox SET retry_count = retry_count + 1, updated_at = ?
         WHERE command_id = ?
         RETURNING retry_count`,
      )
      .get(now, commandId) as { retry_count?: number } | undefined;
    return Number(row?.retry_count ?? 0);
  }

  /**
   * Remembers why a delivery threw, so a later give-up can name the cause.
   *
   * Deliberately does not touch retry_count: the failure and the redelivery are
   * separate events, and counting both would halve the effective cap.
   */
  recordFailure(commandId: string, error: string, now = Date.now()): void {
    this.db
      .prepare("UPDATE inbox SET last_error = ?, updated_at = ? WHERE command_id = ?")
      .run(error.slice(0, 2_000), now, commandId);
  }

  markDone(commandId: string, now = Date.now()): boolean {
    const result = this.db
      .prepare("UPDATE inbox SET status = 'done', updated_at = ? WHERE command_id = ?")
      .run(now, commandId);
    return result.changes > 0;
  }

  listUnfinished(limit = 100): InboxRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM inbox WHERE status != 'done' ORDER BY received_at ASC LIMIT ?")
      .all(limit) as SqlRow[];
    return rows.map(asInbox);
  }

  cleanupDone(now = Date.now(), retentionMs = INBOX_DONE_RETENTION_MS): number {
    const result = this.db
      .prepare("DELETE FROM inbox WHERE status = 'done' AND updated_at < ?")
      .run(now - retentionMs);
    return result.changes;
  }
}

function asPendingQuestion(row: SqlRow): PendingQuestionRecord {
  return {
    sessionId: String(row.session_id),
    requestId: String(row.request_id),
    questions: JSON.parse(String(row.questions_json)) as PendingQuestionRecord["questions"],
    token: (row.token as string | null) ?? null,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    currentStep: Number(row.current_step ?? 0),
    answers: JSON.parse(String(row.answers_json_v2 ?? "[]")) as string[][],
    version: Number(row.version ?? 0),
  };
}

export class PendingQuestionRepository {
  constructor(private readonly db: BetterSqlite3.Database) {}

  store(input: StorePendingQuestionInput, now = Date.now(), ttlMs = PENDING_QUESTION_TTL_MS): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO pending_questions
         (session_id, request_id, questions_json, token, created_at, expires_at,
          current_step, answers_json_v2, version)
         VALUES (?, ?, ?, ?, ?, ?, 0, '[]', 0)`,
      )
      .run(
        input.sessionId,
        input.requestId,
        JSON.stringify(input.questions),
        input.token ?? null,
        now,
        now + ttlMs,
      );
  }

  getBySessionId(sessionId: string, now = Date.now()): PendingQuestionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM pending_questions WHERE session_id = ? AND expires_at > ?")
      .get(sessionId, now) as SqlRow | null;
    return row ? asPendingQuestion(row) : null;
  }

  /**
   * Read the row ignoring `expires_at`. Expired rows are hidden, not deleted —
   * age-based cleanup deliberately does not exist (the reaper's sweep is
   * session-scoped, never age-scoped) — so the row survives its TTL and can still
   * be identified.
   *
   * Use ONLY where the caller has independent proof of *which* question it is
   * holding, i.e. an incoming `metadata.questionRequestId` that it then checks
   * against `requestId` (the resurrection path in command-ingest). Never use it
   * for ordinary routing: `getBySessionId`'s TTL is what stops an ordinary
   * prompt, typed hours later, from being hijacked into an answer to a
   * long-dead question.
   */
  getBySessionIdIncludingExpired(sessionId: string): PendingQuestionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM pending_questions WHERE session_id = ?")
      .get(sessionId) as SqlRow | null;
    return row ? asPendingQuestion(row) : null;
  }

  /**
   * Delete a pending question record matching both sessionId and requestId.
   *
   * Keyed on both sessionId and requestId so a late delete (after an await or
   * delayed response) cannot destroy a newly arrived question that replaced
   * the deleted one.
   */
  delete(sessionId: string, requestId: string): boolean {
    const result = this.db
      .prepare("DELETE FROM pending_questions WHERE session_id = ? AND request_id = ?")
      .run(sessionId, requestId);
    return result.changes > 0;
  }

  /**
   * Unconditionally delete any pending question for the session, regardless of requestId.
   *
   * WARNING: HAZARDOUS. This can destroy a newly arrived live question that
   * replaced the one the caller intended to delete.
   *
   * Single legitimate caller: POST /question-answered back-compat fallback when
   * an older plugin version omits request_id from the payload. Exists solely to
   * maintain backward compatibility across version skew during deployments.
   */
  deleteAnyBySessionId(sessionId: string): boolean {
    const result = this.db
      .prepare("DELETE FROM pending_questions WHERE session_id = ?")
      .run(sessionId);
    return result.changes > 0;
  }

  /**
   * Expire the pending-questions row by setting `expires_at = now`.
   *
   * This hides the row from `getBySessionId` (which filters `expires_at > now`)
   * so it stops hijacking ordinary prompts into the question-reply path, while
   * leaving it visible to `getBySessionIdIncludingExpired` so the resurrection
   * path can still find it on a re-tap.
   *
   * Keyed on both sessionId and requestId so a late failure cannot expire a
   * newly arrived question that replaced the failed one.
   *
   * Expire, never delete: deleting would destroy accumulated multi-step wizard
   * answers and the resurrection retry path.
   */
  expire(sessionId: string, requestId: string, now = Date.now()): boolean {
    const result = this.db
      .prepare("UPDATE pending_questions SET expires_at = ? WHERE session_id = ? AND request_id = ?")
      .run(now, sessionId, requestId);
    return result.changes > 0;
  }

  /**
   * Advance a wizard by one step, using a record the caller already holds.
   *
   * Takes the record rather than re-reading by session id because the caller
   * may be holding a deliberately resurrected (expired) row, which a re-read
   * through `getBySessionId` would filter out — leaving the wizard soft-locked.
   *
   * The write is guarded on `version`, so a record that went stale between load
   * and write updates nothing and returns null instead of clobbering whatever
   * replaced it. Today no `await` separates the two in `ingestWorkerCommand`
   * and better-sqlite3 is synchronous, so that cannot happen; the guard is here
   * so it still cannot happen once someone adds one.
   *
   * `expires_at` is deliberately not touched: a resurrected row must stay
   * expired, or every later plain message to the session gets hijacked into a
   * question reply.
   */
  advanceStep(current: PendingQuestionRecord, answer: string[]): PendingQuestionRecord | null {
    const newAnswers = [...current.answers, answer];
    const newStep = current.currentStep + 1;
    const newVersion = current.version + 1;
    const result = this.db.prepare(
      `UPDATE pending_questions SET current_step = ?, answers_json_v2 = ?, version = ?
       WHERE session_id = ? AND version = ?`,
    ).run(newStep, JSON.stringify(newAnswers), newVersion, current.sessionId, current.version);
    if (result.changes === 0) return null;
    return { ...current, currentStep: newStep, answers: newAnswers, version: newVersion };
  }

  /**
   * Delete pending questions whose session no longer exists in `sessions`.
   *
   * Uses `NOT EXISTS` rather than `NOT IN` because a single NULL `session_id`
   * in `sessions` would silently disable `NOT IN` in SQLite without error, and
   * the column is not declared `NOT NULL`.
   *
   * Orphan rows are unreachable because `command-ingest` checks `sessions.get`
   * before any `pending_questions` read; do NOT add an age/expiry-based sweep
   * here — expired-but-live rows are load-bearing for question resurrection
   * (`command-ingest.ts:157`).
   */
  deleteOrphaned(): number {
    const result = this.db
      .prepare(
        `DELETE FROM pending_questions
         WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = pending_questions.session_id)`,
      )
      .run();
    return result.changes;
  }
}
