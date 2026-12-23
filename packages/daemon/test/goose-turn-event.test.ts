import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { openStorageDb, type StorageDb } from "../src/storage/database";
import { GOOSE_BACKEND_KIND } from "../src/goose/backend-kind";
import { AFTER_HOLD_MAX_MS } from "../src/storage/outbox-repo";

describe("POST /goose/turn-event", () => {
  let storage: StorageDb | null = null;

  afterEach(() => {
    if (storage) {
      storage.db.close();
      storage = null;
    }
  });

  function newApp(now = 1_000, opts: Record<string, unknown> = {}) {
    storage = openStorageDb(":memory:");
    return createApp(storage, {
      nowFn: () => now,
      machineId: "devbox",
      ...opts,
    });
  }

  async function registerGoose(
    app: ReturnType<typeof createApp>,
    backendSessionId = "goose-sess-1",
    headers: Record<string, string> = {},
  ): Promise<string> {
    const res = await app(
      new Request("http://localhost/goose/sessions", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({
          session_id: backendSessionId,
          endpoint: "ws://127.0.0.1:1/acp",
        }),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { session_id: string };
    return json.session_id;
  }

  function postTurnEvent(
    app: ReturnType<typeof createApp>,
    body: unknown,
    headers: Record<string, string> = {},
  ) {
    return app(
      new Request("http://localhost/goose/turn-event", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );
  }

  it("unregistered goose id -> 200 ignored, no outbox rows", async () => {
    const app = newApp();
    const res = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "unregistered-goose-id",
      upstream_id: "hk3_7-12",
      prompt_text: "hello",
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({ ok: true, ignored: "unregistered" });
    expect(storage!.outbox.getReady()).toHaveLength(0);

    // Non-goose session kind in storage should also be ignored
    storage!.sessions.upsert({ sessionId: "ses_opencode", backendKind: null }, 1_000);
    const res2 = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "ses_opencode",
      upstream_id: "hk3_7-12",
      prompt_text: "hello",
    });
    expect(res2.status).toBe(200);
    const json2 = await res2.json();
    expect(json2).toEqual({ ok: true, ignored: "unregistered" });
    expect(storage!.outbox.getReady()).toHaveLength(0);
  });

  it("turn.started -> one mirror row m:<gse>:h-<id> whose text contains the prompt; lastHumanMsgId set", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");

    const res = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-12",
      prompt_text: "Please fix the failing tests.",
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({ mirrored: true });

    const expectedNotificationId = `m:${gseId}:h-hk3_7-12`;
    const mirrorRow = storage!.outbox.getByNotificationId(expectedNotificationId);
    expect(mirrorRow).not.toBeNull();
    expect(mirrorRow!.kind).toBe("mirror");
    expect(mirrorRow!.sessionId).toBe(gseId);
    expect(mirrorRow!.anchorMsgId).toBe("h-hk3_7-12");

    const payload = JSON.parse(mirrorRow!.payload);
    expect(payload.messages[0].text).toContain("Please fix the failing tests.");

    const sessionRow = storage!.sessions.get(gseId);
    expect(sessionRow?.lastHumanMsgId).toBeNull();
  });

  it("turn.started does not change lastHumanMsgId", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");
    storage!.sessions.setLastHumanMsgId(gseId, "a_prior", 1_000);

    const res = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-anchor",
      prompt_text: "do not move anchor",
    });
    expect(res.status).toBe(200);

    const sessionRow = storage!.sessions.get(gseId);
    expect(sessionRow?.lastHumanMsgId).toBe("a_prior");
  });

  it("caps mirrored hook prompt_text at 4096 UTF-16 units with truncation notice", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");

    const longPrompt = "x".repeat(5000);
    const res = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-long",
      prompt_text: longPrompt,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mirrored: true });

    const mirrorRow = storage!.outbox.getByNotificationId(`m:${gseId}:h-hk3_7-long`);
    expect(mirrorRow).not.toBeNull();
    const payload = JSON.parse(mirrorRow!.payload);
    const allText = payload.messages.map((m: { text: string }) => m.text).join("");
    expect(allText).toContain("\n\n[... prompt truncated]");
    const xCount = (allText.match(/x/g) || []).length;
    expect(xCount).toBe(4096);
  });

  it("turn.ended -> one stop row s:<gse>:h-<id>, payload text contains final; repeat with same body -> idempotent", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");

    const eventBody = {
      v: 1,
      type: "turn.ended",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-12",
      stop_reason: "end_turn",
      final_text: "Tests are now passing.",
    };

    const res = await postTurnEvent(app, eventBody);
    expect(res.status).toBe(202);
    const json = await res.json();
    const expectedNotificationId = `s:${gseId}:h-hk3_7-12`;
    expect(json).toEqual({
      ok: true,
      deliveryState: "queued",
      notificationId: expectedNotificationId,
    });

    const stopRow = storage!.outbox.getByNotificationId(expectedNotificationId);
    expect(stopRow).not.toBeNull();
    expect(stopRow!.kind).toBe("stop");
    expect(stopRow!.sessionId).toBe(gseId);

    const payload = JSON.parse(stopRow!.payload);
    expect(payload.messages[0].text).toContain("Tests are now passing.");

    // Repeat with the same body: idempotent, still only one outbox row
    const resRepeat = await postTurnEvent(app, eventBody);
    expect(resRepeat.status).toBe(202);
    const count = (
      storage!.db
        .prepare("SELECT COUNT(*) as c FROM outbox WHERE notification_id = ?")
        .get(expectedNotificationId) as { c: number }
    ).c;
    expect(count).toBe(1);
  });

  it("turn.ended -> payload offers the turn as rich markdown even without a table (pigeon-6mkr)", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");
    const res = await postTurnEvent(app, {
      v: 1,
      type: "turn.ended",
      session_id: "goose-sess-1",
      upstream_id: "hk-rich",
      stop_reason: "end_turn",
      final_text: "**1. Done.** It will:\n- build it\n- cost $5",
    });
    expect(res.status).toBe(202);
    const payload = JSON.parse(storage!.outbox.getByNotificationId(`s:${gseId}:h-hk-rich`)!.payload);
    expect(payload.rich.markdown).toContain("**1. Done.** It will:  \n- build it  \n- cost $5");
    // The plain chunks are still built for the fallback.
    expect(payload.messages[0].text).toContain("**1. Done.** It will:");
  });

  it("turn.ended with usage -> stop outbox payload message ends with usage footer", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");

    const eventBody = {
      v: 1,
      type: "turn.ended",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-14",
      stop_reason: "end_turn",
      final_text: "Task completed successfully.",
      usage: {
        used: 45231,
        size: 200000,
        cost: { amount: 1.84, currency: "USD" },
      },
    };

    const res = await postTurnEvent(app, eventBody);
    expect(res.status).toBe(202);
    const expectedNotificationId = `s:${gseId}:h-hk3_7-14`;

    const stopRow = storage!.outbox.getByNotificationId(expectedNotificationId);
    expect(stopRow).not.toBeNull();
    const payload = JSON.parse(stopRow!.payload);
    expect(payload.messages[0].text).toContain(
      "Task completed successfully.\n\n📊 45.2K tokens · 23% · $1.84",
    );
  });

  it("cancelled -> Stop with '(cancelled)'; upstream_restart -> Error", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");

    // Cancelled turn
    const resCancel = await postTurnEvent(app, {
      v: 1,
      type: "turn.ended",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-13",
      honk_reason: "cancelled",
      final_text: "I was working on it",
    });
    expect(resCancel.status).toBe(202);
    const cancelRow = storage!.outbox.getByNotificationId(`s:${gseId}:h-hk3_7-13`);
    expect(cancelRow).not.toBeNull();
    const cancelPayload = JSON.parse(cancelRow!.payload);
    expect(cancelPayload.messages[0].text).toContain("(cancelled)");

    // Upstream restart
    const resRestart = await postTurnEvent(app, {
      v: 1,
      type: "turn.ended",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-14",
      honk_reason: "upstream_restart",
      final_text: null,
    });
    expect(resRestart.status).toBe(202);
    const restartRow = storage!.outbox.getByNotificationId(`s:${gseId}:h-hk3_7-14`);
    expect(restartRow).not.toBeNull();
    const restartPayload = JSON.parse(restartRow!.payload);
    expect(restartPayload.messages[0].text).toContain("goose restarted and the turn was cancelled.");

    // Cancelled turn with cancel_reason and no text
    const resCancelReason = await postTurnEvent(app, {
      v: 1,
      type: "turn.ended",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-15",
      stop_reason: "cancelled",
      cancel_reason: "stall-watch timeout",
      final_text: null,
    });
    expect(resCancelReason.status).toBe(202);
    const reasonRow = storage!.outbox.getByNotificationId(`s:${gseId}:h-hk3_7-15`);
    expect(reasonRow).not.toBeNull();
    const reasonPayload = JSON.parse(reasonRow!.payload);
    expect(reasonPayload.messages[0].text).toContain("Turn cancelled (stall-watch timeout).");
  });

  it("own-turn skip via an in-flight row for the crid; and via an existing outbox row s:<gse>:<crid>; foreign crid not skipped", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");

    // 1. In-flight store skip
    storage!.gooseInflight.insert({
      commandId: "crid-pigeon-1",
      sessionId: gseId,
      backendSessionId: "goose-sess-1",
      isHonk: true,
      promptText: "cmd 1",
    });

    const resInflight = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-15",
      client_req_ids: ["crid-pigeon-1"],
      prompt_text: "cmd 1",
    });
    expect(resInflight.status).toBe(200);
    const jsonInflight = await resInflight.json();
    expect(jsonInflight).toEqual({ ok: true, ignored: "own_turn" });
    expect(storage!.outbox.getByNotificationId(`m:${gseId}:h-hk3_7-15`)).toBeNull();

    // 2. Outbox row skip: existing outbox row for crid
    storage!.outbox.upsert(
      {
        notificationId: `s:${gseId}:crid-pigeon-2`,
        sessionId: gseId,
        requestId: "req-crid-2",
        kind: "stop",
        payload: JSON.stringify({ messages: [{ text: "Done" }] }),
        token: "",
      },
      1_000,
    );

    const resOutbox = await postTurnEvent(app, {
      v: 1,
      type: "turn.ended",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-16",
      client_req_ids: ["crid-pigeon-2"],
      stop_reason: "end_turn",
      final_text: "Done",
    });
    expect(resOutbox.status).toBe(200);
    const jsonOutbox = await resOutbox.json();
    expect(jsonOutbox).toEqual({ ok: true, ignored: "own_turn" });
    expect(storage!.outbox.getByNotificationId(`s:${gseId}:h-hk3_7-16`)).toBeNull();

    // 3. Foreign crid: neither in-flight nor outbox row exists -> NOT skipped
    const resForeign = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-17",
      client_req_ids: ["foreign-client-crid"],
      prompt_text: "hello foreign turn",
    });
    expect(resForeign.status).toBe(200);
    const jsonForeign = await resForeign.json();
    expect(jsonForeign).toEqual({ mirrored: true });
    expect(storage!.outbox.getByNotificationId(`m:${gseId}:h-hk3_7-17`)).not.toBeNull();

    // 4. Stalled turn: in-flight row absent, outbox has only :stalled -> NOT skipped, real reply posted
    storage!.outbox.upsert(
      {
        notificationId: `s:${gseId}:crid-pigeon-stalled:stalled`,
        sessionId: gseId,
        requestId: "req-crid-stalled",
        kind: "stop",
        payload: JSON.stringify({ messages: [{ text: "Turn stalled" }] }),
        token: "",
      },
      1_000,
    );

    const resStalled = await postTurnEvent(app, {
      v: 1,
      type: "turn.ended",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-stalled-reply",
      client_req_ids: ["crid-pigeon-stalled"],
      stop_reason: "end_turn",
      final_text: "Delayed reply that finished after stall",
    });
    expect(resStalled.status).toBe(202);
    expect(await resStalled.json()).toEqual({
      ok: true,
      deliveryState: "queued",
      notificationId: `s:${gseId}:h-hk3_7-stalled-reply`,
    });
    expect(storage!.outbox.getByNotificationId(`s:${gseId}:h-hk3_7-stalled-reply`)).not.toBeNull();
  });

  it("validates request payload (400)", async () => {
    const app = newApp();

    // Malformed JSON (syntax error)
    const resMalformed = await app(
      new Request("http://localhost/goose/turn-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{ not valid json",
      }),
    );
    expect(resMalformed.status).toBe(400);
    expect(await resMalformed.json()).toEqual({ error: "invalid JSON body" });

    // Null body
    const resNull = await postTurnEvent(app, null);
    expect(resNull.status).toBe(400);
    expect(await resNull.json()).toEqual({ error: "body must be an object" });

    // Array body
    const resArray = await postTurnEvent(app, [1, 2]);
    expect(resArray.status).toBe(400);
    expect(await resArray.json()).toEqual({ error: "body must be an object" });

    // Missing/invalid v
    const resBadV = await postTurnEvent(app, {
      v: 2,
      type: "turn.started",
      session_id: "goose-1",
      upstream_id: "hk3_1",
    });
    expect(resBadV.status).toBe(400);

    // Invalid type
    const resBadType = await postTurnEvent(app, {
      v: 1,
      type: "turn.unknown",
      session_id: "goose-1",
      upstream_id: "hk3_1",
    });
    expect(resBadType.status).toBe(400);

    // Missing session_id
    const resMissingSession = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      upstream_id: "hk3_1",
    });
    expect(resMissingSession.status).toBe(400);

    // Empty session_id
    const resEmptySession = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "",
      upstream_id: "hk3_1",
    });
    expect(resEmptySession.status).toBe(400);

    // Missing upstream_id
    const resMissingUpstream = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-1",
    });
    expect(resMissingUpstream.status).toBe(400);

    // Empty upstream_id
    const resEmptyUpstream = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-1",
      upstream_id: "",
    });
    expect(resEmptyUpstream.status).toBe(400);
  });

  it("non-array client_req_ids and non-string elements are tolerated", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");

    // Non-array client_req_ids (e.g. string, number, null) is tolerated
    const resNonArray = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-nonarray",
      client_req_ids: "not-an-array",
      prompt_text: "hello non-array",
    });
    expect(resNonArray.status).toBe(200);
    expect(await resNonArray.json()).toEqual({ mirrored: true });

    // Non-string elements in client_req_ids are tolerated
    const resNonString = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-nonstring",
      client_req_ids: [123, null, {}, "crid-foreign"],
      prompt_text: "hello non-string",
    });
    expect(resNonString.status).toBe(200);
    expect(await resNonString.json()).toEqual({ mirrored: true });
  });

  it("whitespace-only prompt_text -> not mirrored", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");

    const res = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-ws",
      prompt_text: "   \n\t  ",
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({ mirrored: false });
    expect(storage!.outbox.getByNotificationId(`m:${gseId}:h-hk3_7-ws`)).toBeNull();
  });

  it("an envelope prompt > 4096 chars with its close tag at the end is not mirrored", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");

    const longEnvelopePrompt = `<swarm_message v="1" from="ses_a" to="ses_b" msg_id="m1" priority="normal">\n${"x".repeat(5000)}\n</swarm_message>`;
    const res = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-swarm-long",
      prompt_text: longEnvelopePrompt,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mirrored: false });
    expect(storage!.outbox.getByNotificationId(`m:${gseId}:h-hk3_7-swarm-long`)).toBeNull();
  });

  it("duplicate turn.started -> one mirror row", async () => {
    const app = newApp();
    const gseId = await registerGoose(app, "goose-sess-1");

    const body = {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-dup",
      prompt_text: "duplicate prompt",
    };

    const res1 = await postTurnEvent(app, body);
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ mirrored: true });

    const res2 = await postTurnEvent(app, body);
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ mirrored: true });

    const count = (
      storage!.db
        .prepare("SELECT COUNT(*) as c FROM outbox WHERE notification_id = ?")
        .get(`m:${gseId}:h-hk3_7-dup`) as { c: number }
    ).c;
    expect(count).toBe(1);
  });

  it("auth: with authToken set, no bearer -> 401; with bearer -> ok", async () => {
    const app = newApp(1_000, { authToken: "secret-token" });
    const gseId = await registerGoose(app, "goose-sess-1", {
      authorization: "Bearer secret-token",
    });

    // No bearer
    const resNoAuth = await postTurnEvent(app, {
      v: 1,
      type: "turn.started",
      session_id: "goose-sess-1",
      upstream_id: "hk3_7-12",
      prompt_text: "hello",
    });
    expect(resNoAuth.status).toBe(401);

    // With bearer
    const resAuth = await postTurnEvent(
      app,
      {
        v: 1,
        type: "turn.started",
        session_id: "goose-sess-1",
        upstream_id: "hk3_7-12",
        prompt_text: "hello",
      },
      { authorization: "Bearer secret-token" },
    );
    expect(resAuth.status).toBe(200);
  });

  describe("reply-before-prompt ordering", () => {
    it("with mirror queued, getReady returns mirror before the hook stop", async () => {
      const app = newApp(1_000);
      const gseId = await registerGoose(app, "goose-sess-1");

      await postTurnEvent(app, {
        v: 1,
        type: "turn.started",
        session_id: "goose-sess-1",
        upstream_id: "hk3_7-order1",
        prompt_text: "prompt 1",
      });

      await postTurnEvent(app, {
        v: 1,
        type: "turn.ended",
        session_id: "goose-sess-1",
        upstream_id: "hk3_7-order1",
        stop_reason: "end_turn",
        final_text: "reply 1",
      });

      // Initially, mirror is queued and stop is queued.
      // getReady must return mirror FIRST (stop is blocked until mirror is sent).
      const readyFirst = storage!.outbox.getReady(1_000);
      expect(readyFirst).toHaveLength(1);
      expect(readyFirst[0]!.notificationId).toBe(`m:${gseId}:h-hk3_7-order1`);

      // Once mirror is marked sent, stop becomes ready
      storage!.outbox.markSent(`m:${gseId}:h-hk3_7-order1`, 1_000);
      const readySecond = storage!.outbox.getReady(1_000);
      expect(readySecond).toHaveLength(1);
      expect(readySecond[0]!.notificationId).toBe(`s:${gseId}:h-hk3_7-order1`);
    });

    // pigeon-mwtg: a runner swarm turn's answer must not overtake the notice of the
    // swarm message it answers (the notice can be deferred by the swarm sub-budget).
    function queueNotice(msgId: string, sessionId: string) {
      storage!.outbox.upsert(
        {
          notificationId: `w:${msgId}`,
          sessionId,
          requestId: `swarm-${msgId}`,
          kind: "swarm",
          payload: JSON.stringify({ messages: [{ text: "notice" }] }),
          token: "",
        },
        1_000,
      );
    }

    function postSwarmAnswer(
      app: ReturnType<typeof createApp>,
      sessionId: string,
      msgId: string,
      suffix = "",
    ) {
      return app(
        new Request("http://localhost/stop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            session_id: sessionId,
            notification_id: `s:${sessionId}:swarm-${msgId}${suffix}`,
            message: "the answer",
            event: "Stop",
          }),
        }),
      );
    }

    it("a runner's swarm-turn answer waits behind that message's notice", async () => {
      const app = newApp(1_000);
      const gseId = await registerGoose(app, "goose-sess-1");
      queueNotice("msg_a", gseId);

      expect((await postSwarmAnswer(app, gseId, "msg_a")).status).toBe(202);

      const readyFirst = storage!.outbox.getReady(1_000);
      expect(readyFirst.map((r) => r.notificationId)).toEqual(["w:msg_a"]);

      storage!.outbox.markSent("w:msg_a", 1_000);
      const readySecond = storage!.outbox.getReady(1_000);
      expect(readySecond.map((r) => r.notificationId)).toEqual([`s:${gseId}:swarm-msg_a`]);
    });

    it("a stalled-turn notice waits behind the same notice, and no hold outlasts AFTER_HOLD_MAX_MS", async () => {
      const app = newApp(1_000);
      const gseId = await registerGoose(app, "goose-sess-1");
      queueNotice("msg_s", gseId);

      expect((await postSwarmAnswer(app, gseId, "msg_s", ":stalled")).status).toBe(202);
      const stalledId = `s:${gseId}:swarm-msg_s:stalled`;
      expect(storage!.outbox.getByNotificationId(stalledId)!.afterNotificationId).toBe("w:msg_s");
      expect(storage!.outbox.getReady(1_000).map((r) => r.notificationId)).toEqual(["w:msg_s"]);

      // The notice is still queued (say, deferred) long after: the answer goes anyway.
      const later = 1_000 + AFTER_HOLD_MAX_MS;
      expect(storage!.outbox.getReady(later).map((r) => r.notificationId)).toContain(stalledId);
    });

    it("a notice belonging to another session holds nothing", async () => {
      const app = newApp(1_000);
      const gseId = await registerGoose(app, "goose-sess-1");
      queueNotice("msg_b", "some-other-session");

      expect((await postSwarmAnswer(app, gseId, "msg_b")).status).toBe(202);
      const row = storage!.outbox.getByNotificationId(`s:${gseId}:swarm-msg_b`);
      expect(row!.afterNotificationId).toBeNull();
    });

    it("burst of 3 turns ends started/ended interleaved in order A-prompt, A-reply, B-prompt...", async () => {
      const app = newApp(1_000);
      const gseId = await registerGoose(app, "goose-sess-1");

      const turns = ["turn-A", "turn-B", "turn-C"];
      let clock = 1_000;
      for (const t of turns) {
        await postTurnEvent(app, {
          v: 1,
          type: "turn.started",
          session_id: "goose-sess-1",
          upstream_id: t,
          prompt_text: `prompt ${t}`,
        });
        await postTurnEvent(app, {
          v: 1,
          type: "turn.ended",
          session_id: "goose-sess-1",
          upstream_id: t,
          stop_reason: "end_turn",
          final_text: `reply ${t}`,
        });
      }

      // Simulate the sender draining one ready row at a time and marking it sent
      const delivered: string[] = [];
      for (let i = 0; i < 6; i++) {
        const ready = storage!.outbox.getReady(clock);
        expect(ready.length).toBeGreaterThan(0);
        const next = ready[0]!;
        delivered.push(next.notificationId);
        storage!.outbox.markSent(next.notificationId, clock);
        clock += 10;
      }

      expect(delivered).toEqual([
        `m:${gseId}:h-turn-A`,
        `s:${gseId}:h-turn-A`,
        `m:${gseId}:h-turn-B`,
        `s:${gseId}:h-turn-B`,
        `m:${gseId}:h-turn-C`,
        `s:${gseId}:h-turn-C`,
      ]);
    });

    it("non-hook stops unaffected", async () => {
      const app = newApp(1_000);
      await app(
        new Request("http://localhost/session-start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ session_id: "sess-regular", notify: true }),
        }),
      );

      // Enqueue a non-hook stop
      const stopRes = await app(
        new Request("http://localhost/stop", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            session_id: "sess-regular",
            event: "Stop",
            message: "Regular stop",
            notification_id: "s:sess-regular:msg1",
          }),
        }),
      );
      expect(stopRes.status).toBe(202);

      const ready = storage!.outbox.getReady(1_000);
      expect(ready).toHaveLength(1);
      expect(ready[0]!.notificationId).toBe("s:sess-regular:msg1");
      expect(ready[0]!.afterNotificationId).toBeNull();
    });

    it("mirror row marked failed -> hook stop is ready", async () => {
      const app = newApp(1_000);
      const gseId = await registerGoose(app, "goose-sess-1");

      await postTurnEvent(app, {
        v: 1,
        type: "turn.started",
        session_id: "goose-sess-1",
        upstream_id: "hk3_7-failed",
        prompt_text: "prompt failed",
      });

      await postTurnEvent(app, {
        v: 1,
        type: "turn.ended",
        session_id: "goose-sess-1",
        upstream_id: "hk3_7-failed",
        stop_reason: "end_turn",
        final_text: "reply after failed prompt",
      });

      // Mark the mirror row as permanently failed
      storage!.outbox.markFailed(`m:${gseId}:h-hk3_7-failed`, 1_000, "permanent drop");

      // Stop row should now be ready (not blocked by failed mirror)
      const ready = storage!.outbox.getReady(1_000);
      expect(ready).toHaveLength(1);
      expect(ready[0]!.notificationId).toBe(`s:${gseId}:h-hk3_7-failed`);
    });

    it("POST /stop with after_notification_id in the body -> row has afterNotificationId null", async () => {
      const app = newApp(1_000);
      await app(
        new Request("http://localhost/session-start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ session_id: "sess-body-inject", notify: true }),
        }),
      );

      const stopRes = await app(
        new Request("http://localhost/stop", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            session_id: "sess-body-inject",
            event: "Stop",
            message: "Body inject attempt",
            notification_id: "s:sess-body-inject:msg1",
            after_notification_id: "m:sess-body-inject:fake",
          }),
        }),
      );
      expect(stopRes.status).toBe(202);

      const row = storage!.outbox.getByNotificationId("s:sess-body-inject:msg1");
      expect(row).not.toBeNull();
      expect(row!.afterNotificationId).toBeNull();
    });

    it("worker turn.ended includes cost and looked-up model; coordinator excludes cost", async () => {
      const app = newApp(1_000, {
        lookupGooseModel: (backendId: string) =>
          backendId === "goose-worker" ? "gemini-4-neon" : "claude-opus-5-5",
      });
      const workerId = await registerGoose(app, "goose-worker");
      const coordId = await registerGoose(app, "goose-coord");
      storage!.sessions.setBoundTopicKey(coordId, "stallwatch:pigeon", 1_000);

      await postTurnEvent(app, {
        v: 1,
        type: "turn.ended",
        session_id: "goose-worker",
        upstream_id: "u-worker",
        stop_reason: "end_turn",
        final_text: "worker reply",
        usage: { used: 45231, size: 200000, cost: { amount: 1.84, currency: "USD" } },
      });
      await postTurnEvent(app, {
        v: 1,
        type: "turn.ended",
        session_id: "goose-coord",
        upstream_id: "u-coord",
        stop_reason: "end_turn",
        final_text: "coord reply",
        usage: { used: 45231, size: 200000, cost: { amount: 1.84, currency: "USD" } },
      });

      const workerRow = storage!.outbox.getByNotificationId(`s:${workerId}:h-u-worker`)!;
      const workerText = (JSON.parse(workerRow.payload) as { messages: Array<{ text: string }> }).messages[0]!.text;
      expect(workerText).toContain("📊 45.2K tokens · 23% · $1.84 · 🧠 gemini-4-neon");
      expect(workerText).not.toContain("📂");
      expect(workerText).not.toContain("🖥");

      const coordRow = storage!.outbox.getByNotificationId(`s:${coordId}:h-u-coord`)!;
      const coordText = (JSON.parse(coordRow.payload) as { messages: Array<{ text: string }> }).messages[0]!.text;
      expect(coordText).toContain("📊 45.2K tokens · 23% · 🧠 claude-opus-5-5");
      expect(coordText).not.toContain("$1.84");
    });

    it("turn.ended event model takes precedence over lookupGooseModel", async () => {
      const app = newApp(1_000, {
        lookupGooseModel: () => "claude-opus-5-5",
      });
      const workerId = await registerGoose(app, "goose-worker-override");

      await postTurnEvent(app, {
        v: 1,
        type: "turn.ended",
        session_id: "goose-worker-override",
        upstream_id: "u-override",
        stop_reason: "end_turn",
        final_text: "override reply",
        model: "gemini-4-neon",
        usage: { used: 10000, size: 200000 },
      });

      const row = storage!.outbox.getByNotificationId(`s:${workerId}:h-u-override`)!;
      const text = (JSON.parse(row.payload) as { messages: Array<{ text: string }> }).messages[0]!.text;
      expect(text).toContain("📊 10.0K tokens · 5% · 🧠 gemini-4-neon");
    });

    it("turn.ended without usage does not attach a stale looked-up model", async () => {
      let called = false;
      const app = newApp(1_000, {
        lookupGooseModel: () => {
          called = true;
          return "claude-opus-5-5";
        },
      });
      const workerId = await registerGoose(app, "goose-no-usage");

      await postTurnEvent(app, {
        v: 1,
        type: "turn.ended",
        session_id: "goose-no-usage",
        upstream_id: "u-no-usage",
        stop_reason: "end_turn",
        error: "provider error",
      });

      expect(called).toBe(false);
      const row = storage!.outbox.getByNotificationId(`s:${workerId}:h-u-no-usage`)!;
      const text = (JSON.parse(row.payload) as { messages: Array<{ text: string }> }).messages[0]!.text;
      expect(text).not.toContain("🧠");
    });

    it("turn.ended with omitted final_text reports loud failure instead of without a reply", async () => {
      const app = newApp(1_000);
      const sid = await registerGoose(app, "goose-export-timeout");

      await postTurnEvent(app, {
        v: 1,
        type: "turn.ended",
        session_id: "goose-export-timeout",
        upstream_id: "u-missing",
        stop_reason: "end_turn",
      });

      const missingRow = storage!.outbox.getByNotificationId(`s:${sid}:h-u-missing`)!;
      const missingText = (JSON.parse(missingRow.payload) as { messages: Array<{ text: string }> }).messages[0]!.text;
      expect(missingText).toContain(
        "Could not read goose's reply back from honkd (honkd omitted final_text, e.g. export timed out).",
      );
      expect(missingText).not.toContain("without a reply");

      await postTurnEvent(app, {
        v: 1,
        type: "turn.ended",
        session_id: "goose-export-timeout",
        upstream_id: "u-empty",
        stop_reason: "end_turn",
        final_text: "",
      });

      const emptyRow = storage!.outbox.getByNotificationId(`s:${sid}:h-u-empty`)!;
      const emptyText = (JSON.parse(emptyRow.payload) as { messages: Array<{ text: string }> }).messages[0]!.text;
      expect(emptyText).toContain("goose ended the turn without a reply.");
    });

    it("turn.ended with omitted final_text recovers real reply visibly marked with warning and logs a warn", async () => {
      const calls: Array<[string, string]> = [];
      const tapped: Array<{ upstream_id: string; final_text: string | null }> = [];
      const warns: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warns.push(args.map(String).join(" "));
      };
      try {
        const app = newApp(1_000, {
          lookupGooseTurnText: (sid: string, prompt: string) => {
            calls.push([sid, prompt]);
            if (prompt === "has-reply") return "Recovered final reply from DB.";
            if (prompt === "truly-empty") return "";
            if (prompt === "throws") throw new Error("db locked");
            return undefined;
          },
          onGooseTurnEvent: (ev: { upstream_id: string; final_text: string | null }) => {
            tapped.push({ upstream_id: ev.upstream_id, final_text: ev.final_text });
          },
        });
        const sid = await registerGoose(app, "goose-db-recover");

        // 1. Omitted final_text with real reply in DB -> posts recovered reply WITH visible warning and logs warn
        await postTurnEvent(app, {
          v: 1,
          type: "turn.ended",
          session_id: "goose-db-recover",
          upstream_id: "u-rec-1",
          prompt_text: "has-reply",
          stop_reason: "end_turn",
        });
        const r1 = storage!.outbox.getByNotificationId(`s:${sid}:h-u-rec-1`)!;
        const t1 = (JSON.parse(r1.payload) as { messages: Array<{ text: string }> }).messages[0]!.text;
        expect(t1).toContain("Recovered final reply from DB.");
        expect(t1).toContain("⚠️ Could not read reply back from honkd");
        expect(t1).toContain("recovered from goose's local sessions.db");
        expect(t1).not.toContain("without a reply");
        expect(tapped.find((e) => e.upstream_id === "u-rec-1")?.final_text).toContain(
          "Recovered final reply from DB.",
        );
        expect(tapped.find((e) => e.upstream_id === "u-rec-1")?.final_text).toContain(
          "⚠️ Could not read reply back from honkd",
        );
        expect(
          warns.some(
            (w) =>
              w.includes("goose-db-recover") &&
              w.includes("u-rec-1") &&
              w.includes("recovered_db"),
          ),
        ).toBe(true);

        // 2. Omitted final_text where DB confirms empty -> keeps warning visible + emptyReplyText
        await postTurnEvent(app, {
          v: 1,
          type: "turn.ended",
          session_id: "goose-db-recover",
          upstream_id: "u-rec-2",
          prompt_text: "truly-empty",
          stop_reason: "end_turn",
        });
        const r2 = storage!.outbox.getByNotificationId(`s:${sid}:h-u-rec-2`)!;
        const t2 = (JSON.parse(r2.payload) as { messages: Array<{ text: string }> }).messages[0]!.text;
        expect(t2).toContain("⚠️ Could not read reply back from honkd");
        expect(t2).toContain("goose ended the turn without a reply.");

        // 3. Lookup throws -> fails open to loud Error with unavailableReplyText
        await postTurnEvent(app, {
          v: 1,
          type: "turn.ended",
          session_id: "goose-db-recover",
          upstream_id: "u-rec-3",
          prompt_text: "throws",
          stop_reason: "end_turn",
        });
        const r3 = storage!.outbox.getByNotificationId(`s:${sid}:h-u-rec-3`)!;
        const t3 = (JSON.parse(r3.payload) as { messages: Array<{ text: string }> }).messages[0]!.text;
        expect(t3).toContain("Could not read goose's reply back from honkd");
        expect(
          warns.some(
            (w) =>
              w.includes("goose-db-recover") &&
              w.includes("u-rec-3") &&
              w.includes("unrecovered"),
          ),
        ).toBe(true);

        // 4. Confirmed empty (final_text: ""), error, and cancelled do NOT call lookupGooseTurnText
        const callsBefore = calls.length;
        await postTurnEvent(app, {
          v: 1,
          type: "turn.ended",
          session_id: "goose-db-recover",
          upstream_id: "u-rec-4",
          prompt_text: "has-reply",
          stop_reason: "end_turn",
          final_text: "",
        });
        await postTurnEvent(app, {
          v: 1,
          type: "turn.ended",
          session_id: "goose-db-recover",
          upstream_id: "u-rec-5",
          prompt_text: "has-reply",
          stop_reason: "cancelled",
        });
        await postTurnEvent(app, {
          v: 1,
          type: "turn.ended",
          session_id: "goose-db-recover",
          upstream_id: "u-rec-6",
          prompt_text: "has-reply",
          error: "boom",
        });
        expect(calls.length).toBe(callsBefore);
      } finally {
        console.warn = origWarn;
      }
    });
  });
});
