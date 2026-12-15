import { describe, expect, it, vi } from "vitest";
import { openStorageDb } from "../src/storage/database";
import { GOOSE_BACKEND_KIND } from "../src/goose/backend-kind";
import {
  DeliveryWatchdog,
  DEFAULT_OVERDUE_ALERT_MS,
  DEFAULT_RECEIPT_GRACE_MS,
  DEFAULT_UNSTEERABLE_WAIT_NOTICE_MS,
  DEFAULT_VERIFY_AFTER_MS,
} from "../src/swarm/delivery-watchdog";
import { DELIVERY_DELAYED_KIND } from "../src/swarm/notify-sender";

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

  it("notifies sender once (batched per target) when swarm mail waits >3 min behind an unsteerable turn", async () => {
    const storage = openStorageDb(":memory:");
    let now = 1_000;
    let blockedByUnsteerable = true;

    storage.sessions.upsert(
      {
        sessionId: "gse_coord",
        notify: true,
        backendKind: GOOSE_BACKEND_KIND,
        backendEndpoint: "ws://127.0.0.1:3400/acp",
        backendSessionId: "20261215_coord",
      },
      now,
    );
    storage.sessions.upsert(
      {
        sessionId: "gse_worker",
        notify: true,
        backendKind: GOOSE_BACKEND_KIND,
        backendEndpoint: "ws://127.0.0.1:3400/acp",
        backendSessionId: "20261215_5",
      },
      now,
    );

    for (const [msgId, offset] of [
      ["m_wait_1", 0],
      ["m_wait_2", 10_000],
    ] as const) {
      storage.swarm.insert(
        {
          msgId,
          fromSession: "gse_coord",
          toSession: "gse_worker",
          channel: null,
          kind: "chat",
          priority: "normal",
          replyTo: null,
          payload: `msg ${msgId}`,
        },
        now + offset,
      );
      storage.swarm.markHandedOff(msgId, now + offset, "receipt");
      storage.gooseInflight.insert(
        {
          commandId: `swarm:${msgId}`,
          sessionId: "gse_worker",
          backendSessionId: "20261215_5",
          isHonk: true,
          promptText: `msg ${msgId}`,
          state: "queued",
          createdAt: now + offset,
        },
        now + offset,
      );
    }

    const watchdog = new DeliveryWatchdog({
      storage,
      isReceiptPending: () => true,
      isTargetBlockedByUnsteerableTurn: () => blockedByUnsteerable,
      nowFn: () => now,
      log: () => {},
    });

    // Under 3 min: no notice
    now = 1_000 + DEFAULT_UNSTEERABLE_WAIT_NOTICE_MS - 1_000;
    const s0 = await watchdog.processOnce();
    expect(s0.delayedNoticed).toBe(0);

    // Past 3 min, but target is NOT blocked by an unsteerable turn (e.g. own turn or idle) -> no notice
    blockedByUnsteerable = false;
    now = 1_000 + DEFAULT_UNSTEERABLE_WAIT_NOTICE_MS + 30_000;
    const sSteer = await watchdog.processOnce();
    expect(sSteer.delayedNoticed).toBe(0);

    // Target IS blocked by an unsteerable turn -> one batched notice naming both messages and honk steer --swarm-msg
    blockedByUnsteerable = true;
    const s1 = await watchdog.processOnce();
    expect(s1.delayedNoticed).toBe(1);

    const notices = storage.db
      .prepare("SELECT * FROM swarm_messages WHERE kind = ? AND to_session = 'gse_coord'")
      .all(DELIVERY_DELAYED_KIND) as Array<{ from_session: string; reply_to: string; payload: string }>;
    expect(notices).toHaveLength(1);
    expect(notices[0]!.from_session).toBe("pigeon");
    expect(notices[0]!.reply_to).toBe("m_wait_1");
    expect(notices[0]!.payload).toContain("m_wait_1");
    expect(notices[0]!.payload).toContain("m_wait_2");
    expect(notices[0]!.payload).toContain("gse_worker");
    expect(notices[0]!.payload).toContain(
      'honk steer 20261215_5 "<text>" --swarm-msg m_wait_1 --swarm-msg m_wait_2',
    );

    // Subsequent tick does not spam
    now += 60_000;
    const s2 = await watchdog.processOnce();
    expect(s2.delayedNoticed).toBe(0);

    storage.db.close();
  });

  it("skips delayed notice for self-sends and relayed-in messages", async () => {
    const storage = openStorageDb(":memory:");
    let now = 1_000;

    storage.sessions.upsert(
      {
        sessionId: "gse_worker",
        notify: true,
        backendKind: GOOSE_BACKEND_KIND,
        backendEndpoint: "ws://127.0.0.1:3400/acp",
        backendSessionId: "20261215_5",
      },
      now,
    );

    // Self-send
    storage.swarm.insert(
      {
        msgId: "m_self",
        fromSession: "gse_worker",
        toSession: "gse_worker",
        channel: null,
        kind: "wake",
        priority: "normal",
        replyTo: null,
        payload: "wake self",
      },
      now,
    );
    storage.swarm.markHandedOff("m_self", now, "receipt");
    storage.gooseInflight.insert(
      {
        commandId: "swarm:m_self",
        sessionId: "gse_worker",
        backendSessionId: "20261215_5",
        isHonk: true,
        promptText: "wake self",
        state: "queued",
        createdAt: now,
      },
      now,
    );

    // Relayed-in message (sender lives on devbox, cannot receive local from=pigeon notice)
    storage.swarm.insert(
      {
        msgId: "m_relayed",
        fromSession: "gse_remote_coord",
        toSession: "gse_worker",
        channel: null,
        kind: "chat",
        priority: "normal",
        replyTo: null,
        payload: "from devbox",
      },
      now,
    );
    storage.swarm.markHandedOff("m_relayed", now, "receipt");
    storage.relayInbound.record(
      {
        msgId: "m_relayed",
        fromMachine: "devbox",
        fromSession: "gse_remote_coord",
        toSession: "gse_worker",
        fromLabel: null,
      },
      now,
    );
    storage.gooseInflight.insert(
      {
        commandId: "swarm:m_relayed",
        sessionId: "gse_worker",
        backendSessionId: "20261215_5",
        isHonk: true,
        promptText: "from devbox",
        state: "queued",
        createdAt: now,
      },
      now,
    );

    const watchdog = new DeliveryWatchdog({
      storage,
      isReceiptPending: () => true,
      isTargetBlockedByUnsteerableTurn: () => true,
      nowFn: () => now,
      log: () => {},
    });

    now = 1_000 + DEFAULT_UNSTEERABLE_WAIT_NOTICE_MS + 10_000;
    const summary = await watchdog.processOnce();
    expect(summary.delayedNoticed).toBe(0);

    const notices = storage.db
      .prepare("SELECT * FROM swarm_messages WHERE kind = ?")
      .all(DELIVERY_DELAYED_KIND);
    expect(notices).toHaveLength(0);

    storage.db.close();
  });
});
