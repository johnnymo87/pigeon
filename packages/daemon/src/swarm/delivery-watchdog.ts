import type { StorageDb } from "../storage/database";
import type { SwarmMessageRecord } from "../storage/swarm-repo";
import type { StopNotifier } from "../notification-service";
import { resolveVerifyFamily } from "./verify-family";
import {
  DELIVERY_DELAYED_KIND,
  DELIVERY_FAILED_KIND,
  formatDelayedNotice,
  notifySenderOfFailure,
} from "./notify-sender";
import { formatWakePayloadAlert, isSuppressedFromRecovery } from "./delivery-policy";
import { bankOrInsertSwarmMessage } from "./bank-or-insert";
import { makeMsgId } from "../ids";

export const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000;
export const DEFAULT_VERIFY_AFTER_MS = 300_000;
export const DEFAULT_OVERDUE_ALERT_MS = 300_000;
export const DEFAULT_RECEIPT_GRACE_MS = 600_000;
export const DEFAULT_UNSTEERABLE_WAIT_NOTICE_MS = 3 * 60 * 1000;

export interface CycleSummary {
  checked: number;
  skipped: number;
  alerted: number;
  failed: number;
  delayedNoticed: number;
}

export interface DeliveryWatchdogOptions {
  storage: StorageDb;
  notifier?: Pick<StopNotifier, "sendPlainAlert">;
  /**
   * True when a receipt-family handoff is still being tracked in-flight
   * (e.g. in `goose_inflight_turns` or queued on a GooseSessionRunner),
   * so the watchdog will not fail it while its turn is actively running.
   */
  isReceiptPending?: (msgId: string) => boolean;
  /**
   * True when honkd currently reports an active run on the target session that
   * pigeon cannot steer into (foreign/unknown ownership on a live honk runner),
   * so queued swarm mail is genuinely blocked behind an unsteerable turn.
   */
  isTargetBlockedByUnsteerableTurn?: (sessionId: string) => boolean;
  intervalMs?: number;
  verifyAfterMs?: number;
  overdueAlertMs?: number;
  receiptGraceMs?: number;
  unsteerableWaitNoticeMs?: number;
  nowFn?: () => number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

function emptySummary(): CycleSummary {
  return { checked: 0, skipped: 0, alerted: 0, failed: 0, delayedNoticed: 0 };
}

function humanDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 ? `${m}m${remS}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h${remM}m` : `${h}h`;
}

/**
 * Goose swarm delivery safety net:
 * 1. Overdue-queued alarm: catches a stopped or wedged arbiter when a
 *    scheduled wake sits queued and untouched past `overdueAlertMs`.
 * 2. Lost-receipt cleanup: fails a `receipt`-family handed-off row that is
 *    no longer tracked in-flight and has gone unconfirmed past `receiptGraceMs`,
 *    notifying the sender ("unobserved") and alerting on wakes.
 */
export class DeliveryWatchdog {
  private readonly storage: StorageDb;
  private readonly notifier: Pick<StopNotifier, "sendPlainAlert"> | undefined;
  private readonly isReceiptPending: (msgId: string) => boolean;
  private readonly isTargetBlockedByUnsteerableTurn: (sessionId: string) => boolean;
  private readonly intervalMs: number;
  private readonly verifyAfterMs: number;
  private readonly overdueAlertMs: number;
  private readonly receiptGraceMs: number;
  private readonly unsteerableWaitNoticeMs: number;
  private readonly nowFn: () => number;
  private readonly log: (msg: string, fields?: Record<string, unknown>) => void;

  private readonly overdueAlerted = new Set<string>();
  private readonly delayedNoticed = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(opts: DeliveryWatchdogOptions) {
    this.storage = opts.storage;
    this.notifier = opts.notifier;
    this.isReceiptPending = opts.isReceiptPending ?? (() => false);
    this.isTargetBlockedByUnsteerableTurn =
      opts.isTargetBlockedByUnsteerableTurn ?? (() => false);
    this.intervalMs = opts.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.verifyAfterMs = opts.verifyAfterMs ?? DEFAULT_VERIFY_AFTER_MS;
    this.overdueAlertMs = opts.overdueAlertMs ?? DEFAULT_OVERDUE_ALERT_MS;
    this.receiptGraceMs = opts.receiptGraceMs ?? DEFAULT_RECEIPT_GRACE_MS;
    this.unsteerableWaitNoticeMs =
      opts.unsteerableWaitNoticeMs ?? DEFAULT_UNSTEERABLE_WAIT_NOTICE_MS;
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.log =
      opts.log ?? ((m, f) => console.log(`[delivery-watchdog] ${m}`, f ?? ""));
  }

  start(intervalMs = this.intervalMs): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.processOnce().catch((err) => {
        this.log("processOnce unhandled error", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async processOnce(): Promise<CycleSummary> {
    if (this.running) return emptySummary();
    this.running = true;
    try {
      return await this.runCycle();
    } finally {
      this.running = false;
    }
  }

  private async alert(severity: "info" | "warning" | "error", text: string): Promise<void> {
    if (!this.notifier?.sendPlainAlert) {
      this.log("alert dropped (no sendPlainAlert)", { severity, text });
      return;
    }
    try {
      await this.notifier.sendPlainAlert(text, severity);
    } catch (err) {
      this.log("alert send failed", {
        severity,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private reconcileOverdueDedupe(overdueIds: ReadonlySet<string>): void {
    for (const msgId of this.overdueAlerted) {
      if (!overdueIds.has(msgId)) this.overdueAlerted.delete(msgId);
    }
  }

  private reconcileDelayedDedupe(queuedIds: ReadonlySet<string>): void {
    for (const msgId of this.delayedNoticed) {
      if (!queuedIds.has(msgId)) this.delayedNoticed.delete(msgId);
    }
  }

  /**
   * Notify local senders when swarm mail has sat queued past
   * `unsteerableWaitNoticeMs` (default 3m) behind a goose turn pigeon cannot
   * steer into (foreign/unknown run ownership). Batched per (sender, target)
   * and emitted once per message.
   */
  private notifyUnsteerableQueued(now: number, counts: CycleSummary): void {
    const queuedSwarmRows = this.storage.gooseInflight
      .listAll()
      .filter((r) => r.state === "queued" && r.commandId.startsWith("swarm:"));
    const currentQueuedIds = new Set(queuedSwarmRows.map((r) => r.commandId.slice(6)));
    this.reconcileDelayedDedupe(currentQueuedIds);

    interface WaitingEntry {
      msgId: string;
      fromSession: string;
      toSession: string;
      backendSessionId: string;
      createdAt: number;
    }

    const groups = new Map<string, WaitingEntry[]>();

    for (const inflight of queuedSwarmRows) {
      const msgId = inflight.commandId.slice(6);
      if (this.delayedNoticed.has(msgId)) continue;
      if (now - inflight.createdAt < this.unsteerableWaitNoticeMs) continue;
      if (!this.isTargetBlockedByUnsteerableTurn(inflight.sessionId)) continue;

      const swarmRow = this.storage.swarm.getByMsgId(msgId);
      if (!swarmRow) continue;
      if (swarmRow.state !== "handed_off" || swarmRow.verifiedAt !== null) continue;
      if (swarmRow.kind === DELIVERY_FAILED_KIND || swarmRow.kind === DELIVERY_DELAYED_KIND) {
        this.delayedNoticed.add(msgId);
        continue;
      }
      if (swarmRow.fromSession === swarmRow.toSession) {
        this.delayedNoticed.add(msgId);
        continue;
      }
      if (!/^(ses|gse)_[A-Za-z0-9_-]+$/.test(swarmRow.fromSession)) {
        this.delayedNoticed.add(msgId);
        continue;
      }

      // Relayed-in messages cannot receive a local `from="pigeon"` notice because
      // daemon-minted pigeon notices never cross the relay.
      const inbound = this.storage.relayInbound.get(msgId);
      if (
        inbound &&
        inbound.fromSession === swarmRow.fromSession &&
        inbound.toSession === (swarmRow.toSession ?? null)
      ) {
        this.delayedNoticed.add(msgId);
        this.log("skipped delayed notice for relayed-in message", {
          msgId,
          fromMachine: inbound.fromMachine,
          toSession: inflight.sessionId,
        });
        continue;
      }

      const key = `${swarmRow.fromSession}\0${inflight.sessionId}`;
      const list = groups.get(key) ?? [];
      list.push({
        msgId,
        fromSession: swarmRow.fromSession,
        toSession: inflight.sessionId,
        backendSessionId: inflight.backendSessionId,
        createdAt: inflight.createdAt,
      });
      groups.set(key, list);
    }

    for (const entries of groups.values()) {
      entries.sort((a, b) => a.createdAt - b.createdAt);
      const oldest = entries[0]!;
      const waitMs = Math.max(0, now - oldest.createdAt);
      const payload = formatDelayedNotice({
        msgIds: entries.map((e) => e.msgId),
        toSession: oldest.toSession,
        backendSessionId: oldest.backendSessionId,
        waitDuration: humanDuration(waitMs),
      });
      const result = bankOrInsertSwarmMessage(
        this.storage,
        {
          msgId: makeMsgId(),
          fromSession: "pigeon",
          toSession: oldest.fromSession,
          channel: null,
          kind: DELIVERY_DELAYED_KIND,
          priority: "normal",
          replyTo: oldest.msgId,
          payload,
        },
        now,
      );
      for (const e of entries) {
        this.delayedNoticed.add(e.msgId);
      }
      if (result.status === "refused") {
        this.log("delayed notice refused", {
          fromSession: oldest.fromSession,
          toSession: oldest.toSession,
          error: result.error,
        });
        continue;
      }
      counts.delayedNoticed++;
      this.log("delayed notice sent", {
        fromSession: oldest.fromSession,
        toSession: oldest.toSession,
        msgIds: entries.map((e) => e.msgId),
        waitMs,
      });
    }
  }

  private async runCycle(): Promise<CycleSummary> {
    const now = this.nowFn();
    const counts = emptySummary();

    const overdueRows = this.storage.swarm.listOverdueQueued(
      now,
      this.overdueAlertMs,
    );
    this.reconcileOverdueDedupe(new Set(overdueRows.map((r) => r.msgId)));
    for (const row of overdueRows) {
      if (!this.overdueAlerted.has(row.msgId)) {
        this.overdueAlerted.add(row.msgId);
        counts.alerted++;
        const overdueMs = now - (row.deliverAt ?? now);
        const untouchedMs = now - row.updatedAt;
        await this.alert(
          "error",
          `delivery watchdog: msg ${row.msgId} to ${row.toSession ?? "unknown"} ` +
            `is still queued, overdue by ${humanDuration(overdueMs)} (${overdueMs}ms) ` +
            `and untouched for ${humanDuration(untouchedMs)} (${untouchedMs}ms) — ` +
            `nothing is retrying it, so the arbiter delivery loop appears to be ` +
            `stopped or wedged for this target. This wake will not fire until ` +
            `delivery resumes.`,
        );
        this.log("alerted", {
          msgId: row.msgId,
          sessionId: row.toSession,
          reason: "overdue-queued",
        });
      }
    }

    const rows = this.storage.swarm.listUnverifiedHandedOff(
      now,
      this.verifyAfterMs,
    );

    for (const row of rows) {
      counts.checked++;
      const family = resolveVerifyFamily(row.verifyFamily);
      if (family !== "receipt") {
        counts.skipped++;
        continue;
      }
      this.processReceiptRow(row, now, counts);
    }

    this.notifyUnsteerableQueued(now, counts);

    return counts;
  }

  private processReceiptRow(
    row: SwarmMessageRecord,
    now: number,
    counts: CycleSummary,
  ): void {
    const sessionId = row.toSession ?? "unknown";
    if (this.isReceiptPending(row.msgId)) {
      counts.skipped++;
      this.log("skipped", {
        msgId: row.msgId,
        sessionId,
        reason: "receipt-pending",
      });
      return;
    }

    const age = now - (row.handedOffAt ?? now);
    if (age < this.receiptGraceMs) {
      counts.skipped++;
      this.log("skipped", {
        msgId: row.msgId,
        sessionId,
        reason: "receipt-within-grace",
      });
      return;
    }

    const reason = `no turn-end receipt after ${humanDuration(age)}`;
    let marked = false;
    this.storage.db.transaction(() => {
      if (!this.storage.swarm.markFailed(row.msgId, now)) return;
      marked = true;

      if (isSuppressedFromRecovery(row)) {
        this.storage.alerts.enqueue({
          source: "receipt-overdue",
          refMsgId: row.msgId,
          text: formatWakePayloadAlert(
            row,
            `${reason}; the payload was accepted by the backend but no turn was ` +
              `confirmed to have run it`,
            "delivery watchdog: wake handed off but never confirmed",
          ),
          severity: "error",
          now,
        });
      }

      if (row.fromSession !== row.toSession) {
        notifySenderOfFailure(this.storage, row, reason, now, "unobserved");
      }
    })();

    if (!marked) {
      counts.skipped++;
      return;
    }

    counts.failed++;
    this.log("failed", {
      msgId: row.msgId,
      sessionId,
      reason: "receipt-overdue",
    });
  }
}
