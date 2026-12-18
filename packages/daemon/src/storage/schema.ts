import type BetterSqlite3 from "better-sqlite3";

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const REPLY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const INBOX_DONE_RETENTION_MS = 60 * 60 * 1000;
export const PENDING_QUESTION_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
export const OUTBOX_RETENTION_MS = 60 * 60 * 1000; // 1 hour
export const FAILED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * True only for SQLite's benign "column already exists" error.
 *
 * Must match on the message, NOT on err.code: better-sqlite3 reports
 * SQLITE_ERROR for duplicate-column, "no such table", syntax errors, and
 * NOT NULL-without-default alike, so the code cannot discriminate. Verified
 * messages: "duplicate column name: a" / "no such table: nope" /
 * "incomplete input" / "Cannot add a NOT NULL column with default value NULL".
 *
 * Fails safe: an unrecognised message is treated as a REAL failure and
 * rethrown. Loosening this restores the silent-schema-drift bug; tightening it
 * to err.code turns a benign duplicate column into a daemon startup crash.
 */
export function isDuplicateColumnError(err: unknown): boolean {
  if (err instanceof Error) {
    return /duplicate column/i.test(err.message);
  }
  return false;
}

export const additiveColumns = [
  "ALTER TABLE sessions ADD COLUMN backend_kind TEXT",
  "ALTER TABLE sessions ADD COLUMN backend_protocol_version INTEGER",
  "ALTER TABLE sessions ADD COLUMN backend_endpoint TEXT",
  "ALTER TABLE sessions ADD COLUMN backend_auth_token TEXT",
  "ALTER TABLE sessions ADD COLUMN nvim_socket TEXT DEFAULT NULL",
  "ALTER TABLE pending_questions ADD COLUMN current_step INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE pending_questions ADD COLUMN answers_json_v2 TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE pending_questions ADD COLUMN version INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN model_override TEXT DEFAULT NULL",
  "ALTER TABLE sessions ADD COLUMN title TEXT DEFAULT NULL",
  "ALTER TABLE outbox ADD COLUMN failed_reason TEXT DEFAULT NULL",
  "ALTER TABLE outbox ADD COLUMN last_error TEXT DEFAULT NULL",
  "ALTER TABLE outbox ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0",
  // Phase 1b of unread navigation. The scroll target for a notification, and a
  // readable excerpt for the drill-down.
  //
  // On `outbox` rather than only on `session_events` because the ledger row is
  // appended at DELIVERY (commitDelivery), which is retry-skewed: a human turn
  // landing between enqueue and delivery would otherwise move the anchor PAST
  // the content the notification is about. Captured at enqueue, carried here.
  //
  // The matching session_events columns are deliberately NOT in this array --
  // see initSessionEventsSchema for why putting them here crashes a fresh DB.
  "ALTER TABLE sessions ADD COLUMN last_human_msg_id TEXT DEFAULT NULL",
  "ALTER TABLE outbox ADD COLUMN anchor_msg_id TEXT DEFAULT NULL",
  "ALTER TABLE outbox ADD COLUMN excerpt TEXT DEFAULT NULL",
  // Bounding redelivery. A command that throws out of ingest is deliberately
  // NOT acked, so the worker's 60s lease lapses and it comes back -- forever,
  // until the worker's 24h cleanup. `retry_count` is what ends that loop.
  //
  // `last_error` exists because the cause is otherwise unreportable: it lived in
  // a throw from the PREVIOUS delivery and is gone by the time the next one
  // starts, so without persisting it the give-up message can only say "gave up",
  // never "ENOTFOUND" -- which is the one thing that tells the human it was a
  // typo in a hostname.
  "ALTER TABLE inbox ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE inbox ADD COLUMN last_error TEXT DEFAULT NULL",
  // goose names its sessions `YYYYMMDD_N`, a per-machine counter, so two
  // machines both mint `20260920_1` on the same day -- and the worker keys
  // sessions globally. pigeon therefore mints its own id and keeps the
  // backend's here. NULL means "same as session_id", which is what every row
  // written before this column meant. See SessionRecord.backendSessionId.
  "ALTER TABLE sessions ADD COLUMN backend_session_id TEXT DEFAULT NULL",
  // Pull sources opted into by the session (JSON-encoded array of strings,
  // e.g. ["chat-reply", "swarm"]). NULL means default (["chat-reply"]); a stored legacy
  // "telegram-reply" reads as "chat-reply" (pigeon-4ogz.14).
  // Only /session-start updates this column; other writers preserve it.
  "ALTER TABLE sessions ADD COLUMN pull_sources TEXT DEFAULT NULL",
  // 1 when a pull session's client reads its bank continuously (a poller, not
  // scheduled episodes), so a banked chat reply is not answered with the
  // "Banked for ... not running continuously" notice (pigeon-9dnz). Same
  // semantics as pull_sources: only /session-start writes it, and a
  // re-registration without the field resets it to NULL.
  "ALTER TABLE sessions ADD COLUMN always_on INTEGER DEFAULT NULL",
  // When the pull client last read its bank (/pull/pending or /pull/drain).
  // always_on silences the Banked notice only while this is recent, so a reader
  // that died still leaves the human told (pigeon-9dnz).
  "ALTER TABLE sessions ADD COLUMN pull_read_at INTEGER DEFAULT NULL",
  // The named-topic key a goose-acp session is bound to (a stall-watch
  // coordinator), written before the worker bind and cleared on unbind.
  // Non-NULL pins the row against the 7-day reaper, which instead re-registers
  // it with the worker each cycle: a coordinator can go weeks without pigeon
  // seeing it, and reaping it would silently unbind its topic. Written only by
  // pinTopicKey/setBoundTopicKey; `sessions.upsert` leaves it alone.
  "ALTER TABLE sessions ADD COLUMN bound_topic_key TEXT DEFAULT NULL",
  // Per-row dependency ordering for notification delivery. When set, getReady
  // holds this row until the dependent notification_id has been sent. Used by
  // hook turn.ended to prevent replies overtaking prompts.
  "ALTER TABLE outbox ADD COLUMN after_notification_id TEXT DEFAULT NULL",
];

export function runAdditiveMigrations(
  db: BetterSqlite3.Database,
  statements: string[] = additiveColumns,
): void {
  for (const statement of statements) {
    try {
      db.exec(statement);
    } catch (err: unknown) {
      if (isDuplicateColumnError(err)) {
        continue;
      }
      const origMessage = err instanceof Error ? err.message : String(err);
      throw new Error(`Additive migration failed for statement "${statement}": ${origMessage}`, {
        cause: err,
      });
    }
  }
}

export function initSchema(db: BetterSqlite3.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      ppid INTEGER,
      pid INTEGER,
      start_time INTEGER,
      cwd TEXT,
      label TEXT,
      title TEXT DEFAULT NULL,
      notify INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'running',
      pty_path TEXT,
      nvim_socket TEXT DEFAULT NULL,
      backend_kind TEXT,
      backend_protocol_version INTEGER,
      backend_endpoint TEXT,
      backend_auth_token TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_active ON sessions(state, expires_at);
    CREATE INDEX IF NOT EXISTS idx_sessions_notify ON sessions(notify, state, expires_at);
    CREATE INDEX IF NOT EXISTS idx_sessions_ppid ON sessions(ppid);
    CREATE INDEX IF NOT EXISTS idx_sessions_backend_kind ON sessions(backend_kind);

    CREATE TABLE IF NOT EXISTS session_tokens (
      token TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      context_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_tokens_chat ON session_tokens(chat_id, expires_at);
    CREATE INDEX IF NOT EXISTS idx_tokens_session ON session_tokens(session_id);
    CREATE INDEX IF NOT EXISTS idx_tokens_expiry ON session_tokens(expires_at);

    CREATE TABLE IF NOT EXISTS reply_tokens (
      channel_id TEXT NOT NULL,
      reply_key TEXT NOT NULL,
      token TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, reply_key)
    );

    CREATE INDEX IF NOT EXISTS idx_reply_tokens_created_at ON reply_tokens(created_at);

    CREATE TABLE IF NOT EXISTS inbox (
      command_id TEXT PRIMARY KEY,
      received_at INTEGER NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'received',
      updated_at INTEGER NOT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT DEFAULT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_inbox_status_updated ON inbox(status, updated_at);

    CREATE TABLE IF NOT EXISTS pending_questions (
      session_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      questions_json TEXT NOT NULL,
      token TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pending_questions_expires ON pending_questions(expires_at);

    CREATE TABLE IF NOT EXISTS outbox (
      notification_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'question',
      state TEXT NOT NULL DEFAULT 'queued',
      payload TEXT NOT NULL,
      token TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER,
      failed_reason TEXT DEFAULT NULL,
      last_error TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_outbox_retry
      ON outbox(state, next_retry_at);
  `);

  runAdditiveMigrations(db);
}
