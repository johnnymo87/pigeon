/**
 * Remote goose worker turn-event relay (B-side producer + A-side consumer, eng-agent-platform-ul4.30).
 *
 * B side (target host, e.g. devbox or macbook):
 *   - Receives raw honkd `/goose/turn-event` bodies via `onTurnEvent()` BEFORE `notify`/`own_turn` filters.
 *   - Looks up target by `native_id` (resilient to session-reaper unregistering `gse_` rows after 7d)
 *     or by `session_id` via `storage.sessions.getByBackendSessionId`.
 *   - Buffers events for unknown `native_id`s for 5 min in memory to cover the first-turn race
 *     (honk launch prompts before `remote-launch-receiver` registers the target).
 *   - Flushes durably through `remote_turn_outbox` -> Worker `POST /turns/relay`.
 *   - Reconciles orphaned `turn.started` targets periodically by asking local honkd (`session/list`).
 *
 * A side (launching host, e.g. cloudbox):
 *   - `processIncoming()` ingests `turn_events` polled from the Worker, sorted by `(session_id, seq, at_ms)`,
 *     stamping monotonic `effective_ms = max(now_A, prev + 1)` so sleeping/clock-skewed hosts never break
 *     stall-watch `shown_as_of` / quiet watermarks.
 */

import { createHash } from "node:crypto";
import type { StorageDb } from "../storage/database";
import type {
  RemoteTurnAckItem,
  RemoteTurnEventBody,
  RemoteTurnsClient,
} from "../worker/remote-turns-client";
import { capText } from "../goose/render-turn";
import { webSocketTransport } from "../goose/ws-transport";

export const TURN_TEXT_CAP_CHARS = 12_000;
const TURN_MAX_BODY_BYTES = 44 * 1024; // comfortably below worker's 48 KiB JSON limit
export const BUFFER_TTL_MS = 5 * 60_000;
const BUFFER_MAX_SESSIONS = 200;
const BUFFER_MAX_PER_SESSION = 10;
const RECONCILE_MIN_AGE_MS = 60_000;
const GSE_RE = /^gse_[A-Za-z0-9_-]{8,128}$/;
const MACHINE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const EVENT_ID_RE = /^[^:\s]{1,128}$/;

export interface RawHookTurnEvent {
  type: "turn.started" | "turn.ended";
  session_id: string; // goose native id
  upstream_id: string;
  at_ms?: number;
  prompt_text?: string | null;
  final_text?: string | null;
  stop_reason?: string | null;
  honk_reason?: string | null;
  error?: string | null;
  usage?: Record<string, unknown> | null;
}

interface BufferedRawEvent {
  event: RawHookTurnEvent;
  bufferedAt: number;
}

export type HonkRunningChecker = (
  wantedByCwd: Map<string, Set<string>>,
) => Promise<Map<string, boolean> | null>;

export interface RemoteTurnRelayDeps {
  storage: StorageDb;
  client: Pick<RemoteTurnsClient, "send" | "ack">;
  selfMachineId: string;
  checkHonkRunning?: HonkRunningChecker;
  nowFn?: () => number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

export function deterministicTurnEventId(
  nativeId: string,
  upstreamId: string,
  type: "turn.started" | "turn.ended",
): string {
  const hash = createHash("sha256").update(`${nativeId}\0${upstreamId}\0${type}`).digest("hex").slice(0, 32);
  return `te_${hash}`;
}

function capOpt(text: unknown): string | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const c = capText(text, TURN_TEXT_CAP_CHARS);
  return c.truncated ? `${c.text}\n\n[... truncated]` : c.text;
}

function optStr(val: unknown, maxLen: number): string | null {
  if (typeof val !== "string" || val.length === 0) return null;
  return val.length > maxLen ? val.slice(0, maxLen) : val;
}

export class RemoteTurnRelay {
  private readonly storage: StorageDb;
  private readonly client: Pick<RemoteTurnsClient, "send" | "ack">;
  private readonly selfMachineId: string;
  private readonly checkHonkRunning?: HonkRunningChecker;
  private readonly nowFn: () => number;
  private readonly log: (msg: string, fields?: Record<string, unknown>) => void;
  private readonly buffer = new Map<string, BufferedRawEvent[]>();
  private ticking = false;
  private reconciling = false;

  constructor(deps: RemoteTurnRelayDeps) {
    this.storage = deps.storage;
    this.client = deps.client;
    this.selfMachineId = deps.selfMachineId;
    this.checkHonkRunning = deps.checkHonkRunning;
    this.nowFn = deps.nowFn ?? Date.now;
    this.log = deps.log ?? ((msg, fields) => console.log(`[remote-turns] ${msg}`, fields ?? ""));
  }

  /**
   * B side: register a newly remote-launched session as a turn-relay target and flush any
   * turn events that arrived while `honk launch` was still finishing.
   */
  onTargetRegistered(input: {
    sessionId: string;
    nativeId: string | null;
    fromMachine: string;
    launchId: string;
    fromSession: string;
    tag: string | null;
    directory: string;
  }): void {
    const now = this.nowFn();
    const sessRow = this.storage.sessions.get(input.sessionId);
    const resolvedNative = input.nativeId || sessRow?.backendSessionId || null;

    this.storage.remoteTurns.targets.register({
      sessionId: input.sessionId,
      nativeId: resolvedNative,
      fromMachine: input.fromMachine,
      launchId: input.launchId,
      fromSession: input.fromSession,
      tag: input.tag,
      directory: input.directory,
      now,
    });

    if (resolvedNative) {
      const buffered = this.buffer.get(resolvedNative);
      if (buffered && buffered.length > 0) {
        this.buffer.delete(resolvedNative);
        for (const item of buffered) {
          if (now - item.bufferedAt <= BUFFER_TTL_MS) {
            this.enqueueForTarget(input.sessionId, item.event);
          }
        }
        void this.tick();
      }
    }
  }

  /**
   * B side: called from `POST /goose/turn-event` BEFORE `notify` / `own_turn` skips.
   * Never throws.
   */
  onTurnEvent(raw: RawHookTurnEvent): void {
    try {
      const nativeId = raw.session_id;
      if (!nativeId) return;

      let target = this.storage.remoteTurns.targets.getByNativeId(nativeId);
      if (!target) {
        const sessRow = this.storage.sessions.getByBackendSessionId(nativeId);
        if (sessRow) {
          target = this.storage.remoteTurns.targets.getBySessionId(sessRow.sessionId);
        }
      }

      if (target) {
        this.enqueueForTarget(target.sessionId, raw);
        void this.tick();
        return;
      }

      // Not yet registered: keep in short-lived buffer to cover the first-turn race.
      const now = this.nowFn();
      this.pruneBuffer(now);
      let list = this.buffer.get(nativeId);
      if (!list) {
        if (this.buffer.size >= BUFFER_MAX_SESSIONS) {
          const oldestKey = this.buffer.keys().next().value;
          if (oldestKey !== undefined) this.buffer.delete(oldestKey);
        }
        list = [];
        this.buffer.set(nativeId, list);
      }
      if (list.length < BUFFER_MAX_PER_SESSION) {
        list.push({ event: raw, bufferedAt: now });
      }
    } catch (err) {
      this.log("onTurnEvent error", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private pruneBuffer(now: number): void {
    for (const [key, list] of this.buffer.entries()) {
      const kept = list.filter((e) => now - e.bufferedAt <= BUFFER_TTL_MS);
      if (kept.length === 0) this.buffer.delete(key);
      else if (kept.length !== list.length) this.buffer.set(key, kept);
    }
  }

  private enqueueForTarget(
    sessionId: string,
    raw: RawHookTurnEvent,
    opts?: { eventIdSuffix?: string },
  ): void {
    const target = this.storage.remoteTurns.targets.getBySessionId(sessionId);
    if (!target || target.fromMachine === this.selfMachineId) return;

    const now = this.nowFn();
    const nativeId = raw.session_id || target.nativeId || sessionId;
    const baseEventId = deterministicTurnEventId(nativeId, raw.upstream_id, raw.type);
    const eventId = opts?.eventIdSuffix ? `${baseEventId}${opts.eventIdSuffix}` : baseEventId;
    const seq = this.storage.remoteTurns.targets.allocateSeqAndMark(
      target.sessionId,
      raw.type,
      raw.upstream_id,
      raw.session_id || null,
      now,
    );

    const sessRow = this.storage.sessions.get(target.sessionId);
    const atMs =
      typeof raw.at_ms === "number" && Number.isFinite(raw.at_ms) && raw.at_ms > 0
        ? Math.floor(raw.at_ms)
        : now;

    // Drop prompt_text on turn.ended (A already gets it on turn.started) and cap every
    // metadata field to worker limits so body_json never trips 400 invalid.
    const body: RemoteTurnEventBody = {
      event_id: eventId,
      to_machine: target.fromMachine,
      session_id: target.sessionId,
      type: raw.type,
      upstream_id: optStr(raw.upstream_id, 128) ?? raw.upstream_id.slice(0, 128),
      seq,
      at_ms: atMs,
      launch_id: optStr(target.launchId, 128),
      from_session: optStr(target.fromSession, 128),
      tag: optStr(target.tag, 128),
      directory: optStr(target.directory || sessRow?.cwd || null, 512),
      title: optStr(sessRow?.title || sessRow?.label || null, 512),
      cwd: optStr(sessRow?.cwd || target.directory || null, 512),
      native_id: optStr(nativeId, 128),
      prompt_text: raw.type === "turn.started" ? capOpt(raw.prompt_text) : null,
      final_text: raw.type === "turn.ended" ? capOpt(raw.final_text) : null,
      stop_reason: raw.type === "turn.ended" ? optStr(raw.stop_reason, 128) : null,
      honk_reason: raw.type === "turn.ended" ? optStr(raw.honk_reason, 128) : null,
      error: raw.type === "turn.ended" ? optStr(raw.error, 4096) : null,
      usage: raw.type === "turn.ended" && raw.usage && typeof raw.usage === "object" ? raw.usage : null,
    };

    // Enforce UTF-8 serialized byte budget (multi-byte UTF-8 + JSON escaping can expand strings).
    let serialized = JSON.stringify(body);
    if (Buffer.byteLength(serialized, "utf8") > TURN_MAX_BODY_BYTES) {
      if (body.prompt_text) {
        body.prompt_text = `${capText(body.prompt_text, 4_000).text}\n\n[... truncated]`;
      }
      if (body.final_text) {
        body.final_text = `${capText(body.final_text, 4_000).text}\n\n[... truncated]`;
      }
      serialized = JSON.stringify(body);
      if (Buffer.byteLength(serialized, "utf8") > TURN_MAX_BODY_BYTES) {
        body.prompt_text = null;
        body.final_text = null;
        body.usage = null;
        serialized = JSON.stringify(body);
      }
    }

    this.storage.remoteTurns.outbox.enqueue({
      eventId,
      toMachine: target.fromMachine,
      sessionId: target.sessionId,
      bodyJson: serialized,
      now,
    });
  }

  /** B side: drain due outbox items to Worker `POST /turns/relay`. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.nowFn();
      this.storage.remoteTurns.outbox.expireOverdue(now);
      const due = this.storage.remoteTurns.outbox.listDue(now, 20);
      for (const row of due) {
        let parsed: RemoteTurnEventBody;
        try {
          parsed = JSON.parse(row.bodyJson) as RemoteTurnEventBody;
        } catch {
          this.storage.remoteTurns.outbox.markFailed(row.eventId, "corrupt body_json", now);
          continue;
        }
        let ans = await this.client.send(parsed);
        // Never leave A thinking a worker is busy forever because a turn.ended payload tripped
        // validation: retry once with text/metadata stripped (minimal tombstone).
        if (ans.kind === "permanent" && ans.code === "invalid" && parsed.type === "turn.ended") {
          const minimal: RemoteTurnEventBody = {
            event_id: parsed.event_id,
            to_machine: parsed.to_machine,
            session_id: parsed.session_id,
            type: "turn.ended",
            upstream_id: parsed.upstream_id.slice(0, 128),
            seq: parsed.seq,
            at_ms: parsed.at_ms,
            honk_reason: parsed.honk_reason ?? "truncated",
          };
          ans = await this.client.send(minimal);
        }
        const afterNow = this.nowFn();
        if (ans.kind === "accepted") {
          this.storage.remoteTurns.outbox.markSent(row.eventId, afterNow);
        } else if (ans.kind === "permanent") {
          this.storage.remoteTurns.outbox.markFailed(row.eventId, `${ans.code}: ${ans.detail}`, afterNow);
          this.log("turn event permanently rejected", {
            eventId: row.eventId,
            toMachine: row.toMachine,
            code: ans.code,
            detail: ans.detail,
          });
        } else {
          const backoff = Math.min(60_000, 5_000 * Math.pow(2, Math.min(row.attempts, 5)));
          this.storage.remoteTurns.outbox.markRetry(row.eventId, afterNow + backoff, ans.detail);
        }
      }
    } catch (err) {
      this.log("tick error", { error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.ticking = false;
    }
  }

  /**
   * B side: check any targets whose last relayed event was `turn.started` (older than 60s)
   * against local honkd. If honkd confirms the session is not running, emit a synthetic
   * `turn.ended` (`honk_reason="reconciled"`) so A does not show it busy forever.
   */
  async reconcileInFlight(): Promise<number> {
    if (this.reconciling || !this.checkHonkRunning) return 0;
    this.reconciling = true;
    try {
      const now = this.nowFn();
      const targets = this.storage.remoteTurns.targets.listInFlightOlderThan(now - RECONCILE_MIN_AGE_MS);
      if (targets.length === 0) return 0;

      const wantedByCwd = new Map<string, Set<string>>();
      for (const t of targets) {
        if (!t.nativeId || !t.lastUpstreamId) continue;
        const cwd = this.storage.sessions.get(t.sessionId)?.cwd || t.directory;
        if (!cwd) continue;
        let set = wantedByCwd.get(cwd);
        if (!set) {
          set = new Set<string>();
          wantedByCwd.set(cwd, set);
        }
        set.add(t.nativeId);
      }
      if (wantedByCwd.size === 0) return 0;

      const runningMap = await this.checkHonkRunning(wantedByCwd);
      if (runningMap === null) return 0; // honkd unreachable -> do not guess

      let reconciled = 0;
      for (const target of targets) {
        if (!target.nativeId || !target.lastUpstreamId) continue;
        // Re-check latest state in case a real turn.ended arrived while awaiting honkd.
        const fresh = this.storage.remoteTurns.targets.getBySessionId(target.sessionId);
        if (!fresh || fresh.lastEventType !== "turn.started" || fresh.lastUpstreamId !== target.lastUpstreamId) {
          continue;
        }
        // Only reconcile when honkd explicitly confirmed not running (false); undefined means unknown.
        if (runningMap.get(target.nativeId) !== false) continue;

        this.enqueueForTarget(
          target.sessionId,
          {
            type: "turn.ended",
            session_id: target.nativeId,
            upstream_id: target.lastUpstreamId,
            at_ms: this.nowFn(),
            honk_reason: "reconciled",
          },
          { eventIdSuffix: "_rec" },
        );
        reconciled++;
      }

      if (reconciled > 0) {
        this.log("reconciled orphaned remote turns", { reconciled });
        void this.tick();
      }
      return reconciled;
    } catch (err) {
      this.log("reconcileInFlight error", { error: err instanceof Error ? err.message : String(err) });
      return 0;
    } finally {
      this.reconciling = false;
    }
  }

  /**
   * A side: ingest `turn_events` polled from the Worker, persist into `remote_workers` +
   * `remote_worker_turns`, and return acks for the poller to send to `POST /turns/relay/ack`.
   */
  processIncoming(items: unknown[]): RemoteTurnAckItem[] {
    const acks: RemoteTurnAckItem[] = [];
    if (!Array.isArray(items) || items.length === 0) return acks;

    interface ValidItem {
      fromMachine: string;
      eventId: string;
      sessionId: string;
      type: "turn.started" | "turn.ended";
      upstreamId: string;
      seq: number;
      atMs: number;
      launchId: string | null;
      fromSession: string | null;
      tag: string | null;
      directory: string | null;
      title: string | null;
      cwd: string | null;
      nativeId: string | null;
      promptText: string | null;
      finalText: string | null;
      stopReason: string | null;
      honkReason: string | null;
      error: string | null;
      usageJson: string | null;
    }

    const valid: ValidItem[] = [];
    for (const raw of items) {
      if (typeof raw !== "object" || raw === null) continue;
      const it = raw as Record<string, unknown>;
      if (it.item !== "turn_event") continue;

      const fromMachine = typeof it.from_machine === "string" ? it.from_machine : "";
      const eventId = typeof it.event_id === "string" ? it.event_id : "";
      if (!MACHINE_RE.test(fromMachine) || !EVENT_ID_RE.test(eventId)) continue;

      const sessionId = typeof it.session_id === "string" ? it.session_id : "";
      const type = it.type;
      const upstreamId = typeof it.upstream_id === "string" ? it.upstream_id : "";
      const seq = typeof it.seq === "number" && Number.isInteger(it.seq) && it.seq >= 0 ? it.seq : 0;
      const atMs = typeof it.at_ms === "number" && Number.isFinite(it.at_ms) && it.at_ms > 0 ? Math.floor(it.at_ms) : 0;

      if (!GSE_RE.test(sessionId) || (type !== "turn.started" && type !== "turn.ended") || !upstreamId || atMs <= 0) {
        acks.push({ from_machine: fromMachine, event_id: eventId, outcome: "refused" });
        continue;
      }

      valid.push({
        fromMachine,
        eventId,
        sessionId,
        type,
        upstreamId,
        seq,
        atMs,
        launchId: optStr(it.launch_id, 128),
        fromSession: optStr(it.from_session, 128),
        tag: optStr(it.tag, 128),
        directory: optStr(it.directory, 512),
        title: optStr(it.title, 512),
        cwd: optStr(it.cwd, 512),
        nativeId: optStr(it.native_id, 128),
        promptText: typeof it.prompt_text === "string" ? it.prompt_text : null,
        finalText: typeof it.final_text === "string" ? it.final_text : null,
        stopReason: optStr(it.stop_reason, 128),
        honkReason: optStr(it.honk_reason, 128),
        error: optStr(it.error, 4096),
        usageJson: it.usage && typeof it.usage === "object" ? JSON.stringify(it.usage) : null,
      });
    }

    // Order within a batch by (sessionId, seq, atMs) so effective_ms preserves exact sequence.
    valid.sort(
      (a, b) =>
        a.sessionId.localeCompare(b.sessionId) ||
        a.seq - b.seq ||
        a.atMs - b.atMs,
    );

    const now = this.nowFn();
    for (const v of valid) {
      try {
        const existingWorker = this.storage.remoteTurns.workers.get(v.sessionId);
        if (existingWorker && existingWorker.machine !== v.fromMachine) {
          acks.push({ from_machine: v.fromMachine, event_id: v.eventId, outcome: "refused" });
          continue;
        }
        this.storage.db.transaction(() => {
          this.storage.remoteTurns.workers.upsertFromTurnEvent({
            sessionId: v.sessionId,
            machine: v.fromMachine,
            launchId: v.launchId,
            fromSession: v.fromSession,
            tag: v.tag,
            directory: v.directory,
            title: v.title,
            cwd: v.cwd,
            nativeId: v.nativeId,
            now,
          });
          this.storage.remoteTurns.turns.insertEvent({
            eventId: v.eventId,
            sessionId: v.sessionId,
            fromMachine: v.fromMachine,
            type: v.type,
            upstreamId: v.upstreamId,
            seq: v.seq,
            atMs: v.atMs,
            promptText: v.promptText,
            finalText: v.finalText,
            stopReason: v.stopReason,
            honkReason: v.honkReason,
            error: v.error,
            usageJson: v.usageJson,
            receivedAt: now,
          });
        })();
        acks.push({ from_machine: v.fromMachine, event_id: v.eventId, outcome: "delivered" });
      } catch (err) {
        this.log("failed to persist incoming turn event", {
          eventId: v.eventId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return acks;
  }
}

/**
 * Lightweight ACP `session/list` probe against local honkd for `reconcileInFlight`.
 * Returns Map<nativeId, isRunning> for sessions listed under `cwds`, or null if honkd is unreachable.
 */
export function createHonkRunningChecker(url: string, authToken?: string): HonkRunningChecker {
  const transportFactory = webSocketTransport(authToken);
  return async (wantedByCwd: Map<string, Set<string>>): Promise<Map<string, boolean> | null> => {
    let transport: Awaited<ReturnType<typeof transportFactory>> | null = null;
    try {
      transport = await transportFactory(url);
      let nextId = 1;
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

      transport.onMessage((raw) => {
        try {
          const msg = JSON.parse(raw) as { id?: number; result?: unknown; error?: { message?: string } };
          if (typeof msg.id === "number" && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message ?? "rpc error"));
            else p.resolve(msg.result);
          }
        } catch {
          // ignore non-json frames
        }
      });
      transport.onClose(() => {
        for (const p of pending.values()) p.reject(new Error("socket closed"));
        pending.clear();
      });

      const rpc = (method: string, params: Record<string, unknown>, timeoutMs = 8_000): Promise<unknown> => {
        const id = nextId++;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`${method} timed out`));
          }, timeoutMs);
          pending.set(id, {
            resolve: (v) => {
              clearTimeout(timer);
              resolve(v);
            },
            reject: (e) => {
              clearTimeout(timer);
              reject(e);
            },
          });
          transport!.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        });
      };

      const initRes = (await rpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        _meta: { honk: {} },
      })) as { _meta?: { honk?: unknown } } | null;
      if (!initRes || !initRes._meta || !("honk" in initRes._meta)) {
        return null;
      }

      const out = new Map<string, boolean>();
      for (const [cwd, wanted] of wantedByCwd.entries()) {
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const res = (await rpc("session/list", cursor ? { cwd, cursor } : { cwd })) as {
            sessions?: Array<{
              sessionId?: string;
              id?: string;
              running?: boolean;
              _meta?: { honk?: { running?: boolean } };
            }>;
            nextCursor?: string;
            next_cursor?: string;
          } | null;
          if (!res || !Array.isArray(res.sessions)) break;
          for (const s of res.sessions) {
            const sid = s.sessionId ?? s.id;
            if (!sid || !wanted.has(sid)) continue;
            const running = Boolean(s._meta?.honk?.running ?? s.running);
            out.set(sid, running);
          }
          cursor = res.nextCursor ?? res.next_cursor;
          const allFound = [...wanted].every((id) => out.has(id));
          if (!cursor || allFound) break;
        }
      }
      return out;
    } catch {
      return null;
    } finally {
      try {
        transport?.close();
      } catch {
        // ignore
      }
    }
  };
}
