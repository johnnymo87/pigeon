import { describe, expect, it, vi } from "vitest";
import { openStorageDb } from "../src/storage/database";
import { GOOSE_BACKEND_KIND } from "../src/goose/backend-kind";
import {
  DeliveryWatchdog,
  DEFAULT_OVERDUE_ALERT_MS,
  DEFAULT_RECEIPT_GRACE_MS,
  DEFAULT_VERIFY_AFTER_MS,
} from "../src/swarm/delivery-watchdog";

describe("DeliveryWatchdog (Goose receipt cleanup + overdue-queued alarm)", () => {
  it("alerts once when a scheduled wake sits queued and untouched past overdueAlertMs", async () => {
    const storage = openStorageDb(":memory:");
    const alerts: Array<{ text: string; severity: string }> = [];
    let now = 1_000;

    storage.swarm.insert(
      {
        msgId: "m_wake_overdue",
        fromSession: "gse_coord",
        toSession: "gse_coord",
        channel: null,
        kind: "wake",
        priority: "normal",
        replyTo: null,
        payload: "check rollout",
        deliverAt: 2_000,
        expiresAt: 10_000_000,
      },
      now,
    );

    const watchdog = new DeliveryWatchdog({
      storage,
      notifier: {
        sendPlainAlert: vi.fn(async (text, severity) => {
          alerts.push({ text, severity });
        }),
      },
      nowFn: () => now,
      log: () => {},
    });

    // Advance past deliverAt + DEFAULT_OVERDUE_ALERT_MS
    now = 2_000 + DEFAULT_OVERDUE_ALERT_MS + 1_000;
    const s1 = await watchdog.processOnce();
    expect(s1.alerted).toBe(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.severity).toBe("error");
    expect(alerts[0]!.text).toContain("m_wake_overdue");
    expect(alerts[0]!.text).toContain("still queued");

    // Second tick does not re-alert (deduped)
    const s2 = await watchdog.processOnce();
    expect(s2.alerted).toBe(0);
    expect(alerts).toHaveLength(1);

    storage.db.close();
  });

  it("skips a receipt-family row while isReceiptPending is true or within grace", async () => {
    const storage = openStorageDb(":memory:");
    let now = 1_000;
    let pending = true;

    storage.swarm.insert(
      {
        msgId: "m_receipt_1",
        fromSession: "gse_sender",
        toSession: "gse_target",
        channel: null,
        kind: "chat",
        priority: "normal",
        replyTo: null,
        payload: "hello goose",
      },
      now,
    );
    storage.swarm.markHandedOff("m_receipt_1", now, "receipt");

    const watchdog = new DeliveryWatchdog({
      storage,
      isReceiptPending: () => pending,
      nowFn: () => now,
      log: () => {},
    });

    // Past verifyAfterMs AND past receiptGraceMs, but still pending -> skipped
    now = 1_000 + DEFAULT_RECEIPT_GRACE_MS + 60_000;
    const s1 = await watchdog.processOnce();
    expect(s1.skipped).toBe(1);
    expect(s1.failed).toBe(0);
    expect(storage.swarm.getByMsgId("m_receipt_1")!.state).toBe("handed_off");

    // No longer pending, but within receiptGraceMs -> skipped
    pending = false;
    now = 1_000 + DEFAULT_VERIFY_AFTER_MS + 10_000;
    const s2 = await watchdog.processOnce();
    expect(s2.skipped).toBe(1);
    expect(s2.failed).toBe(0);

    storage.db.close();
  });

  it("fails an overdue unconfirmed receipt row, notifies sender (unobserved), and alerts on wakes", async () => {
    const storage = openStorageDb(":memory:");
    let now = 1_000;

    storage.sessions.upsert(
      {
        sessionId: "gse_sender",
        notify: true,
        backendKind: GOOSE_BACKEND_KIND,
        backendEndpoint: "ws://127.0.0.1:3400/acp",
      },
      now,
    );

    storage.swarm.insert(
      {
        msgId: "m_receipt_lost",
        fromSession: "gse_sender",
        toSession: "gse_target",
        channel: null,
        kind: "wake.check",
        priority: "normal",
        replyTo: null,
        payload: "resume work",
        deliverAt: now,
        expiresAt: now + 3_600_000,
      },
      now,
    );
    storage.swarm.markHandedOff("m_receipt_lost", now, "receipt");

    const watchdog = new DeliveryWatchdog({
      storage,
      isReceiptPending: () => false,
      nowFn: () => now,
      log: () => {},
    });

    now = 1_000 + DEFAULT_RECEIPT_GRACE_MS + 1_000;
    const summary = await watchdog.processOnce();
    expect(summary.failed).toBe(1);
    expect(storage.swarm.getByMsgId("m_receipt_lost")!.state).toBe("failed");

    // Sender gets a delivery.failed notice worded as unobserved (not safe to resend)
    const notices = storage.db
      .prepare("SELECT * FROM swarm_messages WHERE kind = 'delivery.failed' AND to_session = 'gse_sender'")
      .all() as Array<{ payload: string }>;
    expect(notices).toHaveLength(1);
    expect(notices[0]!.payload).toContain("m_receipt_lost");
    expect(notices[0]!.payload).not.toContain("safe to resend");

    // Wake alert was enqueued
    const queuedAlerts = storage.db
      .prepare("SELECT source, ref_msg_id, text FROM operational_alerts WHERE source = 'receipt-overdue'")
      .all() as Array<{ source: string; ref_msg_id: string; text: string }>;
    expect(queuedAlerts).toHaveLength(1);
    expect(queuedAlerts[0]!.ref_msg_id).toBe("m_receipt_lost");

    storage.db.close();
  });

  it("skips non-receipt rows (e.g. legacy transcript rows)", async () => {
    const storage = openStorageDb(":memory:");
    let now = 1_000;

    storage.swarm.insert(
      {
        msgId: "m_legacy_transcript",
        fromSession: "ses_a",
        toSession: "ses_b",
        channel: null,
        kind: "chat",
        priority: "normal",
        replyTo: null,
        payload: "legacy",
      },
      now,
    );
    storage.swarm.markHandedOff("m_legacy_transcript", now);

    const watchdog = new DeliveryWatchdog({
      storage,
      nowFn: () => now,
      log: () => {},
    });

    now = 1_000 + DEFAULT_RECEIPT_GRACE_MS + 1_000;
    const summary = await watchdog.processOnce();
    expect(summary.checked).toBe(1);
    expect(summary.skipped).toBe(1);
    expect(summary.failed).toBe(0);
    expect(storage.swarm.getByMsgId("m_legacy_transcript")!.state).toBe("handed_off");

    storage.db.close();
  });
});
