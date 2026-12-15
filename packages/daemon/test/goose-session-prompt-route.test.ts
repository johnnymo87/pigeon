import { describe, it, expect, vi } from "vitest";
import { openStorageDb } from "../src/storage/database.js";
import { createApp } from "../src/app.js";
import { GOOSE_BACKEND_KIND } from "../src/goose/backend-kind.js";
import {
  GooseRunnerRegistry,
  GooseSessionRunner,
  type RunnerClient,
} from "../src/goose/session-runner.js";
import type { RunOwnership, RunState, RunStateInfo } from "../src/goose/acp-client.js";

interface FakeClientHandle {
  client: RunnerClient;
  prompts: Array<{ sessionId: string; text: string; clientReqId?: string }>;
  steers: Array<{ sessionId: string; runId: string; text: string }>;
  setRunState: (state: RunState, ownership: RunOwnership, runId?: string) => void;
  finishLastPrompt: (stopReason?: string) => void;
  emitText: (text: string) => void;
  failNextConnect: (err: Error) => void;
}

function makeFakeClient(
  onUpdate: (update: Record<string, unknown>) => void,
  onRunStateChange: (info: RunStateInfo) => void,
): FakeClientHandle {
  let state: RunState = "idle";
  let ownership: RunOwnership = "unknown";
  let currentRunId: string | undefined;
  let closed = false;
  let connectErr: Error | null = null;
  let resolvePrompt: ((r: { kind: "completed"; stopReason?: string }) => void) | null = null;

  const prompts: FakeClientHandle["prompts"] = [];
  const steers: FakeClientHandle["steers"] = [];

  const client: RunnerClient = {
    isHonk: true,
    supportsResumeOnly: true,
    supportsImages: true,
    connect: vi.fn(async () => {
      if (connectErr) {
        const e = connectErr;
        connectErr = null;
        throw e;
      }
      closed = false;
    }),
    close: vi.fn(() => {
      closed = true;
    }),
    isClosed: () => closed,
    ping: vi.fn(async () => {}),
    prompt: vi.fn((sessionId: string, text: string, opts?: { clientReqId?: string }) => {
      if (state === "running" && ownership === "foreign") {
        return Promise.resolve({ kind: "busy" as const, runId: currentRunId ?? "run-foreign" });
      }
      prompts.push({ sessionId, text, clientReqId: opts?.clientReqId });
      state = "running";
      ownership = "own";
      currentRunId = "run-launch-1";
      return new Promise<{ kind: "completed"; stopReason?: string }>((resolve) => {
        resolvePrompt = resolve;
      });
    }),
    steer: vi.fn(async (sessionId: string, runId: string, text: string) => {
      steers.push({ sessionId, runId, text });
      return { kind: "steered" as const, messageId: `steer-${steers.length}` };
    }),
    cancel: vi.fn(async () => {}),
    renameSession: vi.fn(async () => {}),
    runState: () => state,
    runOwnership: () => ownership,
    activeRunId: () => currentRunId,
  };

  return {
    client,
    prompts,
    steers,
    setRunState(nextState, nextOwnership, runId) {
      state = nextState;
      ownership = nextOwnership;
      currentRunId = runId;
      onRunStateChange({
        state: nextState,
        ownership: nextOwnership,
        ...(runId ? { runId } : {}),
      });
    },
    finishLastPrompt(stopReason = "end_turn") {
      state = "idle";
      ownership = "unknown";
      currentRunId = undefined;
      resolvePrompt?.({ kind: "completed", stopReason });
      resolvePrompt = null;
    },
    emitText(text: string) {
      onUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    },
    failNextConnect(err: Error) {
      connectErr = err;
    },
  };
}

function setupHarness(opts?: { notify?: boolean; authToken?: string }) {
  const storage = openStorageDb(":memory:");
  let now = 1_765_766_400_000;
  const handles = new Map<string, FakeClientHandle>();

  let appRef: ReturnType<typeof createApp> | null = null;

  const runners = new GooseRunnerRegistry({
    createRunner: (session) => {
      let runner!: GooseSessionRunner;
      const handle = makeFakeClient(
        (u) => runner.onUpdate(u),
        (info) => runner.onRunStateChange(info),
      );
      handles.set(session.sessionId, handle);
      runner = new GooseSessionRunner({
        session,
        client: handle.client,
        inflight: storage.gooseInflight,
        touch: (sid) => storage.sessions.touch(sid, now),
        postStop: async (body) => {
          if (!appRef) return;
          await appRef(
            new Request("http://127.0.0.1/stop", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...(opts?.authToken ? { Authorization: `Bearer ${opts.authToken}` } : {}),
              },
              body: JSON.stringify(body),
            }),
          );
        },
        log: () => {},
      });
      return runner;
    },
  });

  const app = createApp(storage, {
    nowFn: () => now,
    authToken: opts?.authToken,
    machineId: "cloudbox",
    gooseQueueStatus: (sid) => runners.queueStatus(sid),
    goosePrompt: (session, commandId, prompt) =>
      runners.get(session).deliver(commandId, prompt, { origin: "chat" }),
    gooseDismissQueued: (sid, cmdIds) => runners.dismissQueued(sid, cmdIds),
  });
  appRef = app;

  const sessionId = "gse_launch_worker_1";
  storage.sessions.upsert(
    {
      sessionId,
      ppid: 1,
      pid: 1,
      startTime: now,
      cwd: "/tmp/work",
      label: "launch-worker",
      notify: opts?.notify ?? true,
      state: "active",
      backendKind: GOOSE_BACKEND_KIND,
      backendEndpoint: "ws://127.0.0.1:4739/acp",
      backendSessionId: "20261215_99",
    },
    now,
  );

  return {
    storage,
    runners,
    app,
    sessionId,
    getHandle: (sid = sessionId) => handles.get(sid),
    advance: (ms: number) => {
      now += ms;
    },
    getNow: () => now,
  };
}

describe("POST /goose/sessions/:id/prompt (pigeon-j1x8)", () => {
  it("starts a pigeon-owned launch turn, steers mid-turn swarm mail, ignores own turn-event, and posts reply to outbox", async () => {
    const h = setupHarness({ notify: true });

    // 1. Submit first prompt through pigeon
    const res = await h.app(
      new Request(`http://127.0.0.1/goose/sessions/${h.sessionId}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "do the long task", client_id: "launch-abc" }),
      }),
    );

    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      ok: boolean;
      session_id: string;
      command_id: string;
      mode: string;
    };
    expect(body).toMatchObject({
      ok: true,
      session_id: h.sessionId,
      mode: "prompt",
    });
    expect(body.command_id).toMatch(/^launch:[0-9a-f]{24}$/);
    const commandId = body.command_id;

    // Launch prompt is mirrored to outbox so the worker's Slack channel shows the task
    const mirrorRow = h.storage.outbox.getByNotificationId(
      `m:${h.sessionId}:l-${commandId.replace(/[^A-Za-z0-9_-]/g, "-")}`,
    );
    expect(mirrorRow).not.toBeNull();
    expect(mirrorRow!.payload).toContain("do the long task");

    const handle = h.getHandle()!;
    expect(handle.prompts).toHaveLength(1);
    expect(handle.prompts[0]).toEqual({
      sessionId: "20261215_99",
      text: "do the long task",
      clientReqId: commandId,
    });

    // 2. honkd turn.started with client_req_ids=[commandId] is ignored as own_turn
    const turnStartedRes = await h.app(
      new Request("http://127.0.0.1/goose/turn-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          v: 1,
          type: "turn.started",
          session_id: "20261215_99",
          upstream_id: "up-1",
          client_req_ids: [commandId],
          prompt_text: "do the long task",
        }),
      }),
    );
    expect(turnStartedRes.status).toBe(200);
    expect(await turnStartedRes.json()).toEqual({ ok: true, ignored: "own_turn" });

    // 3. Queue visibility shows busy + can_steer = true
    const qRes = await h.app(
      new Request(`http://127.0.0.1/swarm/queue?session=${h.sessionId}`),
    );
    expect(qRes.status).toBe(200);
    expect(await qRes.json()).toMatchObject({
      session_id: h.sessionId,
      runner_active: true,
      busy: true,
      can_steer: true,
      depth: 0,
    });

    // 4. Mid-turn swarm mail steers immediately into the pigeon-owned launch turn
    const runner = h.runners.peek(h.sessionId)!;
    const steerOutcome = await runner.deliver("swarm:msg_mid_1", "urgent update", {
      origin: "swarm",
    });
    expect(steerOutcome).toMatchObject({ ok: true, meta: { mode: "steered", runId: "run-launch-1" } });
    expect(handle.steers).toEqual([
      { sessionId: "20261215_99", runId: "run-launch-1", text: "urgent update" },
    ]);

    // 5. Turn completes -> reply is posted to outbox for Slack channel
    handle.emitText("All done with the task.");
    handle.finishLastPrompt("end_turn");
    await new Promise((r) => setTimeout(r, 20));

    const stopRow = h.storage.outbox.getByNotificationId(
      `s:${h.sessionId}:${commandId.replace(/[^A-Za-z0-9_-]/g, "-")}`,
    );
    expect(stopRow).not.toBeNull();
    expect(stopRow!.payload).toContain("All done with the task.");

    // 6. honkd turn.ended is also ignored as own_turn (no duplicate stop)
    const turnEndedRes = await h.app(
      new Request("http://127.0.0.1/goose/turn-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          v: 1,
          type: "turn.ended",
          session_id: "20261215_99",
          upstream_id: "up-1",
          client_req_ids: [commandId],
          final_text: "All done with the task.",
        }),
      }),
    );
    expect(turnEndedRes.status).toBe(200);
    expect(await turnEndedRes.json()).toEqual({ ok: true, ignored: "own_turn" });

    h.runners.closeAll();
    h.storage.db.close();
  });

  it("is idempotent on retried launch while running AND after fast completion (including notify=false)", async () => {
    const h = setupHarness({ notify: false });

    const req = () =>
      new Request(`http://127.0.0.1/goose/sessions/${h.sessionId}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "first prompt", client_id: "retry-key-1" }),
      });

    const r1 = await h.app(req());
    expect(r1.status).toBe(202);
    expect(await r1.json()).toMatchObject({ ok: true, mode: "prompt" });

    // Retry while running -> already-running, no second prompt sent
    const r2 = await h.app(req());
    expect(r2.status).toBe(202);
    expect(await r2.json()).toMatchObject({ ok: true, mode: "already-running" });
    expect(h.getHandle()!.prompts).toHaveLength(1);

    // Turn finishes (notify=false -> no outbox row created, no error)
    h.getHandle()!.emitText("done");
    h.getHandle()!.finishLastPrompt("end_turn");
    await new Promise((r) => setTimeout(r, 20));
    expect(h.storage.outbox.getByNotificationId(`s:${h.sessionId}:launch-retry-key-1`)).toBeNull();

    // Retry after completion -> already-completed, no second prompt sent
    const r3 = await h.app(req());
    expect(r3.status).toBe(202);
    expect(await r3.json()).toMatchObject({ ok: true, mode: "already-completed" });
    expect(h.getHandle()!.prompts).toHaveLength(1);

    h.runners.closeAll();
    h.storage.db.close();
  });

  it("collapses concurrent retries with the same client_id and scopes client_id per session", async () => {
    const h = setupHarness({ notify: true });
    // Seed a second goose session to verify same client_id doesn't collide across sessions
    h.storage.sessions.upsert(
      {
        sessionId: "gse_launch_worker_2",
        ppid: 1,
        pid: 1,
        startTime: h.getNow(),
        cwd: "/tmp/work2",
        label: "launch-worker-2",
        notify: true,
        state: "active",
        backendKind: GOOSE_BACKEND_KIND,
        backendEndpoint: "ws://127.0.0.1:4739/acp",
        backendSessionId: "20261215_100",
      },
      h.getNow(),
    );

    // Concurrent calls with the same client_id on session 1
    const [r1, r2] = await Promise.all([
      h.app(
        new Request(`http://127.0.0.1/goose/sessions/${h.sessionId}/prompt`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "concurrent prompt", client_id: "shared-cid" }),
        }),
      ),
      h.app(
        new Request(`http://127.0.0.1/goose/sessions/${h.sessionId}/prompt`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "concurrent prompt", client_id: "shared-cid" }),
        }),
      ),
    ]);
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);
    const b1 = (await r1.json()) as { mode: string; command_id: string };
    const b2 = (await r2.json()) as { mode: string; command_id: string };
    expect(b1.command_id).toBe(b2.command_id);
    expect([b1.mode, b2.mode].sort()).toEqual(["already-running", "prompt"]);
    expect(h.getHandle(h.sessionId)!.prompts).toHaveLength(1);

    // Same client_id on session 2 succeeds with a distinct command_id
    const rOther = await h.app(
      new Request("http://127.0.0.1/goose/sessions/gse_launch_worker_2/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "other session prompt", client_id: "shared-cid" }),
      }),
    );
    expect(rOther.status).toBe(202);
    const bOther = (await rOther.json()) as { mode: string; command_id: string };
    expect(bOther.mode).toBe("prompt");
    expect(bOther.command_id).not.toBe(b1.command_id);
    expect(h.getHandle("gse_launch_worker_2")!.prompts).toHaveLength(1);

    h.runners.closeAll();
    h.storage.db.close();
  });

  it("validates auth, Origin, Content-Type, session state, body, and surfaces delivery failures", async () => {
    const h = setupHarness({ authToken: "secret-tok" });
    const url = `http://127.0.0.1/goose/sessions/${h.sessionId}/prompt`;

    // Missing auth -> 401
    const unauth = await h.app(
      new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "hi" }),
      }),
    );
    expect(unauth.status).toBe(401);

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer secret-tok",
    };

    // Origin header -> 403
    const originRes = await h.app(
      new Request(url, {
        method: "POST",
        headers: { ...authHeaders, Origin: "https://evil.example" },
        body: JSON.stringify({ prompt: "hi" }),
      }),
    );
    expect(originRes.status).toBe(403);

    // Wrong content-type -> 415
    const ctRes = await h.app(
      new Request(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain", Authorization: "Bearer secret-tok" },
        body: JSON.stringify({ prompt: "hi" }),
      }),
    );
    expect(ctRes.status).toBe(415);

    // Empty prompt -> 400
    const emptyRes = await h.app(
      new Request(url, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ prompt: "   " }),
      }),
    );
    expect(emptyRes.status).toBe(400);

    // Unknown session -> 404 session_not_found
    const notFoundRes = await h.app(
      new Request("http://127.0.0.1/goose/sessions/gse_missing/prompt", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ prompt: "hi" }),
      }),
    );
    expect(notFoundRes.status).toBe(404);
    expect(await notFoundRes.json()).toMatchObject({ error: "session_not_found" });

    // Non-goose session -> 409 not_goose_session
    h.storage.sessions.upsert(
      { sessionId: "ses_pull_1", notify: true, backendKind: "goose-pull" },
      h.getNow(),
    );
    const nonGooseRes = await h.app(
      new Request("http://127.0.0.1/goose/sessions/ses_pull_1/prompt", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ prompt: "hi" }),
      }),
    );
    expect(nonGooseRes.status).toBe(409);
    expect(await nonGooseRes.json()).toMatchObject({ error: "not_goose_session" });

    // Connect failure -> 502 delivery_failed
    h.runners.get(h.storage.sessions.get(h.sessionId)!);
    h.getHandle()!.failNextConnect(new Error("ECONNREFUSED"));
    const failRes = await h.app(
      new Request(url, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ prompt: "hi", client_id: "c1" }),
      }),
    );
    expect(failRes.status).toBe(502);
    expect(await failRes.json()).toMatchObject({
      error: "delivery_failed",
      detail: expect.stringContaining("ECONNREFUSED"),
    });

    h.runners.closeAll();
    h.storage.db.close();
  });

  it("returns 503 goose_unavailable when goosePrompt is not configured", async () => {
    const storage = openStorageDb(":memory:");
    const app = createApp(storage);
    const res = await app(
      new Request("http://127.0.0.1/goose/sessions/gse_any/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "hi" }),
      }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "goose_unavailable" });
    storage.db.close();
  });
});

describe("POST /goose/sessions/:id/queue/ack (pigeon-j1x8 duplicate prevention)", () => {
  it("dismisses queued swarm items by msg_id using native goose id, marks swarm verified, and prevents duplicate drain", async () => {
    const h = setupHarness({ notify: true });
    const session = h.storage.sessions.get(h.sessionId)!;
    const runner = h.runners.get(session);
    const handle = h.getHandle()!;

    // Simulate a foreign running turn (pigeon does not own it)
    handle.setRunState("running", "foreign", "run-foreign-1");

    // Seed swarm_messages row and enqueue it via runner (simulating arbiter delivery behind foreign turn)
    h.storage.swarm.insert(
      {
        msgId: "msg_q1",
        fromSession: "gse_coord",
        toSession: h.sessionId,
        channel: null,
        kind: "chat",
        priority: "normal",
        replyTo: null,
        payload: "please check X",
      },
      h.getNow(),
    );
    h.storage.swarm.markHandedOff("msg_q1", h.getNow(), "receipt");

    // Put a queued item in runner + inflight (simulate busy requeue / queued behind foreign run)
    h.storage.gooseInflight.insert(
      {
        commandId: "swarm:msg_q1",
        sessionId: h.sessionId,
        backendSessionId: "20261215_99",
        isHonk: true,
        promptText: "please check X",
        state: "queued",
        createdAt: h.getNow() - 200_000,
      },
      h.getNow() - 200_000,
    );
    // Queue a second item directly through runner.deliver while foreign run is active:
    await runner.deliver("swarm:msg_q2", "second msg", { origin: "swarm" });
    await new Promise((r) => setTimeout(r, 20));
    h.storage.swarm.insert(
      {
        msgId: "msg_q2",
        fromSession: "gse_coord",
        toSession: h.sessionId,
        channel: null,
        kind: "chat",
        priority: "normal",
        replyTo: null,
        payload: "second msg",
      },
      h.getNow(),
    );
    h.storage.swarm.markHandedOff("msg_q2", h.getNow(), "receipt");

    // Ack msg_q1 using goose's NATIVE session id (20261215_99)
    const ackRes = await h.app(
      new Request("http://127.0.0.1/goose/sessions/20261215_99/queue/ack", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msg_ids: ["msg_q1", "msg_q2", "msg_nonexistent"] }),
      }),
    );
    expect(ackRes.status).toBe(200);
    const ackBody = (await ackRes.json()) as {
      ok: boolean;
      session_id: string;
      dismissed: string[];
      not_found: string[];
    };
    expect(ackBody.ok).toBe(true);
    expect(ackBody.session_id).toBe(h.sessionId);
    expect(ackBody.dismissed).toContain("swarm:msg_q1");
    expect(ackBody.dismissed).toContain("swarm:msg_q2");
    expect(ackBody.not_found).toEqual(["swarm:msg_nonexistent"]);

    // Inflight rows deleted, swarm rows verified, queue depth is 0
    expect(h.storage.gooseInflight.get("swarm:msg_q1")).toBeUndefined();
    expect(h.storage.gooseInflight.get("swarm:msg_q2")).toBeUndefined();
    expect(h.storage.swarm.getByMsgId("msg_q1")!.verifiedAt).not.toBeNull();
    expect(h.storage.swarm.getByMsgId("msg_q2")!.verifiedAt).not.toBeNull();

    const qRes = await h.app(
      new Request(`http://127.0.0.1/swarm/queue?session=${h.sessionId}`),
    );
    expect(await qRes.json()).toMatchObject({ depth: 0 });

    // When the foreign turn ends, NOTHING is drained as a duplicate
    handle.setRunState("idle", "unknown");
    await runner.maybeDrain();
    expect(handle.prompts).toHaveLength(0);

    // Idempotent repeat call
    const ackRes2 = await h.app(
      new Request(`http://127.0.0.1/goose/sessions/${h.sessionId}/queue/ack`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msg_ids: ["msg_q1"] }),
      }),
    );
    expect(ackRes2.status).toBe(200);
    expect(await ackRes2.json()).toEqual({
      ok: true,
      session_id: h.sessionId,
      dismissed: [],
      not_found: ["swarm:msg_q1"],
    });

    h.runners.closeAll();
    h.storage.db.close();
  });

  it("never dismisses an active (state='sent') turn", async () => {
    const h = setupHarness({ notify: true });
    h.storage.gooseInflight.insert(
      {
        commandId: "swarm:msg_active",
        sessionId: h.sessionId,
        backendSessionId: "20261215_99",
        isHonk: true,
        promptText: "currently running",
        state: "sent",
        createdAt: h.getNow(),
      },
      h.getNow(),
    );

    const res = await h.app(
      new Request(`http://127.0.0.1/goose/sessions/${h.sessionId}/queue/ack`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msg_ids: ["msg_active"] }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      session_id: h.sessionId,
      dismissed: [],
      not_found: ["swarm:msg_active"],
    });
    expect(h.storage.gooseInflight.get("swarm:msg_active")).toBeDefined();

    h.runners.closeAll();
    h.storage.db.close();
  });
});
