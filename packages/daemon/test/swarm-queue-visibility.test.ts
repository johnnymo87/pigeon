import { describe, it, expect } from "vitest";
import { openStorageDb } from "../src/storage/database.js";
import { createApp } from "../src/app.js";
import { GOOSE_BACKEND_KIND } from "../src/goose/backend-kind.js";
import { recoverGooseTurns } from "../src/goose/recover-inflight.js";
import { GooseRunnerRegistry, GooseSessionRunner } from "../src/goose/session-runner.js";
import type { SwarmSettleOutcome } from "../src/swarm/swarm-settle.js";

function seedGooseSession(storage: ReturnType<typeof openStorageDb>, sessionId: string, now: number) {
  storage.sessions.upsert(
    {
      sessionId,
      ppid: 1,
      pid: 1,
      startTime: now,
      cwd: "/tmp/work",
      label: "worker",
      notify: true,
      state: "active",
      backendKind: GOOSE_BACKEND_KIND,
      backendEndpoint: "ws://127.0.0.1:4739",
      backendSessionId: "20261201_1",
    },
    now,
  );
}

describe("swarm queue visibility (pigeon-76dr)", () => {
  it("omits queue on POST /swarm/send when target goose session is idle", async () => {
    const storage = openStorageDb(":memory:");
    const now = 1_764_610_000_000;
    seedGooseSession(storage, "gse_idle", now);

    const app = createApp(storage, {
      nowFn: () => now,
      gooseQueueStatus: () => ({ busy: false, canSteer: false, depth: 0, oldestQueuedAt: null }),
    });

    const res = await app(
      new Request("http://localhost/swarm/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: "gse_coord", to: "gse_idle", payload: "hello" }),
      }),
    );

    expect(res.status).toBe(202);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.accepted).toBe(true);
    expect(body.queue).toBeUndefined();
    storage.db.close();
  });

  it("reports status='steering' when target goose session has a steerable owned turn", async () => {
    const storage = openStorageDb(":memory:");
    const now = 1_764_610_000_000;
    seedGooseSession(storage, "gse_steer", now);

    const app = createApp(storage, {
      nowFn: () => now,
      gooseQueueStatus: () => ({ busy: true, canSteer: true, depth: 0, oldestQueuedAt: null }),
    });

    const res = await app(
      new Request("http://localhost/swarm/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: "gse_coord", to: "gse_steer", payload: "steer me" }),
      }),
    );

    expect(res.status).toBe(202);
    const body = (await res.json()) as { queue?: Record<string, unknown> };
    expect(body.queue).toEqual({ status: "steering", depth: 0, oldest_age_ms: 0 });
    storage.db.close();
  });

  it("reports status='queued' with depth and oldest_age_ms when target has queued rows in goose_inflight_turns", async () => {
    const storage = openStorageDb(":memory:");
    const now = 1_764_610_000_000;
    seedGooseSession(storage, "gse_busy", now - 600_000);

    // 2 messages already queued (oldest 10 min ago) behind a running turn
    storage.gooseInflight.insert(
      {
        commandId: "swarm:m1",
        sessionId: "gse_busy",
        backendSessionId: "20261201_1",
        isHonk: true,
        promptText: "first",
        state: "queued",
        createdAt: now - 600_000,
      },
      now - 600_000,
    );
    storage.gooseInflight.insert(
      {
        commandId: "swarm:m2",
        sessionId: "gse_busy",
        backendSessionId: "20261201_1",
        isHonk: true,
        promptText: "second",
        state: "queued",
        createdAt: now - 120_000,
      },
      now - 120_000,
    );

    const app = createApp(storage, {
      nowFn: () => now,
      gooseQueueStatus: () => ({
        busy: true,
        canSteer: false,
        depth: 2,
        oldestQueuedAt: now - 600_000,
      }),
    });

    const res = await app(
      new Request("http://localhost/swarm/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: "gse_coord", to: "gse_busy", payload: "third" }),
      }),
    );

    expect(res.status).toBe(202);
    const body = (await res.json()) as { queue?: Record<string, unknown> };
    expect(body.queue).toEqual({
      status: "queued",
      depth: 3,
      oldest_age_ms: 600_000,
      oldest_queued_at: now - 600_000,
    });

    // GET /swarm/queue?session=gse_busy
    const qRes = await app(new Request("http://localhost/swarm/queue?session=gse_busy"));
    expect(qRes.status).toBe(200);
    const qBody = (await qRes.json()) as Record<string, unknown>;
    expect(qBody).toEqual({
      session_id: "gse_busy",
      runner_active: true,
      busy: true,
      can_steer: false,
      depth: 2,
      oldest_queued_at: now - 600_000,
      oldest_age_ms: 600_000,
    });

    // GET /swarm/queue (all queued sessions)
    const allRes = await app(new Request("http://localhost/swarm/queue"));
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { sessions: Array<Record<string, unknown>> };
    expect(allBody.sessions).toHaveLength(1);
    expect(allBody.sessions[0]?.session_id).toBe("gse_busy");
    expect(allBody.sessions[0]?.depth).toBe(2);

    storage.db.close();
  });

  it("recovers batched sent rows via their lead row and settles all followers without unknown-request errors", async () => {
    const storage = openStorageDb(":memory:");
    const now = 1_764_610_000_000;
    seedGooseSession(storage, "gse_rec", now - 60_000);

    // Lead + 2 followers from a batched drain before restart
    storage.gooseInflight.insert(
      {
        commandId: "swarm:lead1",
        sessionId: "gse_rec",
        backendSessionId: "20261201_1",
        isHonk: true,
        promptText: "m1\n\nm2\n\nm3",
        state: "sent",
        cleanSuspend: true,
        createdAt: now - 30_000,
        lastAliveAt: now - 5_000,
      },
      now - 30_000,
    );
    storage.gooseInflight.insert(
      {
        commandId: "swarm:fol1",
        sessionId: "gse_rec",
        backendSessionId: "20261201_1",
        isHonk: true,
        promptText: "m2",
        state: "sent",
        batchLeadId: "swarm:lead1",
        cleanSuspend: true,
        createdAt: now - 29_000,
        lastAliveAt: now - 5_000,
      },
      now - 29_000,
    );
    storage.gooseInflight.insert(
      {
        commandId: "swarm:fol2",
        sessionId: "gse_rec",
        backendSessionId: "20261201_1",
        isHonk: true,
        promptText: "m3",
        state: "sent",
        batchLeadId: "swarm:lead1",
        cleanSuspend: true,
        createdAt: now - 28_000,
        lastAliveAt: now - 5_000,
      },
      now - 28_000,
    );

    const settled: Array<{ msgId: string; outcome: SwarmSettleOutcome }> = [];
    const promptCalls: Array<{ clientReqId?: string }> = [];

    const registry = new GooseRunnerRegistry({
      inflight: storage.gooseInflight,
      createRunner: (session) =>
        new GooseSessionRunner({
          session,
          inflight: storage.gooseInflight,
          onSwarmSettled: (msgId, outcome) => settled.push({ msgId, outcome }),
          postStop: async () => {},
          touch: () => {},
          client: {
            isHonk: true,
            supportsResumeOnly: true,
            connect: async () => {},
            isClosed: () => false,
            ping: async () => {},
            prompt: async (_sid, _text, opts) => {
              promptCalls.push({ clientReqId: opts?.clientReqId });
              return { stopReason: "end_turn", text: "all three handled" };
            },
            steer: async () => ({ kind: "no-active-run" }),
            activeRunId: () => undefined,
            cancel: () => {},
            renameSession: async () => {},
            close: () => {},
          },
        }),
    });

    await recoverGooseTurns({
      storage,
      gooseRunners: registry,
      onSwarmSettled: (msgId, outcome) => settled.push({ msgId, outcome }),
      now,
    });
    await new Promise((r) => setTimeout(r, 30));

    // Only the lead row was resumed with honkd (never the followers!)
    expect(promptCalls).toEqual([{ clientReqId: "swarm:lead1" }]);
    // All 3 settled as delivered and retired from goose_inflight_turns
    expect(settled).toEqual([
      { msgId: "lead1", outcome: { kind: "delivered" } },
      { msgId: "fol1", outcome: { kind: "delivered" } },
      { msgId: "fol2", outcome: { kind: "delivered" } },
    ]);
    expect(storage.gooseInflight.listAll()).toEqual([]);

    registry.closeAll();
    storage.db.close();
  });
});
