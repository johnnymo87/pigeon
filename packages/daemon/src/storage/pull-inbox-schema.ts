import type BetterSqlite3 from "better-sqlite3";
import { HUMAN_REPLY_SOURCE, LEGACY_HUMAN_REPLY_SOURCE } from "./types";

/**
 * The bank for PULL-mode backends: clients that are not addressable HTTP servers
 * and must come and collect their mail.
 *
 * WHY A SEPARATE TABLE, when `swarm_messages` already banks inbound.
 *
 * The first design of this feature reused `swarm_messages`
 * with `state='queued'` as the bank, on the reasoning that swarm inbound already
 * waits there so one table would mean one claim primitive. Adversarial review
 * priced that reuse and every consequence was independently fatal:
 *
 *  1. A `queued` row HAS NO BOUND once the arbiter is skipped for its target.
 *     `cleanupOlderThan` (swarm-repo.ts) deletes only terminal states and
 *     `handed_off`; what actually bounds a queued row today is the arbiter's
 *     MAX_ATTEMPTS -> markFailed -> terminal -> reaped. Skipping the arbiter --
 *     which a pull target requires, or it is pushed at a serve that never owned
 *     it -- removes the only bound, and the rows become immortal.
 *  2. `markVerified` carries NO OWNERSHIP GUARD (`WHERE msg_id = ?` alone). It is
 *     safe today because its only caller is the watchdog holding a row it just
 *     read. Exposing it over HTTP as an ack would make it a forgery primitive
 *     against other sessions' mail -- on a host where every process runs as the
 *     same uid and can read the shared bearer token (auth.ts says so out loud).
 *  3. It would redefine `verified_at` TABLE-WIDE. For opencode it means "we read
 *     the transcript and the payload is in it". For a pull client it could only
 *     mean "the client says it has it" -- the weaker meaning, asserted by the
 *     party being measured, silently applied to a column other code reasons about.
 *
 * One small table costs a migration and buys all three back, and leaves the swarm
 * delivery state machine completely untouched: no arbiter change, no watchdog
 * change, no new meaning for an existing column.
 *
 * TWO CLOCKS, TWO PHASES. `claimed_at` is stamped when the client collects the
 * row; `acked_at` when it confirms the payload reached the input it actually
 * runs. They are separate because an HTTP 200 out of the drain evidences only
 * that bytes left the daemon -- the client can die in between, and for the
 * motivating client (a time-limited scheduled job) being killed mid-run
 * is a designed-for event, not a freak one. A claimed row that is never acked is
 * re-served by the next claim (at-least-once, and the claim count says so), which
 * is the strongest honest guarantee available across a process boundary.
 *
 * `unacked_alerted_at` is DURABLE on purpose. Every dedupe in delivery-watchdog.ts
 * is an in-memory Set, so an alarm about a permanently stuck row re-fires on every
 * daemon restart -- and a permanently stuck row is precisely the population that
 * outlives many restarts.
 */
export function initPullInboxSchema(db: BetterSqlite3.Database): void {
  // A table from an earlier build of this feature (it carried a question
  // request id and no sender) would survive CREATE TABLE IF NOT EXISTS, and every
  // bank() would then fail on the missing columns -- a retry loop that banks
  // nothing. Add the columns rather than recreate, so no unread row is lost; the
  // old columns are left in place and ignored.
  const existing = db.prepare("PRAGMA table_info(pull_inbox)").all() as Array<{ name: string }>;
  if (existing.length > 0) {
    const names = new Set(existing.map((c) => c.name));
    if (!names.has("sender_id")) db.exec("ALTER TABLE pull_inbox ADD COLUMN sender_id TEXT");
    if (!names.has("in_reply_to")) db.exec("ALTER TABLE pull_inbox ADD COLUMN in_reply_to TEXT");
    if (!names.has("in_reply_to_quote")) db.exec("ALTER TABLE pull_inbox ADD COLUMN in_reply_to_quote TEXT");
    if (!names.has("kind")) db.exec("ALTER TABLE pull_inbox ADD COLUMN kind TEXT");
    if (!names.has("reply_to")) db.exec("ALTER TABLE pull_inbox ADD COLUMN reply_to TEXT");
    if (!names.has("sent_at")) db.exec("ALTER TABLE pull_inbox ADD COLUMN sent_at INTEGER");
    if (!names.has("message_ts")) db.exec("ALTER TABLE pull_inbox ADD COLUMN message_ts TEXT");
    if (!names.has("thread_ts")) db.exec("ALTER TABLE pull_inbox ADD COLUMN thread_ts TEXT");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS pull_inbox (
      msg_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      source TEXT NOT NULL,
      payload TEXT NOT NULL,
      sender_id TEXT,
      in_reply_to TEXT,
      in_reply_to_quote TEXT,
      chat_id TEXT,
      kind TEXT,
      reply_to TEXT,
      -- When and where the human typed a chat reply (pigeon-9dnz); NULL for swarm rows
      -- and for anything an older worker sent. created_at is the BANK time, not this.
      sent_at INTEGER,
      message_ts TEXT,
      thread_ts TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      claimed_at INTEGER,
      claim_count INTEGER NOT NULL DEFAULT 0,
      acked_at INTEGER,
      unacked_alerted_at INTEGER
    );

    -- Serves the claim and the pending count, which are the two hot reads: both
    -- filter on (session_id, acked_at IS NULL, expires_at) and order by created_at.
    CREATE INDEX IF NOT EXISTS idx_pull_inbox_session
      ON pull_inbox(session_id, acked_at, expires_at, created_at);

    -- Serves the expiry sweep and the unacked alarm, which scan across sessions.
    CREATE INDEX IF NOT EXISTS idx_pull_inbox_sweep
      ON pull_inbox(acked_at, expires_at, claimed_at);
  `);

  // pigeon-4ogz.14: the human-reply source was renamed "telegram-reply" ->
  // "chat-reply". Rows banked by an older daemon are rewritten, so a drain never
  // returns the old name and every query here needs only the new one. Runs at
  // every start and is a no-op once done. Readers outside pigeon accept both
  // names, so a row claimed under the old name and re-served under the new one
  // is still read (an ack is by msg_id, unaffected).
  db.prepare("UPDATE pull_inbox SET source = ? WHERE source = ?").run(
    HUMAN_REPLY_SOURCE,
    LEGACY_HUMAN_REPLY_SOURCE,
  );
}
