import type BetterSqlite3 from "better-sqlite3";

export const REMOTE_TURN_OUTBOX_TTL_MS = 24 * 3600_000;
export const REMOTE_WORKERS_RETENTION_MS = 21 * 24 * 3600_000; // >= stallwatch ROSTER_MAX_DAYS (14) + 7

export function initRemoteTurnsSchema(db: BetterSqlite3.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_turn_targets (       -- B side: remote-launched sessions hosted here
      session_id       TEXT PRIMARY KEY,
      native_id        TEXT,
      from_machine     TEXT NOT NULL,
      launch_id        TEXT NOT NULL,
      from_session     TEXT NOT NULL,
      tag              TEXT,
      directory        TEXT NOT NULL,
      next_seq         INTEGER NOT NULL DEFAULT 1,
      last_event_type  TEXT,                               -- 'turn.started' | 'turn.ended'
      last_upstream_id TEXT,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_remote_turn_targets_native
      ON remote_turn_targets(native_id);

    CREATE TABLE IF NOT EXISTS remote_turn_outbox (        -- B side: turn events queued to POST /turns/relay
      event_id        TEXT PRIMARY KEY,
      to_machine      TEXT NOT NULL,
      session_id      TEXT NOT NULL,
      body_json       TEXT NOT NULL,
      state           TEXT NOT NULL DEFAULT 'pending',     -- pending | sent | failed
      attempts        INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      created_at      INTEGER NOT NULL,
      expires_at      INTEGER NOT NULL,
      settled_at      INTEGER,
      last_error      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_remote_turn_outbox_due
      ON remote_turn_outbox(state, next_attempt_at);

    CREATE TABLE IF NOT EXISTS remote_workers (            -- A side: remote Goose workers launched from here
      session_id   TEXT PRIMARY KEY,
      machine      TEXT NOT NULL,
      launch_id    TEXT,
      from_session TEXT,
      tag          TEXT,
      directory    TEXT,
      prompt       TEXT,
      title        TEXT,
      cwd          TEXT,
      native_id    TEXT,
      created_at   INTEGER NOT NULL,
      settled_at   INTEGER,
      updated_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_remote_workers_tag
      ON remote_workers(tag, updated_at);

    CREATE TABLE IF NOT EXISTS remote_worker_turns (       -- A side: relayed turn events for remote workers
      event_id     TEXT PRIMARY KEY,
      session_id   TEXT NOT NULL,
      from_machine TEXT NOT NULL,
      type         TEXT NOT NULL,                          -- 'turn.started' | 'turn.ended'
      upstream_id  TEXT NOT NULL,
      seq          INTEGER NOT NULL DEFAULT 0,
      at_ms        INTEGER NOT NULL,
      effective_ms INTEGER NOT NULL,
      prompt_text  TEXT,
      final_text   TEXT,
      stop_reason  TEXT,
      honk_reason  TEXT,
      error        TEXT,
      usage_json   TEXT,
      received_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_remote_worker_turns_session
      ON remote_worker_turns(session_id, effective_ms, seq);
  `);

  // Best-effort backfill of recent inbound remote launches into remote_turn_targets
  // so workers launched shortly before upgrade start relaying subsequent turns.
  try {
    db.exec(`
      INSERT OR IGNORE INTO remote_turn_targets (
        session_id, native_id, from_machine, launch_id, from_session, tag, directory,
        next_seq, created_at, updated_at
      )
      SELECT
        i.session_id,
        s.backend_session_id,
        i.from_machine,
        i.launch_id,
        i.from_session,
        NULL,
        COALESCE(s.cwd, ''),
        1,
        i.received_at,
        i.updated_at
      FROM remote_launch_inbound i
      LEFT JOIN sessions s ON s.session_id = i.session_id
      WHERE i.session_id IS NOT NULL
        AND substr(i.session_id, 1, 4) = 'gse_'
        AND i.outcome IN ('launched', 'unconfirmed')
    `);
  } catch {
    // remote_launch_inbound or sessions may not exist in isolated test DBs
  }
}

export interface RemoteTurnTargetRecord {
  sessionId: string;
  nativeId: string | null;
  fromMachine: string;
  launchId: string;
  fromSession: string;
  tag: string | null;
  directory: string;
  nextSeq: number;
  lastEventType: "turn.started" | "turn.ended" | null;
  lastUpstreamId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RemoteTurnOutboxRecord {
  eventId: string;
  toMachine: string;
  sessionId: string;
  bodyJson: string;
  state: "pending" | "sent" | "failed";
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  expiresAt: number;
  settledAt: number | null;
  lastError: string | null;
}

export interface RemoteWorkerRecord {
  sessionId: string;
  machine: string;
  launchId: string | null;
  fromSession: string | null;
  tag: string | null;
  directory: string | null;
  prompt: string | null;
  title: string | null;
  cwd: string | null;
  nativeId: string | null;
  createdAt: number;
  settledAt: number | null;
  updatedAt: number;
}

export interface RemoteWorkerTurnRecord {
  eventId: string;
  sessionId: string;
  fromMachine: string;
  type: "turn.started" | "turn.ended";
  upstreamId: string;
  seq: number;
  atMs: number;
  effectiveMs: number;
  promptText: string | null;
  finalText: string | null;
  stopReason: string | null;
  honkReason: string | null;
  error: string | null;
  usageJson: string | null;
  receivedAt: number;
}

type Row = Record<string, unknown>;

function asTarget(r: Row): RemoteTurnTargetRecord {
  return {
    sessionId: String(r.session_id),
    nativeId: (r.native_id as string | null) ?? null,
    fromMachine: String(r.from_machine),
    launchId: String(r.launch_id),
    fromSession: String(r.from_session),
    tag: (r.tag as string | null) ?? null,
    directory: String(r.directory ?? ""),
    nextSeq: Number(r.next_seq ?? 1),
    lastEventType: (r.last_event_type as "turn.started" | "turn.ended" | null) ?? null,
    lastUpstreamId: (r.last_upstream_id as string | null) ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function asOutbox(r: Row): RemoteTurnOutboxRecord {
  return {
    eventId: String(r.event_id),
    toMachine: String(r.to_machine),
    sessionId: String(r.session_id),
    bodyJson: String(r.body_json),
    state: r.state as "pending" | "sent" | "failed",
    attempts: Number(r.attempts ?? 0),
    nextAttemptAt: Number(r.next_attempt_at),
    createdAt: Number(r.created_at),
    expiresAt: Number(r.expires_at),
    settledAt: (r.settled_at as number | null) ?? null,
    lastError: (r.last_error as string | null) ?? null,
  };
}

function asWorker(r: Row): RemoteWorkerRecord {
  return {
    sessionId: String(r.session_id),
    machine: String(r.machine),
    launchId: (r.launch_id as string | null) ?? null,
    fromSession: (r.from_session as string | null) ?? null,
    tag: (r.tag as string | null) ?? null,
    directory: (r.directory as string | null) ?? null,
    prompt: (r.prompt as string | null) ?? null,
    title: (r.title as string | null) ?? null,
    cwd: (r.cwd as string | null) ?? null,
    nativeId: (r.native_id as string | null) ?? null,
    createdAt: Number(r.created_at),
    settledAt: (r.settled_at as number | null) ?? null,
    updatedAt: Number(r.updated_at),
  };
}

function asTurn(r: Row): RemoteWorkerTurnRecord {
  return {
    eventId: String(r.event_id),
    sessionId: String(r.session_id),
    fromMachine: String(r.from_machine),
    type: r.type as "turn.started" | "turn.ended",
    upstreamId: String(r.upstream_id),
    seq: Number(r.seq ?? 0),
    atMs: Number(r.at_ms),
    effectiveMs: Number(r.effective_ms),
    promptText: (r.prompt_text as string | null) ?? null,
    finalText: (r.final_text as string | null) ?? null,
    stopReason: (r.stop_reason as string | null) ?? null,
    honkReason: (r.honk_reason as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    usageJson: (r.usage_json as string | null) ?? null,
    receivedAt: Number(r.received_at),
  };
}

export class RemoteTurnTargetsRepo {
  constructor(private readonly db: BetterSqlite3.Database) {}

  register(input: {
    sessionId: string;
    nativeId: string | null;
    fromMachine: string;
    launchId: string;
    fromSession: string;
    tag: string | null;
    directory: string;
    now: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO remote_turn_targets (
           session_id, native_id, from_machine, launch_id, from_session, tag, directory,
           next_seq, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           native_id = COALESCE(excluded.native_id, remote_turn_targets.native_id),
           tag = COALESCE(excluded.tag, remote_turn_targets.tag),
           directory = CASE WHEN excluded.directory <> '' THEN excluded.directory ELSE remote_turn_targets.directory END,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.sessionId,
        input.nativeId,
        input.fromMachine,
        input.launchId,
        input.fromSession,
        input.tag,
        input.directory,
        input.now,
        input.now,
      );
  }

  getBySessionId(sessionId: string): RemoteTurnTargetRecord | null {
    const row = this.db
      .prepare("SELECT * FROM remote_turn_targets WHERE session_id = ?")
      .get(sessionId) as Row | undefined;
    return row ? asTarget(row) : null;
  }

  getByNativeId(nativeId: string): RemoteTurnTargetRecord | null {
    const row = this.db
      .prepare("SELECT * FROM remote_turn_targets WHERE native_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(nativeId) as Row | undefined;
    return row ? asTarget(row) : null;
  }

  allocateSeqAndMark(
    sessionId: string,
    eventType: "turn.started" | "turn.ended",
    upstreamId: string,
    nativeId: string | null,
    now: number,
  ): number {
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT next_seq FROM remote_turn_targets WHERE session_id = ?")
        .get(sessionId) as { next_seq: number } | undefined;
      const seq = row ? Number(row.next_seq) : 1;
      this.db
        .prepare(
          `UPDATE remote_turn_targets
           SET next_seq = ?,
               last_event_type = ?,
               last_upstream_id = ?,
               native_id = COALESCE(?, native_id),
               updated_at = ?
           WHERE session_id = ?`,
        )
        .run(seq + 1, eventType, upstreamId, nativeId, now, sessionId);
      return seq;
    });
    return tx();
  }

  listInFlightOlderThan(cutoffMs: number): RemoteTurnTargetRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM remote_turn_targets
         WHERE last_event_type = 'turn.started' AND updated_at <= ?
         ORDER BY updated_at ASC`,
      )
      .all(cutoffMs) as Row[];
    return rows.map(asTarget);
  }

  listActiveSessionIds(): string[] {
    const rows = this.db
      .prepare("SELECT session_id FROM remote_turn_targets ORDER BY updated_at DESC")
      .all() as Array<{ session_id: string }>;
    return rows.map((r) => r.session_id);
  }

  pruneOlderThan(cutoffMs: number): number {
    return this.db
      .prepare("DELETE FROM remote_turn_targets WHERE updated_at < ?")
      .run(cutoffMs).changes;
  }
}

export class RemoteTurnOutboxRepo {
  constructor(private readonly db: BetterSqlite3.Database) {}

  enqueue(input: {
    eventId: string;
    toMachine: string;
    sessionId: string;
    bodyJson: string;
    now: number;
    expiresAt?: number;
  }): boolean {
    const expiresAt = input.expiresAt ?? input.now + REMOTE_TURN_OUTBOX_TTL_MS;
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO remote_turn_outbox (
           event_id, to_machine, session_id, body_json, state, attempts,
           next_attempt_at, created_at, expires_at
         ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
      )
      .run(input.eventId, input.toMachine, input.sessionId, input.bodyJson, input.now, input.now, expiresAt);
    return res.changes > 0;
  }

  listDue(now: number, limit = 20): RemoteTurnOutboxRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM remote_turn_outbox
         WHERE state = 'pending' AND next_attempt_at <= ? AND expires_at > ?
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(now, now, limit) as Row[];
    return rows.map(asOutbox);
  }

  markSent(eventId: string, now: number): void {
    this.db
      .prepare("UPDATE remote_turn_outbox SET state = 'sent', settled_at = ?, last_error = NULL WHERE event_id = ?")
      .run(now, eventId);
  }

  markRetry(eventId: string, nextAttemptAt: number, error: string): void {
    this.db
      .prepare(
        `UPDATE remote_turn_outbox
         SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?
         WHERE event_id = ? AND state = 'pending'`,
      )
      .run(nextAttemptAt, error.slice(0, 500), eventId);
  }

  markFailed(eventId: string, error: string, now: number): void {
    this.db
      .prepare(
        `UPDATE remote_turn_outbox
         SET state = 'failed', settled_at = ?, last_error = ?
         WHERE event_id = ? AND state = 'pending'`,
      )
      .run(now, error.slice(0, 500), eventId);
  }

  expireOverdue(now: number): number {
    return this.db
      .prepare(
        `UPDATE remote_turn_outbox
         SET state = 'failed', settled_at = ?, last_error = 'expired'
         WHERE state = 'pending' AND expires_at <= ?`,
      )
      .run(now, now).changes;
  }

  pruneOlderThan(cutoffMs: number): number {
    return this.db
      .prepare("DELETE FROM remote_turn_outbox WHERE state IN ('sent', 'failed') AND created_at < ?")
      .run(cutoffMs).changes;
  }
}

export class RemoteWorkersRepo {
  constructor(private readonly db: BetterSqlite3.Database) {}

  upsertFromLaunch(input: {
    sessionId: string;
    machine: string;
    launchId: string;
    fromSession: string;
    tag: string | null;
    directory: string;
    prompt: string | null;
    createdAt: number;
    settledAt: number;
    now: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO remote_workers (
           session_id, machine, launch_id, from_session, tag, directory, prompt,
           created_at, settled_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           launch_id = COALESCE(remote_workers.launch_id, excluded.launch_id),
           from_session = COALESCE(remote_workers.from_session, excluded.from_session),
           tag = COALESCE(remote_workers.tag, excluded.tag),
           directory = COALESCE(remote_workers.directory, excluded.directory),
           prompt = COALESCE(remote_workers.prompt, excluded.prompt),
           settled_at = COALESCE(remote_workers.settled_at, excluded.settled_at),
           updated_at = MAX(remote_workers.updated_at, excluded.updated_at)`,
      )
      .run(
        input.sessionId,
        input.machine,
        input.launchId,
        input.fromSession,
        input.tag,
        input.directory,
        input.prompt,
        input.createdAt,
        input.settledAt,
        input.now,
      );
  }

  upsertFromTurnEvent(input: {
    sessionId: string;
    machine: string;
    launchId?: string | null;
    fromSession?: string | null;
    tag?: string | null;
    directory?: string | null;
    title?: string | null;
    cwd?: string | null;
    nativeId?: string | null;
    now: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO remote_workers (
           session_id, machine, launch_id, from_session, tag, directory,
           title, cwd, native_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           launch_id = COALESCE(remote_workers.launch_id, excluded.launch_id),
           from_session = COALESCE(remote_workers.from_session, excluded.from_session),
           tag = COALESCE(remote_workers.tag, excluded.tag),
           directory = COALESCE(remote_workers.directory, excluded.directory),
           title = COALESCE(NULLIF(excluded.title, ''), remote_workers.title),
           cwd = COALESCE(NULLIF(excluded.cwd, ''), remote_workers.cwd),
           native_id = COALESCE(NULLIF(excluded.native_id, ''), remote_workers.native_id),
           updated_at = MAX(remote_workers.updated_at, excluded.updated_at)`,
      )
      .run(
        input.sessionId,
        input.machine,
        input.launchId ?? null,
        input.fromSession ?? null,
        input.tag ?? null,
        input.directory ?? null,
        input.title ?? null,
        input.cwd ?? null,
        input.nativeId ?? null,
        input.now,
        input.now,
      );
  }

  get(sessionId: string): RemoteWorkerRecord | null {
    const row = this.db
      .prepare("SELECT * FROM remote_workers WHERE session_id = ?")
      .get(sessionId) as Row | undefined;
    return row ? asWorker(row) : null;
  }

  list(filter?: { tag?: string; sessionId?: string }): RemoteWorkerRecord[] {
    if (filter?.sessionId) {
      const row = this.get(filter.sessionId);
      if (!row) return [];
      if (filter.tag && row.tag !== filter.tag) return [];
      return [row];
    }
    if (filter?.tag) {
      const rows = this.db
        .prepare("SELECT * FROM remote_workers WHERE tag = ? ORDER BY updated_at DESC")
        .all(filter.tag) as Row[];
      return rows.map(asWorker);
    }
    const rows = this.db
      .prepare("SELECT * FROM remote_workers ORDER BY updated_at DESC")
      .all() as Row[];
    return rows.map(asWorker);
  }

  pruneOlderThan(cutoffMs: number): number {
    const tx = this.db.transaction(() => {
      const old = this.db
        .prepare("SELECT session_id FROM remote_workers WHERE updated_at < ?")
        .all(cutoffMs) as Array<{ session_id: string }>;
      if (old.length === 0) return 0;
      const delTurns = this.db.prepare("DELETE FROM remote_worker_turns WHERE session_id = ?");
      const delWorker = this.db.prepare("DELETE FROM remote_workers WHERE session_id = ?");
      for (const r of old) {
        delTurns.run(r.session_id);
        delWorker.run(r.session_id);
      }
      return old.length;
    });
    return tx();
  }
}

export class RemoteWorkerTurnsRepo {
  constructor(private readonly db: BetterSqlite3.Database) {}

  insertEvent(input: {
    eventId: string;
    sessionId: string;
    fromMachine: string;
    type: "turn.started" | "turn.ended";
    upstreamId: string;
    seq: number;
    atMs: number;
    promptText?: string | null;
    finalText?: string | null;
    stopReason?: string | null;
    honkReason?: string | null;
    error?: string | null;
    usageJson?: string | null;
    receivedAt: number;
  }): boolean {
    const tx = this.db.transaction(() => {
      const exists = this.db
        .prepare("SELECT 1 FROM remote_worker_turns WHERE event_id = ?")
        .get(input.eventId);
      if (exists) return false;

      const maxRow = this.db
        .prepare("SELECT MAX(effective_ms) AS m FROM remote_worker_turns WHERE session_id = ?")
        .get(input.sessionId) as { m: number | null } | undefined;
      const prevMax = maxRow?.m !== null && maxRow?.m !== undefined ? Number(maxRow.m) : 0;
      const effectiveMs = Math.max(input.receivedAt, prevMax + 1);

      this.db
        .prepare(
          `INSERT INTO remote_worker_turns (
             event_id, session_id, from_machine, type, upstream_id, seq,
             at_ms, effective_ms, prompt_text, final_text, stop_reason,
             honk_reason, error, usage_json, received_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.eventId,
          input.sessionId,
          input.fromMachine,
          input.type,
          input.upstreamId,
          input.seq,
          input.atMs,
          effectiveMs,
          input.promptText ?? null,
          input.finalText ?? null,
          input.stopReason ?? null,
          input.honkReason ?? null,
          input.error ?? null,
          input.usageJson ?? null,
          input.receivedAt,
        );
      // If a real turn.ended arrives after a synthetic reconciled turn.ended for the same
      // upstream_id, drop the stale reconciled tombstone so the real reply supersedes it.
      if (input.type === "turn.ended" && input.honkReason !== "reconciled") {
        this.db
          .prepare(
            `DELETE FROM remote_worker_turns
             WHERE session_id = ? AND upstream_id = ? AND type = 'turn.ended'
               AND honk_reason = 'reconciled' AND event_id <> ?`,
          )
          .run(input.sessionId, input.upstreamId, input.eventId);
      }
      return true;
    });
    return tx();
  }

  listBySession(sessionId: string, limit = 200): RemoteWorkerTurnRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM remote_worker_turns
           WHERE session_id = ?
           ORDER BY effective_ms DESC, seq DESC, rowid DESC
           LIMIT ?
         ) ORDER BY effective_ms ASC, seq ASC`,
      )
      .all(sessionId, limit) as Row[];
    return rows.map(asTurn);
  }
}

export class RemoteTurnsRepository {
  readonly targets: RemoteTurnTargetsRepo;
  readonly outbox: RemoteTurnOutboxRepo;
  readonly workers: RemoteWorkersRepo;
  readonly turns: RemoteWorkerTurnsRepo;

  constructor(db: BetterSqlite3.Database) {
    this.targets = new RemoteTurnTargetsRepo(db);
    this.outbox = new RemoteTurnOutboxRepo(db);
    this.workers = new RemoteWorkersRepo(db);
    this.turns = new RemoteWorkerTurnsRepo(db);
  }

  pruneOlderThan(cutoffMs: number, outboxCutoffMs: number = cutoffMs): {
    targets: number;
    outbox: number;
    workers: number;
  } {
    return {
      targets: this.targets.pruneOlderThan(cutoffMs),
      outbox: this.outbox.pruneOlderThan(outboxCutoffMs),
      workers: this.workers.pruneOlderThan(cutoffMs),
    };
  }
}
