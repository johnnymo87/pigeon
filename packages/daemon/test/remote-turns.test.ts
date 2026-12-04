import { describe, it, expect } from "vitest";
import { openStorageDb } from "../src/storage/database";
import { createApp } from "../src/app";
import { RemoteTurnRelay, deterministicTurnEventId } from "../src/swarm/remote-turn-relay";
import { RemoteLaunchRequester } from "../src/swarm/remote-launch-requester";
import { relayPollHeader } from "../src/worker/relay-client";
import type { RemoteTurnEventBody, RemoteTurnSendAnswer } from "../src/worker/remote-turns-client";

const GSE_WORKER = "gse_b011edd1-cab6-55f6-b359-367a7a0ad898";
const GSE_COORD = "gse_7b7d3583-cc36-5ae7-83c0-fb0e21ed5fe1";
const NATIVE_ID = "20261204_42";

describe("remote goose worker turn-event relay", () => {
  it("relayPollHeader appends turns=1 when enabled", () => {
    expect(relayPollHeader(["devbox"], true, ["devbox"], false)).toBe("accept=devbox; launch=devbox; failures=1");
    expect(relayPollHeader(["devbox"], true, ["devbox"], true)).toBe("accept=devbox; launch=devbox; failures=1; turns=1");
  });

  it("B side: buffers first-turn race events by native_id and flushes when target registers", async () => {
    const storage = openStorageDb(":memory:");
    const sent: RemoteTurnEventBody[] = [];
    let now = 1_796_400_000_000;

    const relay = new RemoteTurnRelay({
      storage,
      client: {
        send: async (b): Promise<RemoteTurnSendAnswer> => {
          sent.push(b);
          return { kind: "accepted", duplicate: false };
        },
        ack: async () => true,
      },
      selfMachineId: "devbox",
      nowFn: () => now,
      log: () => {},
    });

    // Turn starts BEFORE remote-launch-receiver registers the target.
    relay.onTurnEvent({
      type: "turn.started",
      session_id: NATIVE_ID,
      upstream_id: "hk1_1-1",
      at_ms: now,
      prompt_text: "Audit security finding",
    });
    expect(sent).toHaveLength(0);

    now += 2_000;
    relay.onTargetRegistered({
      sessionId: GSE_WORKER,
      nativeId: NATIVE_ID,
      fromMachine: "cloudbox",
      launchId: "rl_test_1",
      fromSession: GSE_COORD,
      tag: "security",
      directory: "/home/dev/projects/workstation",
    });

    await relay.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to_machine: "cloudbox",
      session_id: GSE_WORKER,
      type: "turn.started",
      upstream_id: "hk1_1-1",
      seq: 1,
      launch_id: "rl_test_1",
      from_session: GSE_COORD,
      tag: "security",
      native_id: NATIVE_ID,
      prompt_text: "Audit security finding",
    });
    expect(sent[0]!.event_id).toBe(deterministicTurnEventId(NATIVE_ID, "hk1_1-1", "turn.started"));

    // Subsequent turn.ended goes straight through even without a local sessions row (post-reap).
    now += 15_000;
    relay.onTurnEvent({
      type: "turn.ended",
      session_id: NATIVE_ID,
      upstream_id: "hk1_1-1",
      at_ms: now,
      final_text: "All checks passed.",
      stop_reason: "end_turn",
      usage: { used: 4200, size: 200000 },
    });
    await relay.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      type: "turn.ended",
      seq: 2,
      final_text: "All checks passed.",
      stop_reason: "end_turn",
    });
  });

  it("B side: POST /goose/turn-event invokes onGooseTurnEvent even for unregistered / notify=false sessions", async () => {
    const storage = openStorageDb(":memory:");
    const captured: unknown[] = [];
    const app = createApp(storage, {
      onGooseTurnEvent: (ev) => captured.push(ev),
    });

    const res = await app(
      new Request("http://localhost/goose/turn-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          v: 1,
          type: "turn.ended",
          session_id: NATIVE_ID,
          upstream_id: "hk2_1-1",
          at_ms: 1_796_400_005_000,
          final_text: "Finished",
          stop_reason: "end_turn",
        }),
      }),
    );
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      type: "turn.ended",
      session_id: NATIVE_ID,
      upstream_id: "hk2_1-1",
      final_text: "Finished",
    });
  });

  it("B side: reconcileInFlight emits synthetic turn.ended only when honkd confirms running === false", async () => {
    const storage = openStorageDb(":memory:");
    const sent: RemoteTurnEventBody[] = [];
    let now = 1_796_400_000_000;
    let honkResult: Map<string, boolean> | null = new Map([[NATIVE_ID, true]]);

    const relay = new RemoteTurnRelay({
      storage,
      client: {
        send: async (b) => {
          sent.push(b);
          return { kind: "accepted", duplicate: false };
        },
        ack: async () => true,
      },
      selfMachineId: "devbox",
      checkHonkRunning: async () => honkResult,
      nowFn: () => now,
      log: () => {},
    });

    relay.onTargetRegistered({
      sessionId: GSE_WORKER,
      nativeId: NATIVE_ID,
      fromMachine: "cloudbox",
      launchId: "rl_rec_1",
      fromSession: GSE_COORD,
      tag: "security",
      directory: "/home/dev/projects/workstation",
    });
    relay.onTurnEvent({
      type: "turn.started",
      session_id: NATIVE_ID,
      upstream_id: "hk3_1-1",
      at_ms: now,
      prompt_text: "Long task",
    });
    await relay.tick();
    expect(sent).toHaveLength(1);

    // Advance past 60s; honkd still says running -> no reconcile.
    now += 120_000;
    expect(await relay.reconcileInFlight()).toBe(0);

    // honkd unreachable (null) -> no reconcile.
    honkResult = null;
    expect(await relay.reconcileInFlight()).toBe(0);

    // honkd confirms not running -> emits reconciled turn.ended with _rec suffix.
    honkResult = new Map([[NATIVE_ID, false]]);
    expect(await relay.reconcileInFlight()).toBe(1);
    await relay.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      type: "turn.ended",
      upstream_id: "hk3_1-1",
      honk_reason: "reconciled",
    });
    expect(sent[1]!.event_id.endsWith("_rec")).toBe(true);

    // Real turn.ended arriving later uses a distinct event_id and is NOT dropped by INSERT OR IGNORE.
    relay.onTurnEvent({
      type: "turn.ended",
      session_id: NATIVE_ID,
      upstream_id: "hk3_1-1",
      at_ms: now + 1_000,
      final_text: "Real reply arrived late",
      stop_reason: "end_turn",
    });
    await relay.tick();
    expect(sent).toHaveLength(3);
    expect(sent[2]!.final_text).toBe("Real reply arrived late");
    expect(sent[2]!.event_id).not.toBe(sent[1]!.event_id);
  });

  it("A side: real turn.ended supersedes reconciled tombstone and refuses wrong from_machine", () => {
    const storage = openStorageDb(":memory:");
    const now = 1_796_420_000_000;
    const relay = new RemoteTurnRelay({
      storage,
      client: {
        send: async () => ({ kind: "accepted", duplicate: false }),
        ack: async () => true,
      },
      selfMachineId: "cloudbox",
      nowFn: () => now,
      log: () => {},
    });

    // Reconciled event arrives first from devbox
    const acks1 = relay.processIncoming([
      {
        item: "turn_event",
        from_machine: "devbox",
        event_id: "te_hk1_rec",
        session_id: GSE_WORKER,
        type: "turn.ended",
        upstream_id: "hk1_1-1",
        seq: 2,
        at_ms: now,
        tag: "security",
        honk_reason: "reconciled",
      },
    ]);
    expect(acks1[0]!.outcome).toBe("delivered");
    expect(storage.remoteTurns.turns.listBySession(GSE_WORKER)).toHaveLength(1);

    // Spoofed event from macbook for same session is refused
    const acksBad = relay.processIncoming([
      {
        item: "turn_event",
        from_machine: "macbook",
        event_id: "te_spoof",
        session_id: GSE_WORKER,
        type: "turn.ended",
        upstream_id: "hk1_1-1",
        seq: 3,
        at_ms: now + 1000,
        final_text: "spoofed",
      },
    ]);
    expect(acksBad[0]!.outcome).toBe("refused");

    // Real turn.ended from devbox supersedes the reconciled row
    const acks2 = relay.processIncoming([
      {
        item: "turn_event",
        from_machine: "devbox",
        event_id: "te_hk1_real",
        session_id: GSE_WORKER,
        type: "turn.ended",
        upstream_id: "hk1_1-1",
        seq: 3,
        at_ms: now + 2000,
        final_text: "Real answer",
        stop_reason: "end_turn",
      },
    ]);
    expect(acks2[0]!.outcome).toBe("delivered");
    const turns = storage.remoteTurns.turns.listBySession(GSE_WORKER);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.eventId).toBe("te_hk1_real");
    expect(turns[0]!.finalText).toBe("Real answer");
  });

  it("A side: processIncoming orders by seq, stamps monotonic effective_ms, and exposes GET /swarm/remote-workers", async () => {
    const storage = openStorageDb(":memory:");
    let now = 1_796_410_000_000;

    // Simulate RemoteLaunchRequester receiving launched result first.
    storage.remoteLaunch.outbound.insert({
      launchId: "rl_e2e_1",
      fromSession: GSE_COORD,
      toMachine: "devbox",
      directory: "workstation",
      requestJson: JSON.stringify({
        launch_id: "rl_e2e_1",
        from: GSE_COORD,
        machine: "devbox",
        directory: "workstation",
        prompt: "Check nixos",
        tag: "security",
      }),
      createdAt: now - 10_000,
    });
    storage.remoteLaunch.outbound.markAccepted("rl_e2e_1");

    const requester = new RemoteLaunchRequester({
      storage,
      client: {
        request: async () => ({ kind: "accepted", toMachine: "devbox", duplicate: false }),
        ack: async () => true,
      },
      sendEnabled: true,
      selfMachineId: "cloudbox",
      nowFn: () => now,
      log: () => {},
    });

    requester.processResults([
      {
        item: "launch_result",
        result_id: "r:rl_e2e_1",
        from_machine: "cloudbox",
        launch_id: "rl_e2e_1",
        machine: "devbox",
        outcome: "launched",
        session_id: GSE_WORKER,
      },
    ]);

    const relay = new RemoteTurnRelay({
      storage,
      client: {
        send: async () => ({ kind: "accepted", duplicate: false }),
        ack: async () => true,
      },
      selfMachineId: "cloudbox",
      nowFn: () => now,
      log: () => {},
    });

    // Deliver two events from a "sleeping laptop" (stale at_ms from 3h ago) out of order.
    now += 5_000;
    const staleAt = now - 3 * 3600_000;
    const acks = relay.processIncoming([
      {
        item: "turn_event",
        from_machine: "devbox",
        event_id: "te_2",
        session_id: GSE_WORKER,
        type: "turn.ended",
        upstream_id: "hk9_1-1",
        seq: 2,
        at_ms: staleAt + 5000,
        launch_id: "rl_e2e_1",
        from_session: GSE_COORD,
        tag: "security",
        title: "NixOS check",
        cwd: "/home/dev/projects/workstation",
        native_id: NATIVE_ID,
        final_text: "Ready to deploy.",
        stop_reason: "end_turn",
        usage: { used: 8100, size: 200000 },
      },
      {
        item: "turn_event",
        from_machine: "devbox",
        event_id: "te_1",
        session_id: GSE_WORKER,
        type: "turn.started",
        upstream_id: "hk9_1-1",
        seq: 1,
        at_ms: staleAt,
        launch_id: "rl_e2e_1",
        from_session: GSE_COORD,
        tag: "security",
        cwd: "/home/dev/projects/workstation",
        native_id: NATIVE_ID,
        prompt_text: "Check nixos",
      },
    ]);
    expect(acks).toHaveLength(2);
    expect(acks.every((a) => a.outcome === "delivered")).toBe(true);

    // Also register one inbound target on this machine to verify inbound_session_ids.
    storage.remoteTurns.targets.register({
      sessionId: "gse_99999999-1111-5222-8333-444444444444",
      nativeId: "20261204_99",
      fromMachine: "devbox",
      launchId: "rl_in_1",
      fromSession: "gse_88888888-1111-5222-8333-444444444444",
      tag: "eternal-machinery",
      directory: "/tmp",
      now,
    });

    const app = createApp(storage);
    const res = await app(new Request("http://localhost/swarm/remote-workers?tag=security"));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      ok: boolean;
      workers: Array<{
        session_id: string;
        machine: string;
        tag: string;
        title: string;
        cwd: string;
        from_session: string;
        turns: Array<{ event_id: string; type: string; effective_ms: number; final_text: string | null }>;
      }>;
      inbound_session_ids: string[];
    };
    expect(data.ok).toBe(true);
    expect(data.inbound_session_ids).toContain("gse_99999999-1111-5222-8333-444444444444");
    expect(data.workers).toHaveLength(1);
    const w = data.workers[0]!;
    expect(w).toMatchObject({
      session_id: GSE_WORKER,
      machine: "devbox",
      tag: "security",
      title: "NixOS check",
      cwd: "/home/dev/projects/workstation",
      from_session: GSE_COORD,
    });
    expect(w.turns).toHaveLength(2);
    // Ordered by seq: turn.started first, turn.ended second, with monotonic effective_ms >= now (not staleAt).
    expect(w.turns[0]!.event_id).toBe("te_1");
    expect(w.turns[1]!.event_id).toBe("te_2");
    expect(w.turns[0]!.effective_ms).toBeGreaterThanOrEqual(now);
    expect(w.turns[1]!.effective_ms).toBeGreaterThan(w.turns[0]!.effective_ms);
    expect(w.turns[1]!.final_text).toBe("Ready to deploy.");
  });
});
