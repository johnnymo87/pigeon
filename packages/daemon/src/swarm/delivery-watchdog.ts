import type { StorageDb } from "../storage/database";
import type { SwarmMessageRecord } from "../storage/swarm-repo";
import type { StopNotifier } from "../notification-service";
import { resolveVerifyFamily } from "./verify-family";
import { notifySenderOfFailure } from "./notify-sender";
import { formatWakePayloadAlert, isSuppressedFromRecovery } from "./delivery-policy";

export const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000;
export const DEFAULT_VERIFY_AFTER_MS = 300_000;
export const DEFAULT_OVERDUE_ALERT_MS = 300_000;
export const DEFAULT_RECEIPT_GRACE_MS = 600_000;

export interface CycleSummary {
  checked: number;
  skipped: number;
  alerted: number;
  failed: number;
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
  intervalMs?: number;
  verifyAfterMs?: number;
  overdueAlertMs?: number;
  receiptGraceMs?: number;
  nowFn?: () => number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

function emptySummary(): CycleSummary {
  return { checked: 0, skipped: 0, alerted: 0, failed: 0 };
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
  private readonly intervalMs: number;
  private readonly verifyAfterMs: number;
  private readonly overdueAlertMs: number;
  private readonly receiptGraceMs: number;
  private readonly nowFn: () => number;
  private readonly log: (msg: string, fields?: Record<string, unknown>) => void;

  private readonly overdueAlerted = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(opts: DeliveryWatchdogOptions) {
    this.storage = opts.storage;
    this.notifier = opts.notifier;
    this.isReceiptPending = opts.isReceiptPending ?? (() => false);
    this.intervalMs = opts.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.verifyAfterMs = opts.verifyAfterMs ?? DEFAULT_VERIFY_AFTER_MS;
    this.overdueAlertMs = opts.overdueAlertMs ?? DEFAULT_OVERDUE_ALERT_MS;
    this.receiptGraceMs = opts.receiptGraceMs ?? DEFAULT_RECEIPT_GRACE_MS;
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
