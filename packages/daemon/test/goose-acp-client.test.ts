import { describe, it, expect, vi } from "vitest";
import {
  GooseAcpClient,
  GooseProtocolError,
  GooseTurnFailedError,
  ALLOWED_ACP_METHODS,
  DEFAULT_SESSION_EXTENSIONS,
  DEFAULT_OPTIONAL_EXTENSIONS,
  DEFAULT_SERVE_FLOOR,
  DisconnectedDuringTurn,
  ownRunPolicy,
  refuse,
  MEASURED_GOOSE_PERMISSION_OPTIONS,
  type AcpTransport,
  type AcpTransportFactory,
  type GooseAcpClientOptions,
} from "../src/goose/acp-client.js";
import {
  QuoteUnsupportedError,
  type QuoteRequest,
  type QuoteResult,
} from "../src/goose/quote-types.js";

/**
 * A fake ACP peer driven message-by-message.
 *
 * Deliberately NOT a WebSocket server. The client takes an injected transport
 * precisely so delivery semantics can be tested without sockets, timing, or a
 * live model. The real socket is a thin adapter validated against a real
 * `goose serve` by scripts/goose-acp-probe.ts, not here.
 */
class FakePeer implements AcpTransport {
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  private msgCb: ((d: string) => void) | undefined;
  private closeCb: ((c: number, r: string) => void) | undefined;
  /** Set by the test to script replies to outbound requests. */
  onRequest: (msg: Record<string, unknown>, peer: FakePeer) => void = () => {};

  send(data: string): void {
    const msg = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(msg);
    this.onRequest(msg, this);
  }
  onMessage(cb: (d: string) => void): void {
    this.msgCb = cb;
  }
  onClose(cb: (c: number, r: string) => void): void {
    this.closeCb = cb;
  }
  close(): void {
    this.closed = true;
  }

  /** Deliver a server->client frame. */
  emit(obj: unknown): void {
    this.msgCb?.(JSON.stringify(obj));
  }
  /** Reply to a client request by id. */
  reply(id: unknown, result: unknown): void {
    this.emit({ jsonrpc: "2.0", id, result });
  }
  replyError(id: unknown, code: number, message: string, data?: string): void {
    this.emit({ jsonrpc: "2.0", id, error: { code, message, data } });
  }
  /** Simulate the socket dropping. */
  drop(code = 1006): void {
    this.closeCb?.(code, "abnormal");
  }
  lastOf(method: string): Record<string, unknown> | undefined {
    return [...this.sent].reverse().find((m) => m.method === method);
  }
  countOf(method: string): number {
    return this.sent.filter((m) => m.method === method).length;
  }
}

/**
 * Answers initialize/session-new so tests can get to the interesting part.
 *
 * `session/new` reports `_meta.extensionResults` because THE REAL SERVE DOES:
 * measured against goose 1.48.0, a session/new response carries
 * `{ extensionResults: [{name, success}], workingDir }`
 * (acp/response_builder.rs:80-94). A fake that omitted it would be asserting
 * that the field is optional, and every caller of `newSession` would then be
 * tested against a serve that does not exist.
 *
 * The default answer is the five default extensions matching
 * `DEFAULT_SESSION_EXTENSIONS` (and `~/.config/goose/config.yaml` on goose 1.60+).
 */
const DEFAULT_LOADED = ["analyze", "chatrecall", "developer", "summon", "todo"];

function autoHandshake(
  peer: FakePeer,
  extensionNames: string[] = DEFAULT_LOADED,
  extraResults: Array<Record<string, unknown>> = [],
): void {
  peer.onRequest = (msg, p) => {
    if (msg.method === "initialize") {
      p.reply(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === "session/new") {
      p.reply(msg.id, {
        sessionId: "sess-1",
        _meta: {
          extensionResults: [
            ...extensionNames.map((name) => ({ name, success: true })),
            ...extraResults,
          ],
          workingDir: "/tmp/x",
        },
      });
    }
  };
}

function makeClient(peer: FakePeer, opts: Partial<GooseAcpClientOptions> = {}) {
  const factory: AcpTransportFactory = () => peer;
  return new GooseAcpClient({
    url: "ws://fake/acp",
    transportFactory: factory,
    log: () => {},
    ...opts,
  });
}

describe("GooseAcpClient", () => {
  describe("R1: disconnect mid-turn is silent loss, so it must be loud here", () => {
    it("rejects an outstanding prompt with DisconnectedDuringTurn naming the session", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const inFlight = client.prompt("sess-1", "do the thing");
      // The turn is running; the socket dies.
      peer.drop();

      await expect(inFlight).rejects.toBeInstanceOf(DisconnectedDuringTurn);
      await inFlight.catch((e: DisconnectedDuringTurn) => {
        expect(e.sessionId).toBe("sess-1");
        // goose cancels a connection's runs when it closes (measured on
        // patched-1.54.0.3; honk m0-findings T5), leaving the prompt in history
        // unanswered. The message has to say so -- that is the whole point of
        // the class -- and must not hedge it into "may".
        expect(e.message).toMatch(/cancel/i);
        expect(e.message).toMatch(/NOT resent/);
        expect(e.message).not.toMatch(/may already be persisted/i);
      });
    });

    it("names the active run id in the failure when one was observed", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const inFlight = client.prompt("sess-1", "first");
      // A concurrent send reveals the run id via the busy rejection.
      const busyProbe = client.prompt("sess-1", "second");
      const probeReq = peer.sent.filter((m) => m.method === "session/prompt")[1]!;
      peer.replyError(
        probeReq.id,
        -32602,
        "Invalid params",
        "session already has active run `run_abc123`; use _goose/unstable/session/steer",
      );
      await busyProbe;

      peer.drop();
      const err = await inFlight.catch((e: DisconnectedDuringTurn) => e);
      expect(err).toBeInstanceOf(DisconnectedDuringTurn);
      expect((err as DisconnectedDuringTurn).runId).toBe("run_abc123");
    });

    it("does not fire DisconnectedDuringTurn when nothing is in flight", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const onLost = vi.fn();
      const client = makeClient(peer, { onTurnLost: onLost });
      await client.connect();
      peer.drop();
      expect(onLost).not.toHaveBeenCalled();
    });
  });

  describe("turn-end receipt", () => {
    it("resolves with stopReason only when the turn ends, not when the call is accepted", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "hello");
      const req = peer.lastOf("session/prompt")!;

      // Mid-turn notifications must NOT resolve the promise.
      peer.emit({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk" } } });
      let settled = false;
      void p.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);

      peer.reply(req.id, { stopReason: "end_turn", usage: { totalTokens: 42 } });
      const res = await p;
      expect(res).toEqual({ kind: "receipt", stopReason: "end_turn", usage: { totalTokens: 42 } });
    });

    it("has no client-side turn deadline (R4): a long turn still resolves", async () => {
      vi.useFakeTimers();
      try {
        const peer = new FakePeer();
        autoHandshake(peer);
        const client = makeClient(peer);
        await client.connect();
        const p = client.prompt("sess-1", "slow");
        // Ten minutes -- far past the 30s cap the opencode client imposes.
        await vi.advanceTimersByTimeAsync(600_000);
        peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
        await expect(p).resolves.toMatchObject({ kind: "receipt" });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("busy is a routing signal, not a failure", () => {
    it("parses the busy rejection into a typed result carrying the run id", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "x");
      peer.replyError(
        peer.lastOf("session/prompt")!.id,
        -32602,
        "Invalid params",
        "session already has active run `run_60872e29-4962-4804-8ae2-5b2bde2d919b`; use _goose/unstable/session/steer",
      );
      await expect(p).resolves.toEqual({
        kind: "busy",
        runId: "run_60872e29-4962-4804-8ae2-5b2bde2d919b",
      });
    });

    it("does not mistake an unrelated -32602 for busy", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();
      const p = client.prompt("sess-1", "x");
      peer.replyError(peer.lastOf("session/prompt")!.id, -32602, "Invalid params", "missing field `prompt`");
      await expect(p).rejects.toThrow(/missing field/);
    });
  });

  describe("steer, with compare-and-swap", () => {
    it("sends expectedRunId and resolves with the steer message id", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.steer("sess-1", "run_abc", "new instructions");
      const req = peer.lastOf("_goose/unstable/session/steer")!;
      expect(req.params).toMatchObject({ sessionId: "sess-1", expectedRunId: "run_abc" });
      peer.reply(req.id, { runId: "run_abc", messageId: "steer_1" });
      await expect(p).resolves.toEqual({ kind: "steered", runId: "run_abc", messageId: "steer_1" });
    });

    it("surfaces a stale CAS token as a typed no-active-run result, not a crash", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();
      const p = client.steer("sess-1", "run_stale", "too late");
      peer.replyError(
        peer.lastOf("_goose/unstable/session/steer")!.id,
        -32602,
        "Invalid params",
        "no active run to steer",
      );
      await expect(p).resolves.toEqual({ kind: "no-active-run" });
    });
  });

  describe("R6: permission requests stall the turn until answered", () => {
    it("answers a server->client permission request via the injected policy", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const decide = vi.fn(() => "allow_once");
      const client = makeClient(peer, { permissionPolicy: decide });
      await client.connect();

      const p = client.prompt("sess-1", "x");
      peer.emit({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId: "sess-1",
          options: [
            { optionId: "allow_once", name: "Allow once" },
            { optionId: "reject_once", name: "Reject" },
          ],
        },
      });
      await Promise.resolve();
      await Promise.resolve();

      const answer = peer.sent.find((m) => m.id === "perm-1");
      expect(answer).toBeDefined();
      expect(answer!.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
      expect(decide).toHaveBeenCalled();

      peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
      await expect(p).resolves.toMatchObject({ kind: "receipt" });
    });

    it("refuses by default when no policy is injected, rather than silently allowing", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();
      void client.prompt("sess-1", "x").catch(() => {});
      peer.emit({
        jsonrpc: "2.0",
        id: "perm-2",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: [{ optionId: "allow_once" }, { optionId: "reject_once" }] },
      });
      await Promise.resolve();
      await Promise.resolve();
      const answer = peer.sent.find((m) => m.id === "perm-2");
      expect(answer!.result).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
    });

    /**
     * The obligation measured against a real goose serve is "reply to the
     * frame", not "reply correctly": a correct optionId, an unknown optionId,
     * an empty `result: {}` and even a JSON-RPC error response all clear a
     * pending request. What does NOT clear it is sending nothing -- and a turn
     * parked on an unanswered request cannot be cancelled either, because
     * goose only applies a recorded cancel after the turn's stream yields an
     * event and the permission phase has no event source. So the wedge is
     * unbounded, and the caller can cause it.
     *
     * These tests exist because the injected policy is CALLER code. A policy
     * that throws is the one precondition for that wedge that lives on our
     * side of the boundary rather than goose's.
     */
    it("still answers when the injected policy throws", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer, {
        permissionPolicy: () => {
          throw new Error("policy blew up");
        },
      });
      await client.connect();
      void client.prompt("sess-1", "x").catch(() => {});
      peer.emit({
        jsonrpc: "2.0",
        id: "perm-throw",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: [{ optionId: "allow_once" }, { optionId: "reject_once" }] },
      });
      await Promise.resolve();
      await Promise.resolve();

      const answer = peer.sent.find((m) => m.id === "perm-throw");
      expect(answer).toBeDefined();
      // Falls back to the refusal it would have made with no policy at all.
      expect(answer!.result).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
    });

    it("answers with a bare result when the options are unusable and the policy throws", async () => {
      // Nothing to refuse WITH: no options, and a policy that cannot supply
      // one either. An empty result is measured to clear the request, so send
      // that rather than nothing.
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer, {
        permissionPolicy: () => {
          throw new Error("policy blew up");
        },
      });
      await client.connect();
      void client.prompt("sess-1", "x").catch(() => {});
      peer.emit({
        jsonrpc: "2.0",
        id: "perm-empty",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: [] },
      });
      await Promise.resolve();
      await Promise.resolve();

      const answer = peer.sent.find((m) => m.id === "perm-empty");
      expect(answer).toBeDefined();
      expect(answer!.result).toEqual({});
    });

    it("answers every request even when one policy call throws", async () => {
      // A throw must not poison the handler for later requests: a single lane
      // turn can raise several permission requests in sequence.
      const peer = new FakePeer();
      autoHandshake(peer);
      let n = 0;
      const client = makeClient(peer, {
        permissionPolicy: () => {
          n += 1;
          if (n === 1) throw new Error("first one throws");
          return "allow_once";
        },
      });
      await client.connect();
      void client.prompt("sess-1", "x").catch(() => {});
      for (const id of ["perm-a", "perm-b"]) {
        peer.emit({
          jsonrpc: "2.0",
          id,
          method: "session/request_permission",
          params: { sessionId: "sess-1", options: [{ optionId: "allow_once" }, { optionId: "reject_once" }] },
        });
        await Promise.resolve();
        await Promise.resolve();
      }

      expect(peer.sent.find((m) => m.id === "perm-a")!.result).toEqual({
        outcome: { outcome: "selected", optionId: "reject_once" },
      });
      expect(peer.sent.find((m) => m.id === "perm-b")!.result).toEqual({
        outcome: { outcome: "selected", optionId: "allow_once" },
      });
    });
  });

  describe("bead eng-agent-platform-1o9: permission options and allow_always guard", () => {
    it("refuse() picks reject_once from the measured option set", () => {
      expect(refuse(MEASURED_GOOSE_PERMISSION_OPTIONS)).toBe("reject_once");
    });

    it("refuse() tolerates non-array options and returns undefined", () => {
      expect(refuse(undefined as any)).toBeUndefined();
      expect(refuse(null as any)).toBeUndefined();
      expect(refuse({} as any)).toBeUndefined();
    });

    it("ownRunPolicy in an own run picks allow_once from the measured option set", () => {
      const decision = ownRunPolicy(
        { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
        { ownership: "own", isHonk: true },
      );
      expect(decision).toEqual({ answer: "allow_once" });
    });

    it("bare goose treats as own regardless of ownership and picks allow_once", () => {
      const decision = ownRunPolicy(
        { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
        { ownership: "foreign", isHonk: false },
      );
      expect(decision).toEqual({ answer: "allow_once" });
    });

    it("ownRunPolicy defers on honk for foreign runs", () => {
      const decision = ownRunPolicy(
        { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
        { ownership: "foreign", isHonk: true },
      );
      expect(decision).toEqual({ defer: true });
    });

    it("ownRunPolicy defers on honk for pending or unknown runs", () => {
      expect(
        ownRunPolicy(
          { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
          { ownership: "pending", isHonk: true },
        ),
      ).toEqual({ defer: true });
      expect(
        ownRunPolicy(
          { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
          { ownership: "unknown", isHonk: true },
        ),
      ).toEqual({ defer: true });
    });

    it("nothing ever picks allow_always (a policy that tries is converted to refusal and logged)", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const logs: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
      const client = makeClient(peer, {
        permissionPolicy: () => ({ answer: "allow_always" }),
        log: (msg, fields) => logs.push({ msg, fields }),
      });
      await client.connect();
      void client.prompt("sess-1", "x").catch(() => {});
      peer.emit({
        jsonrpc: "2.0",
        id: "perm-always",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      await Promise.resolve();

      const answer = peer.sent.find((m) => m.id === "perm-always");
      expect(answer).toBeDefined();
      expect(answer!.result).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
      expect(logs.some((l) => l.msg.includes("allow_always"))).toBe(true);
    });
  });

  describe("bead eng-agent-platform-555.18: answer goose permission requests only in pigeon's own runs", () => {
    it("own honk run -> allow_once answered", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer, { permissionPolicy: ownRunPolicy });
      await client.connect();

      const promptPromise = client.prompt("sess-1", "hello", { clientReqId: "crid-own" });

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-own",
            content: { type: "text", text: "hello" },
            _meta: { honk: { source: { client_req_id: "crid-own" } } },
          },
        },
      });

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_own_1" } },
          },
        },
      });

      expect(client.runOwnership("sess-1")).toBe("own");

      peer.emit({
        jsonrpc: "2.0",
        id: "perm-own",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      await Promise.resolve();

      const answer = peer.sent.find((m) => m.id === "perm-own");
      expect(answer).toBeDefined();
      expect(answer!.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await promptPromise;
    });

    it("foreign honk run -> no answer frame sent at all", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const deferred: Array<{ sessionId: string; detail: { held: boolean; ownership: string } }> = [];
      const client = makeClient(peer, {
        permissionPolicy: ownRunPolicy,
        onPermissionDeferred: (sessionId, detail) => deferred.push({ sessionId, detail }),
      });
      await client.connect();

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_foreign_1" } },
          },
        },
      });
      expect(client.runOwnership("sess-1")).toBe("foreign");

      peer.emit({
        jsonrpc: "2.0",
        id: "perm-foreign",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      await Promise.resolve();

      const answer = peer.sent.find((m) => m.id === "perm-foreign");
      expect(answer).toBeUndefined();
      expect(deferred).toEqual([
        { sessionId: "sess-1", detail: { held: false, ownership: "foreign" } },
      ]);
    });

    it("pending -> held, then echo makes it own -> answered once with allow_once", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const deferred: Array<{ sessionId: string; detail: { held: boolean; ownership: string } }> = [];
      const client = makeClient(peer, {
        permissionPolicy: ownRunPolicy,
        onPermissionDeferred: (sessionId, detail) => deferred.push({ sessionId, detail }),
      });
      await client.connect();

      const promptPromise = client.prompt("sess-1", "hello", { clientReqId: "crid-pending" });

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_pending_1" } },
          },
        },
      });
      expect(client.runOwnership("sess-1")).toBe("pending");

      peer.emit({
        jsonrpc: "2.0",
        id: "perm-pending",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(peer.sent.find((m) => m.id === "perm-pending")).toBeUndefined();
      expect(deferred).toEqual([
        { sessionId: "sess-1", detail: { held: true, ownership: "pending" } },
      ]);

      // Synth echo arrives for our clientReqId -> makes ownership own
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-pending",
            content: { type: "text", text: "hello" },
            _meta: { honk: { source: { client_req_id: "crid-pending" } } },
          },
        },
      });
      expect(client.runOwnership("sess-1")).toBe("own");

      const answer = peer.sent.find((m) => m.id === "perm-pending");
      expect(answer).toBeDefined();
      expect(answer!.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

      const answersCount = peer.sent.filter((m) => m.id === "perm-pending").length;
      expect(answersCount).toBe(1);

      // Finish turn
      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await promptPromise;

      // Ensure never answered twice
      expect(peer.sent.filter((m) => m.id === "perm-pending").length).toBe(1);
    });

    it("unknown -> held, run ends (null) -> dropped, never answered", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const deferred: Array<{ sessionId: string; detail: { held: boolean; ownership: string } }> = [];
      const client = makeClient(peer, {
        permissionPolicy: ownRunPolicy,
        onPermissionDeferred: (sessionId, detail) => deferred.push({ sessionId, detail }),
      });
      await client.connect();

      expect(client.runOwnership("sess-1")).toBe("unknown");

      peer.emit({
        jsonrpc: "2.0",
        id: "perm-unk",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(peer.sent.find((m) => m.id === "perm-unk")).toBeUndefined();
      expect(deferred).toEqual([
        { sessionId: "sess-1", detail: { held: true, ownership: "unknown" } },
      ]);

      // Run ends (activeRunId: null) -> dropped
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: null } },
          },
        },
      });

      // Later run becomes own -> perm-unk was dropped and must not be answered
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_new_1" } },
          },
        },
      });

      expect(peer.sent.find((m) => m.id === "perm-unk")).toBeUndefined();
    });

    it("socket close drops held", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer, { permissionPolicy: ownRunPolicy });
      await client.connect();

      peer.emit({
        jsonrpc: "2.0",
        id: "perm-close",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(peer.sent.find((m) => m.id === "perm-close")).toBeUndefined();

      // Socket drops
      peer.drop();
      await client.connect();

      // Run becomes own
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_after_close" } },
          },
        },
      });

      expect(peer.sent.find((m) => m.id === "perm-close")).toBeUndefined();
    });

    it("bare goose -> allow_once regardless of ownership", async () => {
      const peer = new FakePeer();
      autoHandshake(peer); // bare goose: initialize without _meta.honk
      const client = makeClient(peer, { permissionPolicy: ownRunPolicy });
      await client.connect();

      // Session ownership is unknown
      expect(client.runOwnership("sess-1")).toBe("unknown");

      peer.emit({
        jsonrpc: "2.0",
        id: "perm-bare",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      await Promise.resolve();

      const answer = peer.sent.find((m) => m.id === "perm-bare");
      expect(answer).toBeDefined();
      expect(answer!.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
    });

    it("throwing policy on honk non-own -> no answer, on bare -> refusal", async () => {
      const honkPeer = new FakePeer();
      honkPeer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const honkClient = makeClient(honkPeer, {
        permissionPolicy: () => {
          throw new Error("policy explosion");
        },
      });
      await honkClient.connect();

      // Non-own run on honk
      honkPeer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_honk_foreign" } },
          },
        },
      });
      expect(honkClient.runOwnership("sess-1")).toBe("foreign");

      honkPeer.emit({
        jsonrpc: "2.0",
        id: "perm-honk-throw",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      await Promise.resolve();

      // Honk non-own: no answer frame sent
      expect(honkPeer.sent.find((m) => m.id === "perm-honk-throw")).toBeUndefined();

      // Bare goose peer
      const barePeer = new FakePeer();
      autoHandshake(barePeer);
      const bareClient = makeClient(barePeer, {
        permissionPolicy: () => {
          throw new Error("bare policy explosion");
        },
      });
      await bareClient.connect();

      barePeer.emit({
        jsonrpc: "2.0",
        id: "perm-bare-throw",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      await Promise.resolve();

      // Bare goose: falls back to refusal
      const bareAnswer = barePeer.sent.find((m) => m.id === "perm-bare-throw");
      expect(bareAnswer).toBeDefined();
      expect(bareAnswer!.result).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
    });

    it("only calls onPermissionDeferred for method === session/request_permission", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const deferred: Array<{ sessionId: string; detail: unknown }> = [];
      const client = makeClient(peer, {
        permissionPolicy: ownRunPolicy,
        onPermissionDeferred: (sessionId, detail) => deferred.push({ sessionId, detail }),
      });
      await client.connect();

      // Send another method server request
      peer.emit({
        jsonrpc: "2.0",
        id: "req-other",
        method: "other/server_request",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(deferred).toHaveLength(0);
    });

    it("onHonkReset drops held requests for that session", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer, { permissionPolicy: ownRunPolicy });
      await client.connect();

      peer.emit({
        jsonrpc: "2.0",
        id: "perm-before-reset",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();

      // _honk/reset arrives
      peer.emit({
        jsonrpc: "2.0",
        method: "_honk/reset",
        params: { sessionId: "sess-1" },
      });
      await Promise.resolve();

      // Replay finishes and run becomes own
      peer.emit({
        jsonrpc: "2.0",
        method: "_honk/replay_done",
        params: { sessionId: "sess-1" },
      });
      await Promise.resolve();

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_reset_1" } },
          },
        },
      });
      await Promise.resolve();

      // The held request before reset must NOT have been answered
      expect(peer.sent.find((m) => m.id === "perm-before-reset")).toBeUndefined();
    });

    it("tracks run state through replay: request held during replay → echo + run start → answered at replay_done", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const updates: Array<Record<string, unknown>> = [];
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        permissionPolicy: ownRunPolicy,
        onSessionUpdate: (_sid, u) => updates.push(u),
        onRunStateChange: (sessionId, state) => stateChanges.push({ sessionId, ...state }),
      });
      await client.connect();

      const p = client.prompt("sess-1", "hello", { clientReqId: "crid-replay-own" });

      // honk resets for replay
      peer.emit({
        jsonrpc: "2.0",
        method: "_honk/reset",
        params: { sessionId: "sess-1" },
      });

      // Request arrives and is held during replay
      peer.emit({
        jsonrpc: "2.0",
        id: "perm-during-replay",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      // Not answered mid-replay
      expect(peer.sent.find((m) => m.id === "perm-during-replay")).toBeUndefined();

      // Replay frames arrive: echo for our crid, then activeRunId, plus text chunks
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-replay-own",
            _meta: { honk: { source: { client_req_id: "crid-replay-own" } } },
          },
        },
      });

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_replay_own" } },
          },
        },
      });

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "replayed text" },
          },
        },
      });

      // Still replaying: chunks must NOT be forwarded to onSessionUpdate, and stateChanges not fired
      expect(updates).toHaveLength(0);
      expect(stateChanges).toHaveLength(0);
      expect(peer.sent.find((m) => m.id === "perm-during-replay")).toBeUndefined();

      // Now replay_done arrives
      peer.emit({
        jsonrpc: "2.0",
        method: "_honk/replay_done",
        params: { sessionId: "sess-1" },
      });
      await Promise.resolve();

      // State change fired with the resulting view
      expect(stateChanges).toEqual([
        { sessionId: "sess-1", state: "running", runId: "run_replay_own", ownership: "own" },
      ]);
      // And held request is answered allow_once!
      const answer = peer.sent.find((m) => m.id === "perm-during-replay");
      expect(answer).toBeDefined();
      expect(answer!.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("tracks run state through replay: replay of old foreign run then null → idle, nothing answered", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        permissionPolicy: ownRunPolicy,
        onRunStateChange: (sessionId, state) => stateChanges.push({ sessionId, ...state }),
      });
      await client.connect();

      peer.emit({
        jsonrpc: "2.0",
        method: "_honk/reset",
        params: { sessionId: "sess-1" },
      });

      // Replay contains foreign run start then null
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_old_foreign" } },
          },
        },
      });

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: null } },
          },
        },
      });

      peer.emit({
        jsonrpc: "2.0",
        method: "_honk/replay_done",
        params: { sessionId: "sess-1" },
      });
      await Promise.resolve();

      expect(client.runState("sess-1")).toBe("idle");
      expect(client.runOwnership("sess-1")).toBe("unknown");
      expect(stateChanges).toEqual([
        { sessionId: "sess-1", state: "idle", runId: undefined, ownership: "unknown" },
      ]);
    });

    it("drops held requests when pending run transitions to foreign", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer, { permissionPolicy: ownRunPolicy });
      await client.connect();

      const p = client.prompt("sess-1", "hello", { clientReqId: "crid-my-turn" });

      // Run starts in pending
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_pending_1" } },
          },
        },
      });
      expect(client.runOwnership("sess-1")).toBe("pending");

      // Permission request held
      peer.emit({
        jsonrpc: "2.0",
        id: "perm-pending-to-foreign",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();
      expect(peer.sent.find((m) => m.id === "perm-pending-to-foreign")).toBeUndefined();

      // Foreign echo arrives -> changes ownership to foreign
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-other",
            _meta: { honk: { source: { client_req_id: "crid-other" } } },
          },
        },
      });
      expect(client.runOwnership("sess-1")).toBe("foreign");

      // Later our echo arrives in next run or state becomes own -> perm-pending-to-foreign was dropped!
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-my-turn",
            _meta: { honk: { source: { client_req_id: "crid-my-turn" } } },
          },
        },
      });

      expect(peer.sent.find((m) => m.id === "perm-pending-to-foreign")).toBeUndefined();

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("drops held requests when runId changes to a different run", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer, { permissionPolicy: ownRunPolicy });
      await client.connect();

      void client.prompt("sess-1", "hello", { clientReqId: "crid-1" }).catch(() => {});

      // Run 1 starts in pending
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_1" } },
          },
        },
      });

      // Held in run 1
      peer.emit({
        jsonrpc: "2.0",
        id: "perm-run-1",
        method: "session/request_permission",
        params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
      });
      await Promise.resolve();

      // runId changes to run_2 while still pending
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_2" } },
          },
        },
      });

      // Echo arrives for crid-1
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-1",
            _meta: { honk: { source: { client_req_id: "crid-1" } } },
          },
        },
      });

      // perm-run-1 was dropped when runId changed, so it is never answered
      expect(peer.sent.find((m) => m.id === "perm-run-1")).toBeUndefined();
    });

    it("caps held requests per session at 50, evicting the oldest with a log", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const logs: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
      const client = makeClient(peer, {
        permissionPolicy: ownRunPolicy,
        log: (msg, fields) => logs.push({ msg, fields }),
      });
      await client.connect();

      const p = client.prompt("sess-1", "hello", { clientReqId: "crid-cap" });

      // Pending run
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_cap" } },
          },
        },
      });

      // Send 51 permission requests
      for (let i = 1; i <= 51; i++) {
        peer.emit({
          jsonrpc: "2.0",
          id: `perm-req-${i}`,
          method: "session/request_permission",
          params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
        });
      }
      await Promise.resolve();

      // Check log: oldest was evicted
      expect(logs.some((l) => l.msg.includes("evict") && l.fields?.id === "perm-req-1")).toBe(true);

      // Now echo arrives making it own
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-cap",
            _meta: { honk: { source: { client_req_id: "crid-cap" } } },
          },
        },
      });

      // perm-req-1 was evicted, so it was NOT answered
      expect(peer.sent.find((m) => m.id === "perm-req-1")).toBeUndefined();
      // perm-req-2 through 51 were answered
      expect(peer.sent.find((m) => m.id === "perm-req-2")).toBeDefined();
      expect(peer.sent.find((m) => m.id === "perm-req-51")).toBeDefined();

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });
  });

  describe("reconnect", () => {
    it("does not resend an in-flight prompt after reconnecting (R1: retry is the caller's decision)", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "x");
      expect(peer.countOf("session/prompt")).toBe(1);
      peer.drop();
      await expect(p).rejects.toBeInstanceOf(DisconnectedDuringTurn);

      await client.connect();
      // Reconnect re-handshakes but must never replay the lost turn: goose may
      // have persisted it, so a blind replay is how you get a duplicate.
      expect(peer.countOf("session/prompt")).toBe(1);
    });

    /**
     * The zombie-transport hazard.
     *
     * `connect()` reassigns `this.transport`, but a listener registered on the
     * OLD transport still points at `this.onClose`. A socket we closed can sit
     * in CLOSING until the kernel gives up on the unacked close frame -- minutes
     * later -- and when it finally fires, the old listener rejects the NEW
     * connection's turn as `DisconnectedDuringTurn` and clears its run ids. The
     * human is told a perfectly healthy turn was lost.
     *
     * Latent today (reachable via the handshake-timeout path, which closes and
     * lets the next deliver reconnect). The idle watchdog makes
     * close-then-reconnect the DESIGNED path, so it has to be fixed here first.
     */
    it("ignores a late close from a transport it already replaced", async () => {
      const first = new FakePeer();
      const second = new FakePeer();
      autoHandshake(first);
      autoHandshake(second);

      let next = first;
      const client = makeClient(first, { transportFactory: () => next });
      await client.connect();

      // The socket wedges; we close it and reconnect onto a fresh one.
      client.close();
      next = second;
      await client.connect();

      const live = client.prompt("sess-1", "on the new socket");
      expect(second.countOf("session/prompt")).toBe(1);

      // The zombie finally gives up, long after it stopped being ours.
      first.drop(1006);

      // The live turn must be untouched: still pending, still able to answer.
      second.reply(second.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
      await expect(live).resolves.toMatchObject({ kind: "receipt", stopReason: "end_turn" });
      expect(client.isClosed()).toBe(false);
    });

    it("closes any previous transport when connect is called again without prior close", async () => {
      const first = new FakePeer();
      const second = new FakePeer();
      autoHandshake(first);
      autoHandshake(second);

      let next = first;
      const client = makeClient(first, { transportFactory: () => next });
      await client.connect();
      expect(first.closed).toBe(false);

      // Reconnect without explicit client.close()
      next = second;
      await client.connect();

      expect(first.closed).toBe(true);
      expect(second.closed).toBe(false);
    });
  });

  /**
   * The trust boundary, pinned.
   *
   * goose's `_goose/unstable/tools/call` executes a tool with the PreToolUse
   * hook chain UNINVOKED -- and PostToolUse too, which is the hook that puts a
   * merge in front of the human. So a tool run that way is both unrefusable and
   * INVISIBLE, and invisibility is the failure this lane exists to fix.
   *
   * The `extensions:` allowlist does still bind there, so the surface is
   * bounded -- but `shell` is inside the lane's allowlist, which is why bounded
   * is not safe. This client therefore never acquires a tool-execution
   * capability, and these tests make that a decision rather than a habit.
   */
  describe("trust boundary: the client never gains a tool-execution capability", () => {
    it("sends only session-oriented methods across a full flow", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();
      const sid = "sess-1";
      const p = client.prompt(sid, "x");
      peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
      await p;

      const methods = peer.sent
        .map((m) => m.method)
        .filter((m): m is string => typeof m === "string");
      expect(methods.length).toBeGreaterThan(0);
      for (const m of methods) {
        expect(ALLOWED_ACP_METHODS as readonly string[]).toContain(m);
      }
    });

    it("refuses to send a tool-execution method even if called directly", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();
      const before = peer.sent.length;

      // Reaching past the public API on purpose: the guard must live in the
      // send path, so that a FUTURE caller cannot acquire the capability by
      // adding a method, only by editing the allowlist.
      const callPrivate = (client as unknown as {
        call: (m: string, p: unknown) => Promise<unknown>;
      }).call.bind(client);

      // Throws SYNCHRONOUSLY rather than rejecting: this is a programming
      // error, not a runtime condition, and `call` is not an async function.
      // Every real caller awaits it, so a sync throw still surfaces as a
      // rejection to them.
      expect(() => callPrivate("_goose/unstable/tools/call", { name: "shell" })).toThrow(
        /disallowed method/,
      );
      expect(peer.sent.length).toBe(before);
    });

    it("pins the allowlist so growing it is a deliberate act", () => {
      // If this fails, someone added a method. That is allowed -- but the
      // question "does this give the client a way to run a tool with no hook
      // and no visibility?" has to be answered by a human first.
      expect([...ALLOWED_ACP_METHODS]).toEqual([
        "initialize",
        "session/new",
        "session/prompt",
        "_goose/unstable/session/steer",
        "session/cancel",
        "_goose/unstable/session/rename",
        "session/load",
        "_honk/quote",
        "session/set_config_option",
        "_honk/model/list",
      ]);
    });

    it("sends session/set_config_option for model and provider, and refuses any other configId", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.setModel("sess-1", "claude-opus-5-5");
      const sent = peer.lastOf("session/set_config_option")!;
      expect(sent.params).toEqual({ sessionId: "sess-1", configId: "model", value: "claude-opus-5-5" });
      peer.reply(sent.id, { configOptions: [{ id: "model", currentValue: "claude-opus-5-5" }] });
      await expect(p).resolves.toBeUndefined();

      const q = client.setModel("sess-1", "gemini-4-neon");
      peer.reply(peer.lastOf("session/set_config_option")!.id, { configOptions: [{ id: "model", currentValue: "claude-opus-5-5" }] });
      await expect(q).rejects.toThrow(/model is claude-opus-5-5, not gemini-4-neon/);

      const pp = client.setProvider("sess-1", "codex_lb");
      const sentProvider = peer.lastOf("session/set_config_option")!;
      expect(sentProvider.params).toEqual({ sessionId: "sess-1", configId: "provider", value: "codex_lb" });
      peer.reply(sentProvider.id, { configOptions: [{ id: "provider", currentValue: "codex_lb" }] });
      await expect(pp).resolves.toBeUndefined();

      const pm = client.setProvider("sess-1", "codex_lb");
      peer.reply(peer.lastOf("session/set_config_option")!.id, { configOptions: [{ id: "provider", currentValue: "gcp_vertex_ai" }] });
      await expect(pm).rejects.toThrow(/provider is gcp_vertex_ai, not codex_lb/);

      const pe = client.setProvider("sess-1", "codex_lb");
      peer.replyError(peer.lastOf("session/set_config_option")!.id, -32602, "unknown provider");
      await expect(pe).rejects.toThrow(GooseProtocolError);

      const callPrivate = (client as unknown as {
        call: (m: string, p: unknown) => Promise<unknown>;
      }).call.bind(client);
      const before = peer.sent.length;
      for (const disallowed of ["mode", "thinking_effort", "extensions"]) {
        expect(() => callPrivate("session/set_config_option", { sessionId: "sess-1", configId: disallowed, value: "x" })).toThrow(
          /only model, provider/,
        );
      }
      expect(peer.sent.length).toBe(before);
    });

    it("lists models via _honk/model/list and parses defensively", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p1 = client.listModels("sess-1");
      const s1 = peer.lastOf("_honk/model/list")!;
      expect(s1.params).toEqual({ sessionId: "sess-1", allProviders: true });
      peer.reply(s1.id, {
        provider: "gcp_vertex_ai",
        current: "claude-opus-5-5",
        models: [
          { id: "claude-opus-5-5", name: "Claude Opus 5.5", source: "models-file", provider: "gcp_vertex_ai" },
          { id: "gpt-5.4", name: "GPT 5.4", source: "models-file", provider: "codex_lb" },
          null,
          { id: "", name: "Empty" },
          "not-an-object",
          { id: "gemini-4-neon" },
        ],
      });
      await expect(p1).resolves.toEqual({
        provider: "gcp_vertex_ai",
        current: "claude-opus-5-5",
        models: [
          { id: "claude-opus-5-5", name: "Claude Opus 5.5", source: "models-file", provider: "gcp_vertex_ai" },
          { id: "gpt-5.4", name: "GPT 5.4", source: "models-file", provider: "codex_lb" },
          { id: "gemini-4-neon", name: "gemini-4-neon", source: "", provider: null },
        ],
      });

      const p2 = client.listModels("sess-1", { allProviders: false });
      const s2 = peer.lastOf("_honk/model/list")!;
      expect(s2.params).toEqual({ sessionId: "sess-1", allProviders: false });
      peer.reply(s2.id, {
        provider: null,
        current: null,
        models: [],
        warning: "models-file unreadable",
      });
      await expect(p2).resolves.toEqual({
        provider: null,
        current: null,
        models: [],
        warning: "models-file unreadable",
      });

      const p3 = client.listModels("sess-1");
      peer.replyError(peer.lastOf("_honk/model/list")!.id, -32601, "method not found");
      await expect(p3).rejects.toThrow(GooseProtocolError);
    });

    it("defers server-initiated session/request_permission while listModels is in flight", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer, {
        permissionPolicy: () => ({ defer: true }),
      });
      await client.connect();

      const p = client.listModels("sess-1");
      const req = peer.lastOf("_honk/model/list")!;
      const permId = "perm-model-1";
      peer.emit({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: "sess-1",
          options: MEASURED_GOOSE_PERMISSION_OPTIONS,
        },
      });

      const repliesForPerm = peer.sent.filter((m) => m.id === permId);
      expect(repliesForPerm).toEqual([]);

      peer.reply(req.id, {
        provider: "gcp_vertex_ai",
        current: "gemini-4-neon",
        models: [{ id: "gemini-4-neon", name: "Neon", source: "file", provider: "gcp_vertex_ai" }],
      });
      await expect(p).resolves.toMatchObject({ current: "gemini-4-neon" });
      expect(peer.sent.filter((m) => m.id === permId)).toEqual([]);
    });

    it("normalizes object error data in GooseProtocolError without [object Object]", () => {
      const err = new GooseProtocolError(-32002, "session is busy; try after this turn", {
        honk: "busy",
      });
      expect(err.rpcMessage).toBe("session is busy; try after this turn");
      expect(err.data).toBe('{"honk":"busy"}');
      expect(err.message).toBe('session is busy; try after this turn: {"honk":"busy"}');
      expect(err.message).not.toContain("[object Object]");

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const circErr = new GooseProtocolError(-32002, "bad data", circular);
      expect(circErr.rpcMessage).toBe("bad data");
      expect(typeof circErr.data).toBe("string");

      const emptyErr = new GooseProtocolError(-32002, "plain", "");
      expect(emptyErr.data).toBeUndefined();
      expect(emptyErr.message).toBe("plain");
    });

    it("has no method that looks like tool execution", () => {
      for (const m of ALLOWED_ACP_METHODS) {
        expect(m).not.toMatch(/tools?\//);
        expect(m).not.toMatch(/call_tool/);
      }
    });

    it("sends session/cancel notification with no id and backend sessionId", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const beforeSentCount = peer.sent.length;
      client.cancel("20261012_1");

      expect(peer.sent.length).toBe(beforeSentCount + 1);
      const frame = peer.sent[peer.sent.length - 1];
      expect(frame).toEqual({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "20261012_1" },
      });
      expect(frame).not.toHaveProperty("id");
    });

    it("cancel() throws if client is not connected", () => {
      const peer = new FakePeer();
      const client = makeClient(peer);

      expect(() => client.cancel("sess-1")).toThrow(/not connected/i);
    });

    it("cancel() throws if client is closed", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();
      client.close();

      expect(() => client.cancel("sess-1")).toThrow(/closed/i);
    });

    it("notify() refuses disallowed methods", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const notifyPrivate = (client as unknown as {
        notify: (m: string, p: unknown) => void;
      }).notify.bind(client);

      expect(() => notifyPrivate("_goose/unstable/tools/call", { name: "shell" })).toThrow(
        /disallowed method/,
      );
    });

    it("notify leaves pending size 0", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      expect((client as any).pending.size).toBe(0);
      client.cancel("sess-1");
      expect((client as any).pending.size).toBe(0);
    });

    it("sends _goose/unstable/session/rename request with sessionId and title", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const prevOnRequest = peer.onRequest;
      peer.onRequest = (msg, p) => {
        prevOnRequest(msg, p);
        if (msg.method === "_goose/unstable/session/rename") {
          p.reply(msg.id, {});
        }
      };
      const client = makeClient(peer);
      await client.connect();

      await client.renameSession("sess-1", "New Title");

      const renameMsg = peer.lastOf("_goose/unstable/session/rename");
      expect(renameMsg).toBeDefined();
      expect(renameMsg).toMatchObject({
        jsonrpc: "2.0",
        method: "_goose/unstable/session/rename",
        params: { sessionId: "sess-1", title: "New Title" },
      });
      expect(renameMsg).toHaveProperty("id");
    });

    it("renameSession throws GooseProtocolError on JSON-RPC error", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const prevOnRequest = peer.onRequest;
      peer.onRequest = (msg, p) => {
        prevOnRequest(msg, p);
        if (msg.method === "_goose/unstable/session/rename") {
          p.replyError(msg.id, -32000, "session not found", "detail");
        }
      };
      const client = makeClient(peer);
      await client.connect();

      await expect(client.renameSession("sess-1", "New Title")).rejects.toThrow(GooseProtocolError);
    });

    it("sends _honk/quote request with params and resolves validated QuoteResult", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const prevOnRequest = peer.onRequest;
      const expectedResult: QuoteResult = {
        summary: "# honk: trimmed by claude-opus-5-5, kept 5 of 10 lines",
        replies: [
          {
            header: "# 11-24 13:05 (wake: mail) · ask",
            passages: [["first line", "second line"]],
            inProgress: false,
          },
        ],
        notices: ["fell back to last 3"],
        warnings: [],
        empty: null,
        model: "claude-opus-5-5",
      };

      peer.onRequest = (msg, p) => {
        prevOnRequest(msg, p);
        if (msg.method === "_honk/quote") {
          p.reply(msg.id, expectedResult);
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const req: QuoteRequest = {
        sessionId: "sess-1",
        pick: { kind: "last", n: 5 },
        full: false,
        tag: "pigeon-tag",
        quoteId: "cmd-456",
      };

      const result = await client.quote(req, { timeoutMs: 5000 });

      const quoteMsg = peer.lastOf("_honk/quote");
      expect(quoteMsg).toBeDefined();
      expect(quoteMsg).toMatchObject({
        jsonrpc: "2.0",
        method: "_honk/quote",
        params: {
          sessionId: "sess-1",
          pick: { kind: "last", n: 5 },
          full: false,
          tag: "pigeon-tag",
          quoteId: "cmd-456",
        },
      });
      expect(quoteMsg).toHaveProperty("id");
      expect(result).toEqual(expectedResult);
    });

    it("omits tag and quoteId when undefined", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const prevOnRequest = peer.onRequest;
      peer.onRequest = (msg, p) => {
        prevOnRequest(msg, p);
        if (msg.method === "_honk/quote") {
          p.reply(msg.id, {
            summary: null,
            replies: [],
            notices: [],
            warnings: [],
            empty: "nothing_since",
            model: null,
          });
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const req: QuoteRequest = {
        sessionId: "sess-2",
        pick: { kind: "since" },
        full: true,
      };

      await client.quote(req);

      const quoteMsg = peer.lastOf("_honk/quote");
      expect(quoteMsg).toBeDefined();
      expect(quoteMsg!.params).toEqual({
        sessionId: "sess-2",
        pick: { kind: "since" },
        full: true,
      });
      expect(quoteMsg!.params).not.toHaveProperty("tag");
      expect(quoteMsg!.params).not.toHaveProperty("quoteId");
    });

    it("rejects with QuoteUnsupportedError on JSON-RPC error -32601", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const prevOnRequest = peer.onRequest;
      peer.onRequest = (msg, p) => {
        prevOnRequest(msg, p);
        if (msg.method === "_honk/quote") {
          p.replyError(msg.id, -32601, "Method not found");
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const req: QuoteRequest = {
        sessionId: "sess-1",
        pick: { kind: "prev" },
        full: false,
      };

      await expect(client.quote(req)).rejects.toThrow(QuoteUnsupportedError);
    });

    it("rejects with GooseProtocolError on other JSON-RPC error", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const prevOnRequest = peer.onRequest;
      peer.onRequest = (msg, p) => {
        prevOnRequest(msg, p);
        if (msg.method === "_honk/quote") {
          p.replyError(msg.id, -32000, "session not found", "detail text");
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const req: QuoteRequest = {
        sessionId: "sess-1",
        pick: { kind: "since" },
        full: false,
      };

      await expect(client.quote(req)).rejects.toThrow(GooseProtocolError);
      await expect(client.quote(req)).rejects.toThrow(/session not found/);
    });

    it("rejects with GooseProtocolError('malformed _honk/quote result') on malformed result", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      let replyResult: unknown = {};
      const prevOnRequest = peer.onRequest;
      peer.onRequest = (msg, p) => {
        prevOnRequest(msg, p);
        if (msg.method === "_honk/quote") {
          p.reply(msg.id, replyResult);
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const req: QuoteRequest = {
        sessionId: "sess-1",
        pick: { kind: "since" },
        full: false,
      };

      // Missing replies
      replyResult = { summary: "summary" };
      await expect(client.quote(req)).rejects.toThrow(GooseProtocolError);
      await expect(client.quote(req)).rejects.toThrow("malformed _honk/quote result");

      // A passage that is not string[]
      replyResult = {
        replies: [
          {
            header: "hdr",
            passages: [[123]],
            inProgress: false,
          },
        ],
      };
      await expect(client.quote(req)).rejects.toThrow(GooseProtocolError);
      await expect(client.quote(req)).rejects.toThrow("malformed _honk/quote result");
    });

    it("rejects with a timeout error if no reply within timeoutMs", async () => {
      vi.useFakeTimers();
      try {
        const peer = new FakePeer();
        autoHandshake(peer);
        // Do not reply to _honk/quote
        const client = makeClient(peer);
        await client.connect();

        const req: QuoteRequest = {
          sessionId: "sess-1",
          pick: { kind: "since" },
          full: false,
        };

        const quotePromise = client.quote(req, { timeoutMs: 100 });
        const assertion = expect(quotePromise).rejects.toThrow(/did not answer within 100ms/);

        await vi.advanceTimersByTimeAsync(100);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });
  });

});

/**
 * Notifications were previously dropped on the floor (the `onMessage` fall-through
 * said "progress only"), which is correct for DELIVERY EVIDENCE and wrong for
 * everything else: `session/update` is the only streaming surface goose has, and
 * it is also the only place the active run id appears before a turn is contended.
 *
 * Shapes here are transcribed from frames captured off a real goose 1.48.0 serve
 * on 2026-09-18, not invented.
 */
describe("GooseAcpClient session/update notifications", () => {
  it("hands session/update frames to the subscriber, with the session id", async () => {
    const peer = new FakePeer();
    autoHandshake(peer);
    const seen: Array<{ sessionId: string; update: Record<string, unknown> }> = [];
    const c = makeClient(peer, { onSessionUpdate: (sessionId: string, update: Record<string, unknown>) => seen.push({ sessionId, update }) });
    await c.connect();

    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "banana" } },
      },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]!.sessionId).toBe("sess-1");
    expect(seen[0]!.update.sessionUpdate).toBe("agent_message_chunk");
    expect((seen[0]!.update.content as { text: string }).text).toBe("banana");
  });

  it("learns the active run id from session_info_update, without needing a busy rejection", async () => {
    // Measured: goose emits this as soon as a turn starts. Learning the run id
    // here is what lets a second message STEER the running turn. The old route
    // -- regexing it out of a busy error -- requires first issuing a competing
    // prompt, which is the thing we are trying to avoid doing.
    const peer = new FakePeer();
    autoHandshake(peer);
    const c = makeClient(peer);
    await c.connect();

    expect(c.activeRunId("sess-1")).toBeUndefined();
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "session_info_update",
          _meta: { goose: { activeRunId: "run_ba3ce8fe-ab81-43f6-b1b8-d2d7d55479f6" } },
        },
      },
    });
    expect(c.activeRunId("sess-1")).toBe("run_ba3ce8fe-ab81-43f6-b1b8-d2d7d55479f6");
  });

  it("does not let a throwing subscriber escape into the transport callback", async () => {
    // The subscriber is CALLER code running inside the socket's message handler.
    // An exception there would propagate out of the transport and, on the real
    // ws transport, surface as an unhandled rejection -- which on Node kills the
    // daemon for every session, not just this one.
    const peer = new FakePeer();
    autoHandshake(peer);
    const c = makeClient(peer, {
      onSessionUpdate: () => {
        throw new Error("subscriber blew up");
      },
    });
    await c.connect();

    expect(() =>
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk" } },
      }),
    ).not.toThrow();
    // and the client still works afterwards
    expect(c.activeRunId("sess-1")).toBeUndefined();
  });

  it("still ignores notifications it has no subscriber for", async () => {
    const peer = new FakePeer();
    autoHandshake(peer);
    const c = makeClient(peer);
    await c.connect();
    expect(() =>
      peer.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: {} } }),
    ).not.toThrow();
  });


});

describe("R9: session/new is a containment decision, not a transport detail", () => {
  // Bead eng-agent-platform-li6. goose 1.48.0 acp/server.rs:581-611: a
  // session/new carrying neither recipe_extensions nor goose_extensions falls
  // back to get_enabled_extensions_with_config -- the HOST's config.yaml. On
  // the machine this runs on that meant every pigeon session was handed
  // summon (the `delegate` tool), Extension Manager, and scheduler.
  //
  // MEASURED on a live serve before the fix (scripts/li6-extension-surface-probe.ts):
  //   no _meta            -> 9 extensions incl. summon, Extension Manager, scheduler
  //   enabledExtensions:[] -> 1 extension: developer
  //   enabledExtensions:[analyze] -> 2: analyze, developer
  // The third arm is what proves the field is read rather than coincidentally
  // narrow, and these tests encode that contract.

  it("always sends _meta.enabledExtensions, because ABSENT is the dangerous value", async () => {
    const peer = new FakePeer();
    autoHandshake(peer);
    const client = makeClient(peer);
    await client.connect();
    await client.newSession("/tmp/x");

    const sent = peer.lastOf("session/new")!;
    const meta = (sent.params as any)._meta;
    // Not merely "some meta": the key must be present, because goose keys off
    // presence. `undefined` and `null` both take the host-config branch.
    expect(meta).toBeDefined();
    expect(meta.enabledExtensions).toBeDefined();
    expect(meta.enabledExtensions).not.toBeNull();
  });

  it("defaults to developer, analyze, todo, summon and chatrecall -- developer named explicitly", async () => {
    // Updated 2026-12-18 (bead pigeon-o2p2): matches config.yaml / honk launch
    // on goose 1.60+ (subagent policy in patched goose scopes `summon`;
    // `chatrecall` is read-only; `skills` was removed upstream in goose 1.60).
    // developer is still REQUESTED explicitly rather than assumed from the
    // serve's floor, so a config.yaml with developer disabled cannot produce a
    // shell-less session.
    const peer = new FakePeer();
    autoHandshake(peer);
    const client = makeClient(peer);
    await client.connect();
    await client.newSession("/tmp/x");

    expect(((peer.lastOf("session/new")!.params as any)._meta).enabledExtensions).toEqual([
      { type: "platform", name: "developer" },
      { type: "platform", name: "analyze" },
      { type: "platform", name: "todo" },
      { type: "platform", name: "summon" },
      { type: "platform", name: "chatrecall" },
    ]);
  });

  it("passes a caller's explicit set through unchanged", async () => {
    const peer = new FakePeer();
    autoHandshake(peer, ["developer", "analyze"]);
    const client = makeClient(peer, {
      sessionExtensions: [{ type: "platform", name: "analyze" }],
    });
    await client.connect();
    await client.newSession("/tmp/x");

    expect(((peer.lastOf("session/new")!.params as any)._meta).enabledExtensions).toEqual([
      { type: "platform", name: "analyze" },
    ]);
  });

  it("rejects a session that loaded an extension nobody asked for", async () => {
    // The request is a request. This is the check that it was honoured --
    // without it, a serve on a different version, or one started with
    // --with-builtin scheduler, silently widens the session and nothing fails.
    const peer = new FakePeer();
    autoHandshake(peer, [...DEFAULT_LOADED, "scheduler"]);
    const client = makeClient(peer);
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/scheduler/);
  });

  it("names every surplus extension, not just the first", async () => {
    const peer = new FakePeer();
    autoHandshake(peer, [...DEFAULT_LOADED, "scheduler", "code_execution"]);
    const client = makeClient(peer);
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/scheduler.*code_execution|code_execution.*scheduler/);
  });

  it("matches goose's DISPLAY names against requested config keys", async () => {
    // extensionResults says "Extension Manager"; config and the wire say
    // "extensionmanager". MEASURED -- arm A of the live probe returned
    // exactly that string. A naive set comparison would both miss this
    // extension as surplus AND throw spuriously when a caller legitimately
    // asks for it, so normalisation is load-bearing in both directions.
    const peer = new FakePeer();
    autoHandshake(peer, [...DEFAULT_LOADED, "Extension Manager"]);
    const client = makeClient(peer);
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/Extension Manager/);
  });

  it("accepts a requested extension reported under its display name", async () => {
    const peer = new FakePeer();
    autoHandshake(peer, ["developer", "Extension Manager"]);
    const client = makeClient(peer, {
      sessionExtensions: [{ type: "builtin", name: "extensionmanager" }],
    });
    await client.connect();

    // Asked for, so allowed -- the check is "unrequested", not "dangerous".
    await expect(client.newSession("/tmp/x")).resolves.toBe("sess-1");
  });

  it("treats a surplus extension that FAILED to load as surplus anyway", async () => {
    // It was attempted. Whether it happened to fail this time says nothing
    // about the next serve restart.
    const peer = new FakePeer();
    autoHandshake(peer, DEFAULT_LOADED, [{ name: "scheduler", success: false, error: "boom" }]);
    const client = makeClient(peer);
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/scheduler/);
  });

  it("refuses a session it cannot verify at all", async () => {
    // No extensionResults -> the response cannot answer the question. A serve
    // that does not report is not thereby trustworthy; failing closed here is
    // the difference between "verified narrow" and "assumed narrow".
    const peer = new FakePeer();
    peer.onRequest = (msg, p) => {
      if (msg.method === "initialize") p.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") p.reply(msg.id, { sessionId: "sess-1" });
    };
    const client = makeClient(peer);
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/could not be verified|extensionResults/i);
  });

  it("allows the floor itself through when nothing more is requested", async () => {
    const peer = new FakePeer();
    autoHandshake(peer, ["developer"]);
    const client = makeClient(peer, { sessionExtensions: [] });
    await client.connect();
    await expect(client.newSession("/tmp/x")).resolves.toBe("sess-1");
  });

  it("honours a serveFloor the operator has widened via --with-builtin", async () => {
    // The floor is set by the serve's systemd unit, in another repo. The
    // client cannot see those flags; it can only be TOLD what to expect. If
    // the two disagree the session is refused, which is the loud failure that
    // cross-repo drift otherwise does not get.
    const peer = new FakePeer();
    autoHandshake(peer, ["github"]);
    const client = makeClient(peer, { serveFloor: ["github"], sessionExtensions: [] });
    await client.connect();
    await expect(client.newSession("/tmp/x")).resolves.toBe("sess-1");
  });

  it("pins the wire shape, so widening it is a deliberate act", () => {
    // Mirrors the ALLOWED_ACP_METHODS pin. If this fails someone changed what
    // every goose session is allowed to load, and that is a human decision.
    expect(DEFAULT_SESSION_EXTENSIONS).toEqual([
      { type: "platform", name: "developer" },
      { type: "platform", name: "analyze" },
      { type: "platform", name: "todo" },
      { type: "platform", name: "summon" },
      { type: "platform", name: "chatrecall" },
    ]);
    expect(DEFAULT_OPTIONAL_EXTENSIONS).toEqual([]);
    expect(DEFAULT_SERVE_FLOOR).toEqual(["developer"]);
  });

  it("tolerates missing extensions listed in optionalExtensions", async () => {
    const peer = new FakePeer();
    autoHandshake(peer, DEFAULT_LOADED);
    const client = makeClient(peer, {
      sessionExtensions: [...DEFAULT_SESSION_EXTENSIONS, { type: "platform", name: "skills" }],
      optionalExtensions: ["skills"],
    });
    await client.connect();

    await expect(client.newSession("/tmp/x")).resolves.toBe("sess-1");
  });

  it("refuses a missing extension when optionalExtensions is empty", async () => {
    const peer = new FakePeer();
    autoHandshake(peer, DEFAULT_LOADED);
    const client = makeClient(peer, {
      sessionExtensions: [...DEFAULT_SESSION_EXTENSIONS, { type: "platform", name: "skills" }],
      optionalExtensions: [],
    });
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/missing.*skills/i);
  });

  it("refuses a session MISSING a requested extension -- the shell-less session", async () => {
    // goose skips its default developer when config.yaml says enabled:false.
    // A session with analyze/todo/summon/chatrecall but no shell is
    // accepted-then-dead: it handshakes fine and fails on the first real command.
    const peer = new FakePeer();
    autoHandshake(peer, ["analyze", "chatrecall", "summon", "todo"]);
    const client = makeClient(peer);
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/missing.*developer/i);
  });

  it("refuses a session missing summon or chatrecall", async () => {
    const peer = new FakePeer();
    autoHandshake(peer, ["developer", "analyze", "todo"]);
    const client = makeClient(peer);
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/summon.*chatrecall|chatrecall.*summon/i);
  });

  it("refuses a session where an optional extension reported success:false", async () => {
    // Missing from extensionResults is tolerated for optional extensions, but a
    // reported failure is not: if the serve attempted to load it and failed, that
    // is still a bad state.
    const peer = new FakePeer();
    autoHandshake(peer, DEFAULT_LOADED, [
      { name: "skills", success: false, error: "failed to load skills" },
    ]);
    const client = makeClient(peer, {
      sessionExtensions: [...DEFAULT_SESSION_EXTENSIONS, { type: "platform", name: "skills" }],
      optionalExtensions: ["skills"],
    });
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/skills/);
  });

  it("refuses a session missing a FLOOR extension it was told to expect", async () => {
    const peer = new FakePeer();
    autoHandshake(peer, ["developer"]);
    const client = makeClient(peer, { serveFloor: ["developer", "github"], sessionExtensions: [] });
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/missing.*github/i);
  });

  it("refuses a session where a requested extension reported success:false", async () => {
    // Reported, but did not load. For the floor that is the same dead session
    // as not reported at all.
    const peer = new FakePeer();
    autoHandshake(peer, ["analyze", "chatrecall", "summon", "todo"], [
      { name: "developer", success: false, error: "boom" },
    ]);
    const client = makeClient(peer);
    await client.connect();

    await expect(client.newSession("/tmp/x")).rejects.toThrow(/developer/);
  });

  it("names surplus and missing together in one refusal", async () => {
    const peer = new FakePeer();
    autoHandshake(peer, ["developer", "analyze", "summon", "chatrecall", "scheduler"]);
    const client = makeClient(peer);
    await client.connect();

    const err = await client.newSession("/tmp/x").catch((e: Error) => e);
    expect(String(err)).toMatch(/scheduler/);
    expect(String(err)).toMatch(/todo/);
  });

  describe("honk relay integration (Task B1)", () => {
    it("records isHonk = true when initialize response carries _meta.honk", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: {},
            _meta: { honk: { protocol: 1, version: "0.1.0" } },
          });
        }
      };
      const client = makeClient(peer);
      expect(client.isHonk).toBe(false);
      await client.connect();
      expect(client.isHonk).toBe(true);
    });

    it("records isHonk = false when initialize response has no _meta.honk", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();
      expect(client.isHonk).toBe(false);
    });

    it("does not send _meta on bare goose session/prompt params even when clientReqId is provided", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();
      expect(client.isHonk).toBe(false);

      const p = client.prompt("sess-1", "do work", { clientReqId: "cmd-456" });
      const req = peer.lastOf("session/prompt")!;
      expect(req.params).toEqual({
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "do work" }],
      });
      expect((req.params as Record<string, unknown>)._meta).toBeUndefined();
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("sends client_req_id in _meta.honk on session/prompt params when isHonk is true and clientReqId is provided", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: {},
            _meta: { honk: { protocol: 1, version: "0.1.0" } },
          });
        }
      };
      const client = makeClient(peer);
      await client.connect();
      expect(client.isHonk).toBe(true);

      const p = client.prompt("sess-1", "do work", { clientReqId: "cmd-456" });
      const req = peer.lastOf("session/prompt")!;
      expect(req.params).toEqual({
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "do work" }],
        _meta: { honk: { client_req_id: "cmd-456" } },
      });
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("does not send _meta.honk on session/prompt params when clientReqId is omitted", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "do work");
      const req = peer.lastOf("session/prompt")!;
      expect(req.params).toEqual({
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "do work" }],
      });
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("prefers _meta.honk.text on prompt reply when present", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "do work", { clientReqId: "cmd-789" });
      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, {
        stopReason: "end_turn",
        usage: { totalTokens: 50 },
        _meta: { honk: { text: "authoritative honk text" } },
      });
      const receipt = await p;
      expect(receipt).toEqual({
        kind: "receipt",
        stopReason: "end_turn",
        usage: { totalTokens: 50 },
        text: "authoritative honk text",
      });
    });

    it("leaves receipt text undefined when _meta.honk.text is absent", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "do work");
      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, {
        stopReason: "end_turn",
        usage: { totalTokens: 10 },
      });
      const receipt = await p;
      expect(receipt).toEqual({
        kind: "receipt",
        stopReason: "end_turn",
        usage: { totalTokens: 10 },
      });
      expect((receipt as { text?: string }).text).toBeUndefined();
    });

    it("parses _meta.honk.reason on cancelled prompt reply when present", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "do work", { clientReqId: "cmd-789" });
      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, {
        stopReason: "cancelled",
        _meta: { honk: { reason: "not_delivered" } },
      });
      const receipt = await p;
      expect(receipt).toEqual({
        kind: "receipt",
        stopReason: "cancelled",
        honkReason: "not_delivered",
      });
    });

    it("extracts cancelReason from _meta.honk.cancel_reason and sends _meta.honk.reason on honk cancel", async () => {
      const peer = new FakePeer();
      let promptId: unknown;
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: {},
            _meta: { honk: { protocol: 1, version: "0.1.0" } },
          });
        } else if (msg.method === "session/prompt") {
          promptId = msg.id;
        }
      };
      const client = makeClient(peer);
      await client.connect();
      const p = client.prompt("ses-1", "hello");
      await new Promise((r) => setTimeout(r, 10));
      client.cancel("ses-1", "pigeon /kill");
      expect(peer.sent).toContainEqual({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "ses-1", _meta: { honk: { reason: "pigeon /kill" } } },
      });
      peer.reply(promptId, {
        stopReason: "cancelled",
        _meta: { honk: { cancel_reason: "pigeon /kill" } },
      });
      const receipt = await p;
      expect(receipt).toEqual({
        kind: "receipt",
        stopReason: "cancelled",
        cancelReason: "pigeon /kill",
      });
    });

    it("omits _meta.honk.reason on cancel against bare goose", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();
      client.cancel("ses-bare", "pigeon /kill");
      expect(peer.sent[peer.sent.length - 1]).toEqual({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "ses-bare" },
      });
    });

    it("records features and supportsResumeOnly = true when initialize response carries _meta.honk.features containing 'resume_only'", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: {},
            _meta: { honk: { protocol: 1, version: "0.1.0", features: ["resume_only"] } },
          });
        }
      };
      const client = makeClient(peer);
      expect(client.supportsResumeOnly).toBe(false);
      await client.connect();
      expect(client.isHonk).toBe(true);
      expect(client.supportsResumeOnly).toBe(true);
      expect(client.features).toContain("resume_only");
    });

    it("supportsResumeOnly = false when _meta.honk.features is absent or does not include resume_only", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: {},
            _meta: { honk: { protocol: 1, version: "0.1.0" } },
          });
        }
      };
      const client = makeClient(peer);
      await client.connect();
      expect(client.isHonk).toBe(true);
      expect(client.supportsResumeOnly).toBe(false);
    });

    it("sends resume_only: true in _meta.honk on session/prompt params when resumeOnly is true", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: {},
            _meta: { honk: { protocol: 1, version: "0.1.0", features: ["resume_only"] } },
          });
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "recover me", { clientReqId: "cmd-rec-1", resumeOnly: true });
      const req = peer.lastOf("session/prompt")!;
      expect(req.params).toEqual({
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "recover me" }],
        _meta: {
          honk: {
            client_req_id: "cmd-rec-1",
            resume_only: true,
          },
        },
      });
      peer.reply(req.id, { stopReason: "end_turn", _meta: { honk: { text: "recovered text" } } });
      const outcome = await p;
      expect(outcome).toEqual({
        kind: "receipt",
        stopReason: "end_turn",
        text: "recovered text",
      });
    });

    it("does not send resume_only in _meta.honk when resumeOnly is omitted or false", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: {},
            _meta: { honk: { protocol: 1, version: "0.1.0", features: ["resume_only"] } },
          });
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "normal turn", { clientReqId: "cmd-norm-1" });
      const req = peer.lastOf("session/prompt")!;
      expect(req.params).toEqual({
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "normal turn" }],
        _meta: {
          honk: {
            client_req_id: "cmd-norm-1",
          },
        },
      });
      expect(((req.params as Record<string, unknown>)._meta as any).honk.resume_only).toBeUndefined();
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("returns outcome { kind: 'unknown-request' } when session/prompt errors with code -32004", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: {},
            _meta: { honk: { protocol: 1, version: "0.1.0", features: ["resume_only"] } },
          });
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "recover me", { clientReqId: "cmd-unknown", resumeOnly: true });
      const req = peer.lastOf("session/prompt")!;
      peer.emit({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32004,
          message: "unknown client_req_id; resume_only prompt not started",
        },
      });

      const outcome = await p;
      expect(outcome).toEqual({
        kind: "unknown-request",
      });
    });

    it("throws GooseTurnFailedError when session/prompt errors with code -32603 and data.reason turn_failed", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "test prompt");
      const req = peer.lastOf("session/prompt")!;
      peer.emit({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32603,
          message: "provider failed: 429 rate limit exceeded",
          data: { reason: "turn_failed" },
        },
      });

      await expect(p).rejects.toThrow(GooseTurnFailedError);
      const err = await p.catch((e) => e);
      expect(err).toBeInstanceOf(GooseTurnFailedError);
      expect(err.code).toBe(-32603);
      expect(err.errorMessage).toBe("provider failed: 429 rate limit exceeded");
      expect(err.errorKind).toBe("goose-turn-failed");
    });

    it("throws GooseTurnFailedError for auth failures with code -32000 and data.reason turn_failed", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "test prompt");
      const req = peer.lastOf("session/prompt")!;
      peer.emit({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32000,
          message: "authentication failed",
          data: { reason: "turn_failed" },
        },
      });

      await expect(p).rejects.toThrow(GooseTurnFailedError);
      const err = await p.catch((e) => e);
      expect(err.code).toBe(-32000);
      expect(err.errorMessage).toBe("authentication failed");
      expect(err.errorKind).toBe("goose-turn-failed");
    });

    it("surfaces data.kind and data.message on GooseTurnFailedError when present", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "test prompt");
      const req = peer.lastOf("session/prompt")!;
      peer.emit({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32603,
          message: "fallback provider error",
          data: {
            reason: "turn_failed",
            kind: "turn_failed_network",
            message: "Connection closed by peer",
          },
        },
      });

      const err = await p.catch((e) => e);
      expect(err).toBeInstanceOf(GooseTurnFailedError);
      expect(err.errorMessage).toBe("Connection closed by peer");
      expect(err.errorKind).toBe("turn_failed_network");
    });

    it("throws standard GooseProtocolError when session/prompt errors with -32603 without turn_failed reason", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "test prompt");
      const req = peer.lastOf("session/prompt")!;
      peer.emit({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32603,
          message: "Internal transport error",
        },
      });

      await expect(p).rejects.toThrow(GooseProtocolError);
      const err = await p.catch((e) => e);
      expect(err).not.toBeInstanceOf(GooseTurnFailedError);
      expect(err.code).toBe(-32603);
    });
  });

  describe("honkd viewer and run ownership tracking (bead 555.16)", () => {
    it("initialize carries _meta.honk on connect and ping", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: {},
            _meta: { honk: { protocol: 1 } },
          });
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const connectInit = peer.sent.find((m) => m.method === "initialize")!;
      expect(connectInit.params).toEqual({
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        _meta: { honk: {} },
      });

      await client.ping();
      const pingInit = peer.sent.filter((m) => m.method === "initialize")[1]!;
      expect(pingInit.params).toEqual({
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        _meta: { honk: {} },
      });
    });

    it("untracked session reports state unknown, ownership unknown, and activeRunId undefined", () => {
      const peer = new FakePeer();
      const client = makeClient(peer);
      expect(client.runState("sess-none")).toBe("unknown");
      expect(client.runOwnership("sess-none")).toBe("unknown");
      expect(client.activeRunId("sess-none")).toBeUndefined();
    });

    it("own run (echo ours then activeRunId)", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        onRunStateChange: (sessionId, state) => {
          stateChanges.push({ sessionId, ...state });
        },
      });
      await client.connect();

      // Start prompt with our clientReqId
      const p = client.prompt("sess-1", "hello", { clientReqId: "crid-own" });

      // 1. Honkd sends synthesized echo for our prompt
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-own",
            content: { type: "text", text: "hello" },
            _meta: { honk: { source: { client_req_id: "crid-own" } } },
          },
        },
      });
      // Echo alone did not change state to running
      expect(client.runState("sess-1")).toBe("unknown");

      // 2. Active run id arrives
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_own_1" } },
          },
        },
      });

      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_own_1");
      expect(client.runOwnership("sess-1")).toBe("own");
      expect(stateChanges).toEqual([
        { sessionId: "sess-1", state: "running", runId: "run_own_1", ownership: "own" },
      ]);

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("echo after run start upgrades pending→own", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        onRunStateChange: (sessionId, state) => {
          stateChanges.push({ sessionId, ...state });
        },
      });
      await client.connect();

      const p = client.prompt("sess-1", "hello", { clientReqId: "crid-delay" });

      // Active run id arrives FIRST (delayed echo)
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_delay_1" } },
          },
        },
      });

      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_delay_1");
      expect(client.runOwnership("sess-1")).toBe("pending");

      // Echo arrives AFTER run start
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-delay",
            content: { type: "text", text: "hello" },
            _meta: { honk: { source: { client_req_id: "crid-delay" } } },
          },
        },
      });

      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_delay_1");
      expect(client.runOwnership("sess-1")).toBe("own");
      expect(stateChanges).toEqual([
        { sessionId: "sess-1", state: "running", runId: "run_delay_1", ownership: "pending" },
        { sessionId: "sess-1", state: "running", runId: "run_delay_1", ownership: "own" },
      ]);

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("foreign echo → foreign", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "hello", { clientReqId: "crid-mine" });

      // Foreign echo arrives before run start
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-other",
            content: { type: "text", text: "other prompt" },
            _meta: { honk: { source: { client_req_id: "crid-other" } } },
          },
        },
      });

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_foreign_1" } },
          },
        },
      });

      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_foreign_1");
      expect(client.runOwnership("sess-1")).toBe("foreign");

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("no echo with our prompt outstanding → pending", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const p = client.prompt("sess-1", "hello", { clientReqId: "crid-pending" });

      // No echo arrives, activeRunId arrives
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_pend_1" } },
          },
        },
      });

      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_pend_1");
      expect(client.runOwnership("sess-1")).toBe("pending");

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("no prompt outstanding → foreign", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer);
      await client.connect();

      // No prompt issued by us
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_unsolicited" } },
          },
        },
      });

      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_unsolicited");
      expect(client.runOwnership("sess-1")).toBe("foreign");
    });

    it("repeated same activeRunId keeps ownership", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const changes: number[] = [];
      const client = makeClient(peer, {
        onRunStateChange: () => {
          changes.push(Date.now());
        },
      });
      await client.connect();

      const p = client.prompt("sess-1", "hello", { clientReqId: "crid-repeat" });

      // Run starts with no echo -> pending
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_rep_1" } },
          },
        },
      });

      expect(client.runOwnership("sess-1")).toBe("pending");
      expect(changes.length).toBe(1);

      // Repeat activeRunId frame
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_rep_1" } },
          },
        },
      });

      expect(client.runOwnership("sess-1")).toBe("pending");
      expect(changes.length).toBe(1); // No new change event emitted

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("activeRunId null clears run id and ownership (regression for the ignored-null bug)", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        onRunStateChange: (sessionId, state) => {
          stateChanges.push({ sessionId, ...state });
        },
      });
      await client.connect();

      // Start run
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_null_test" } },
          },
        },
      });

      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_null_test");

      // activeRunId: null arrives
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: null } },
          },
        },
      });

      expect(client.runState("sess-1")).toBe("idle");
      expect(client.activeRunId("sess-1")).toBeUndefined();
      expect(client.runOwnership("sess-1")).toBe("unknown");
      expect(stateChanges).toEqual([
        { sessionId: "sess-1", state: "running", runId: "run_null_test", ownership: "foreign" },
        { sessionId: "sess-1", state: "idle", runId: undefined, ownership: "unknown" },
      ]);
    });

    it("busy → foreign with run id", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        onRunStateChange: (sessionId, state) => {
          stateChanges.push({ sessionId, ...state });
        },
      });
      await client.connect();

      const p = client.prompt("sess-1", "try it");
      const req = peer.lastOf("session/prompt")!;
      peer.replyError(req.id, -32603, "internal error", "session already has active run `run_from_busy`");

      const res = await p;
      expect(res).toEqual({ kind: "busy", runId: "run_from_busy" });
      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_from_busy");
      expect(client.runOwnership("sess-1")).toBe("foreign");
      expect(stateChanges).toEqual([
        { sessionId: "sess-1", state: "running", runId: "run_from_busy", ownership: "foreign" },
      ]);
    });

    it("busy does not downgrade if already running r as own", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer);
      await client.connect();

      // First prompt runs as own
      const p1 = client.prompt("sess-1", "first", { clientReqId: "crid-own" });
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-own",
            content: { type: "text", text: "first" },
            _meta: { honk: { source: { client_req_id: "crid-own" } } },
          },
        },
      });
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_own_busy" } },
          },
        },
      });
      expect(client.runOwnership("sess-1")).toBe("own");

      // Concurrent prompt gets busy naming the same run
      const p2 = client.prompt("sess-1", "second");
      const req2 = peer.sent.filter((m) => m.method === "session/prompt")[1]!;
      peer.replyError(req2.id, -32603, "internal error", "session already has active run `run_own_busy`");
      await p2;

      // Ownership should NOT have downgraded to foreign
      expect(client.runOwnership("sess-1")).toBe("own");
      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_own_busy");

      const req1 = peer.sent.filter((m) => m.method === "session/prompt")[0]!;
      peer.reply(req1.id, { stopReason: "end_turn" });
      await p1;
    });

    it("honk receipt does not reset a run that started (next parked prompt's echo+run arriving before our reply)", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer);
      await client.connect();

      const p1 = client.prompt("sess-1", "prompt 1", { clientReqId: "crid-1" });
      const req1 = peer.lastOf("session/prompt")!;

      // Next parked prompt's echo + activeRunId arrives BEFORE prompt 1's reply
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-parked",
            content: { type: "text", text: "prompt 2" },
            _meta: { honk: { source: { client_req_id: "crid-parked" } } },
          },
        },
      });
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_parked_2" } },
          },
        },
      });

      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_parked_2");
      expect(client.runOwnership("sess-1")).toBe("foreign");

      // Now prompt 1's reply arrives with receipt
      peer.reply(req1.id, { stopReason: "end_turn" });
      await p1;

      // For a honk peer, receipt must NOT reset run state!
      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_parked_2");
      expect(client.runOwnership("sess-1")).toBe("foreign");
    });

    it("bare-goose (no _meta.honk in initialize response) run during our prompt → own, receipt → idle", async () => {
      const peer = new FakePeer();
      autoHandshake(peer);
      const client = makeClient(peer);
      await client.connect();
      expect(client.isHonk).toBe(false);

      const p = client.prompt("sess-1", "prompt bare");

      // activeRunId arrives during our prompt (no echo exists in bare goose)
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_bare_1" } },
          },
        },
      });

      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_bare_1");
      expect(client.runOwnership("sess-1")).toBe("own");

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;

      // Bare goose: receipt resets state to idle, runId undefined, ownership unknown
      expect(client.runState("sess-1")).toBe("idle");
      expect(client.activeRunId("sess-1")).toBeUndefined();
      expect(client.runOwnership("sess-1")).toBe("unknown");
    });

    it("replay between _honk/reset and _honk/replay_done is not forwarded to onSessionUpdate and leaves state unknown", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const updates1: unknown[] = [];
      const updates2: unknown[] = [];
      const stateChanges: Array<Record<string, unknown>> = [];

      const client = makeClient(peer, {
        onSessionUpdate: (sessionId, update) => {
          if (sessionId === "sess-1") updates1.push(update);
          if (sessionId === "sess-2") updates2.push(update);
        },
        onRunStateChange: (sessionId, state) => {
          stateChanges.push({ sessionId, ...state });
        },
      });
      await client.connect();

      // _honk/reset for sess-1
      peer.emit({
        jsonrpc: "2.0",
        method: "_honk/reset",
        params: { sessionId: "sess-1" },
      });

      // Frames during replay for sess-1
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_old_history" } },
          },
        },
      });
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: { sessionUpdate: "agent_message_chunk", text: "old history" },
        },
      });

      // sess-2 frame (unaffected)
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-2",
          update: { sessionUpdate: "agent_message_chunk", text: "live for sess-2" },
        },
      });

      expect(updates1).toEqual([]);
      expect(updates2.length).toBe(1);
      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_old_history");

      // _honk/replay_done for sess-1
      peer.emit({
        jsonrpc: "2.0",
        method: "_honk/replay_done",
        params: { sessionId: "sess-1" },
      });

      expect(client.runState("sess-1")).toBe("running");
      expect(stateChanges).toEqual([
        { sessionId: "sess-1", state: "running", runId: "run_old_history", ownership: "foreign" },
      ]);

      // After replay_done, new live frames for sess-1 ARE forwarded
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: { sessionUpdate: "agent_message_chunk", text: "live chunk" },
        },
      });
      expect(updates1.length).toBe(1);
    });

    it("steer_unconsumed callback fires on _honk/steer_unconsumed notification", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const unconsumed: Array<{ sessionId: string; messageId: string }> = [];
      const client = makeClient(peer, {
        onSteerUnconsumed: (sessionId, messageId) => {
          unconsumed.push({ sessionId, messageId });
        },
      });
      await client.connect();

      peer.emit({
        jsonrpc: "2.0",
        method: "_honk/steer_unconsumed",
        params: { sessionId: "sess-1", messageId: "steer-msg-42" },
      });

      expect(unconsumed).toEqual([
        { sessionId: "sess-1", messageId: "steer-msg-42" },
      ]);
    });

    it("reconnect/close resets to unknown and DisconnectedDuringTurn still names the run id", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        onRunStateChange: (sessionId, state) => {
          stateChanges.push({ sessionId, ...state });
        },
      });
      await client.connect();

      const p = client.prompt("sess-1", "in flight turn");
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_disconnect_test" } },
          },
        },
      });
      expect(client.activeRunId("sess-1")).toBe("run_disconnect_test");

      // Socket drops
      peer.drop();

      await expect(p).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(DisconnectedDuringTurn);
        const dt = err as DisconnectedDuringTurn;
        expect(dt.sessionId).toBe("sess-1");
        expect(dt.runId).toBe("run_disconnect_test");
        return true;
      });

      // After drop, state is reset to unknown
      expect(client.runState("sess-1")).toBe("unknown");
      expect(client.activeRunId("sess-1")).toBeUndefined();
      expect(client.runOwnership("sess-1")).toBe("unknown");
      expect(stateChanges).toContainEqual({
        sessionId: "sess-1",
        state: "unknown",
        runId: undefined,
        ownership: "unknown",
      });
    });

    it("a throwing onRunStateChange does not break frame handling", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer, {
        onRunStateChange: () => {
          throw new Error("subscriber exploded");
        },
      });
      await client.connect();

      // Delivering a frame that triggers onRunStateChange does NOT throw
      expect(() => {
        peer.emit({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-1",
            update: {
              sessionUpdate: "session_info_update",
              _meta: { goose: { activeRunId: "run_throw_test" } },
            },
          },
        });
      }).not.toThrow();

      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_throw_test");
    });

    it("honk prompt without clientReqId mints crid, sends it, and matches echo to own", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer);
      await client.connect();
      expect(client.isHonk).toBe(true);

      const p = client.prompt("sess-1", "auto crid prompt");
      const req = peer.lastOf("session/prompt")!;
      const mintedCrid = (req.params as any)?._meta?.honk?.client_req_id;
      expect(typeof mintedCrid).toBe("string");
      expect(mintedCrid).toMatch(/^pigeon-[0-9a-f-]+/);

      // Honkd echoes the minted crid
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: `synth_${mintedCrid}`,
            content: { type: "text", text: "auto crid prompt" },
            _meta: { honk: { source: { client_req_id: mintedCrid } } },
          },
        },
      });

      // activeRunId arrives
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_minted_1" } },
          },
        },
      });

      expect(client.runOwnership("sess-1")).toBe("own");
      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_minted_1");

      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });

    it("socket close during replay notifies onRunStateChange to unknown if previously non-unknown", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        onRunStateChange: (sessionId, state) => {
          stateChanges.push({ sessionId, ...state });
        },
      });
      await client.connect();

      // Session starts running (subscriber notified of running state)
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_replay_test" } },
          },
        },
      });
      expect(client.runState("sess-1")).toBe("running");
      expect(stateChanges).toEqual([
        { sessionId: "sess-1", state: "running", runId: "run_replay_test", ownership: "foreign" },
      ]);

      // _honk/reset arrives (enters replay, resets track without notifying)
      peer.emit({
        jsonrpc: "2.0",
        method: "_honk/reset",
        params: { sessionId: "sess-1" },
      });

      // Socket drops mid-replay!
      peer.drop();

      // Subscriber must be notified that sess-1 is unknown!
      expect(stateChanges).toContainEqual({
        sessionId: "sess-1",
        state: "unknown",
        runId: undefined,
        ownership: "unknown",
      });
      expect(client.runState("sess-1")).toBe("unknown");
    });

    it("throwing onTurnLost in onClose does not prevent other rejections or track reset", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const client = makeClient(peer, {
        onTurnLost: () => {
          throw new Error("onTurnLost crashed");
        },
      });
      await client.connect();

      const p1 = client.prompt("sess-1", "prompt 1");
      const p2 = client.prompt("sess-2", "prompt 2");

      // Drop socket
      peer.drop();

      // Both promises must still reject
      await expect(p1).rejects.toBeInstanceOf(DisconnectedDuringTurn);
      await expect(p2).rejects.toBeInstanceOf(DisconnectedDuringTurn);

      // Tracks must still be reset
      expect(client.runState("sess-1")).toBe("unknown");
      expect(client.runState("sess-2")).toBe("unknown");
    });

    it("pending ownership downgrades to foreign when our prompt fails with non-busy error", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        onRunStateChange: (sessionId, state) => {
          stateChanges.push({ sessionId, ...state });
        },
      });
      await client.connect();

      const p = client.prompt("sess-1", "failing prompt", { clientReqId: "crid-fail" });

      // Run starts before echo -> pending
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_pending_then_fail" } },
          },
        },
      });
      expect(client.runOwnership("sess-1")).toBe("pending");

      // Server returns error (not busy)
      const req = peer.lastOf("session/prompt")!;
      peer.replyError(req.id, -32603, "internal server error");

      await expect(p).rejects.toThrow(/internal server error/);

      // Ownership should downgrade to foreign because our prompt is no longer outstanding!
      expect(client.runOwnership("sess-1")).toBe("foreign");
      expect(client.runState("sess-1")).toBe("running");
      expect(client.activeRunId("sess-1")).toBe("run_pending_then_fail");
      expect(stateChanges).toEqual([
        { sessionId: "sess-1", state: "running", runId: "run_pending_then_fail", ownership: "pending" },
        { sessionId: "sess-1", state: "running", runId: "run_pending_then_fail", ownership: "foreign" },
      ]);
    });

    it("steer 'no active run' result leaves runState idle and ownership unknown", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        onRunStateChange: (sessionId, state) => {
          stateChanges.push({ sessionId, ...state });
        },
      });
      await client.connect();

      // Session is running
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_steer_target" } },
          },
        },
      });
      expect(client.runState("sess-1")).toBe("running");

      // Steer gets no-active-run error
      const steerPromise = client.steer("sess-1", "run_steer_target", "more instructions");
      const req = peer.lastOf("_goose/unstable/session/steer")!;
      peer.replyError(req.id, -32602, "invalid params", "no active run to steer");

      const res = await steerPromise;
      expect(res).toEqual({ kind: "no-active-run" });

      expect(client.runState("sess-1")).toBe("idle");
      expect(client.activeRunId("sess-1")).toBeUndefined();
      expect(client.runOwnership("sess-1")).toBe("unknown");
      expect(stateChanges).toContainEqual({
        sessionId: "sess-1",
        state: "idle",
        runId: undefined,
        ownership: "unknown",
      });
    });

    it("running+pending with foreign echo downgrades ownership to foreign", async () => {
      const peer = new FakePeer();
      peer.onRequest = (msg, p) => {
        if (msg.method === "initialize") {
          p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
        }
      };
      const stateChanges: Array<Record<string, unknown>> = [];
      const client = makeClient(peer, {
        onRunStateChange: (sessionId, state) => {
          stateChanges.push({ sessionId, ...state });
        },
      });
      await client.connect();

      const p = client.prompt("sess-1", "mine", { clientReqId: "crid-mine" });

      // Run starts before echo -> pending
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { goose: { activeRunId: "run_pend_foreign_echo" } },
          },
        },
      });
      expect(client.runOwnership("sess-1")).toBe("pending");

      // Echo arrives with a foreign crid
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "synth_crid-other-echo",
            content: { type: "text", text: "other prompt" },
            _meta: { honk: { source: { client_req_id: "crid-other-echo" } } },
          },
        },
      });

      expect(client.runOwnership("sess-1")).toBe("foreign");
      expect(client.runState("sess-1")).toBe("running");
      expect(stateChanges).toEqual([
        { sessionId: "sess-1", state: "running", runId: "run_pend_foreign_echo", ownership: "pending" },
        { sessionId: "sess-1", state: "running", runId: "run_pend_foreign_echo", ownership: "foreign" },
      ]);

      const req = peer.lastOf("session/prompt")!;
      peer.reply(req.id, { stopReason: "end_turn" });
      await p;
    });
  });
});



describe("bead eng-agent-platform-555.26: session/load replay recovers run ownership on reattach", () => {
  function honkPeer(): FakePeer {
    const peer = new FakePeer();
    peer.onRequest = (msg, p) => {
      if (msg.method === "initialize") {
        p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
      }
    };
    return peer;
  }
  const echo = (crid: string | undefined, sessionId = "sess-1") => ({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: crid ? `synth_${crid}` : "synth_17",
        content: { type: "text", text: "hi" },
        ...(crid ? { _meta: { honk: { source: { client_req_id: crid } } } } : {}),
      },
    },
  });
  const runStart = (runId: string | null, sessionId = "sess-1") => ({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "session_info_update", _meta: { goose: { activeRunId: runId } } },
    },
  });
  const reset = { jsonrpc: "2.0", method: "_honk/reset", params: { sessionId: "sess-1" } };
  const replayDone = { jsonrpc: "2.0", method: "_honk/replay_done", params: { sessionId: "sess-1" } };

  it("sends session/load {sessionId} before session/prompt when reattaching to honkd", async () => {
    const peer = honkPeer();
    const client = makeClient(peer);
    await client.connect();

    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1", resumeOnly: true, reattach: true });
    const methods = peer.sent.map((m) => m.method).filter((m) => m !== "initialize");
    expect(methods).toEqual(["session/load", "session/prompt"]);
    expect(peer.lastOf("session/load")!.params).toEqual({ sessionId: "sess-1" });

    peer.reply(peer.lastOf("session/load")!.id, {});
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p;
  });

  it("never sends session/load to bare goose, where it would really reload the session", async () => {
    const peer = new FakePeer();
    autoHandshake(peer);
    const client = makeClient(peer);
    await client.connect();

    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1", reattach: true });
    expect(peer.countOf("session/load")).toBe(0);
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p;
  });

  it("does not send session/load on an ordinary (non-reattach) prompt", async () => {
    const peer = honkPeer();
    const client = makeClient(peer);
    await client.connect();

    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1" });
    expect(peer.countOf("session/load")).toBe(0);
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p;
  });

  it("replay naming our crid makes the run own; a pending permission re-offered after replay_done gets allow_once", async () => {
    const peer = honkPeer();
    const stateChanges: Array<Record<string, unknown>> = [];
    const client = makeClient(peer, {
      permissionPolicy: ownRunPolicy,
      onRunStateChange: (sessionId, state) => stateChanges.push({ sessionId, ...state }),
    });
    await client.connect();
    const base = peer.sent.length;
    // Script honkd's Attach: reset, log, load response, replay_done, pending requests.
    peer.onRequest = (msg, p) => {
      if (msg.method === "session/load") {
        p.emit(reset);
        p.emit(echo("crid-old-foreign"));
        p.emit(runStart("run_old"));
        p.emit(runStart(null));
        p.emit(echo("crid-1"));
        p.emit(runStart("run_ours"));
        p.reply(msg.id, {});
        p.emit(replayDone);
        p.emit({
          jsonrpc: "2.0",
          id: "perm-pending",
          method: "session/request_permission",
          params: { sessionId: "sess-1", options: MEASURED_GOOSE_PERMISSION_OPTIONS },
        });
      }
    };

    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1", resumeOnly: true, reattach: true });
    await Promise.resolve();

    expect(client.runOwnership("sess-1")).toBe("own");
    expect(client.activeRunId("sess-1")).toBe("run_ours");
    expect(stateChanges).toEqual([
      { sessionId: "sess-1", state: "running", runId: "run_ours", ownership: "own" },
    ]);
    const answer = peer.sent.slice(base).find((m) => m.id === "perm-pending");
    expect(answer!.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p;
  });

  it("run start then our echo in the replay (probe path) resolves pending to own", async () => {
    const peer = honkPeer();
    const client = makeClient(peer);
    await client.connect();
    peer.onRequest = (msg, p) => {
      if (msg.method === "session/load") {
        p.emit(reset);
        p.emit(runStart("run_ours"));
        p.emit(echo("crid-1"));
        p.reply(msg.id, {});
        p.emit(replayDone);
      }
    };
    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1", reattach: true });
    await Promise.resolve();
    expect(client.runOwnership("sess-1")).toBe("own");
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p;
  });

  it("our run followed by a foreign run with no run end between replays as foreign", async () => {
    const peer = honkPeer();
    const client = makeClient(peer, { permissionPolicy: ownRunPolicy });
    await client.connect();
    peer.onRequest = (msg, p) => {
      if (msg.method === "session/load") {
        p.emit(reset);
        p.emit(echo("crid-1"));
        p.emit(runStart("run_ours"));
        p.emit(echo("crid-foreign"));
        p.emit(runStart("run_foreign"));
        p.reply(msg.id, {});
        p.emit(replayDone);
      }
    };
    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1", reattach: true });
    await Promise.resolve();
    expect(client.runOwnership("sess-1")).toBe("foreign");
    expect(client.activeRunId("sess-1")).toBe("run_foreign");
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p;
  });

  it("a run started by a client with no crid is foreign, never pending or own", async () => {
    const peer = honkPeer();
    const client = makeClient(peer);
    await client.connect();
    peer.onRequest = (msg, p) => {
      if (msg.method === "session/load") {
        p.emit(reset);
        p.emit(echo(undefined));
        p.emit(runStart("run_anon"));
        p.reply(msg.id, {});
        p.emit(replayDone);
      }
    };
    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1", reattach: true });
    await Promise.resolve();
    expect(client.runOwnership("sess-1")).toBe("foreign");
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p;
  });

  it("a crid-less echo clears an earlier leftover echo of ours, so the next run is not wrongly own", async () => {
    const peer = honkPeer();
    const client = makeClient(peer);
    await client.connect();
    peer.onRequest = (msg, p) => {
      if (msg.method === "session/load") {
        p.emit(reset);
        p.emit(echo("crid-1"));
        p.emit(echo(undefined));
        p.emit(runStart("run_anon"));
        p.reply(msg.id, {});
        p.emit(replayDone);
      }
    };
    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1", reattach: true });
    await Promise.resolve();
    expect(client.runOwnership("sess-1")).toBe("foreign");
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p;
  });

  it("a crid-less echo while our run is pending resolves it to foreign", async () => {
    const peer = honkPeer();
    const client = makeClient(peer);
    await client.connect();
    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1" });
    peer.emit(runStart("run_x"));
    expect(client.runOwnership("sess-1")).toBe("pending");
    peer.emit(echo(undefined));
    expect(client.runOwnership("sess-1")).toBe("foreign");
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p;
  });

  it("a session/load error is logged and the resend still goes out; ownership stays unknown", async () => {
    const peer = honkPeer();
    const logs: Array<[string, unknown]> = [];
    const client = makeClient(peer, { log: (m, f) => logs.push([m, f]) });
    await client.connect();
    peer.onRequest = (msg, p) => {
      if (msg.method === "session/load") p.replyError(msg.id, -32603, "Session actor terminated");
    };
    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1", resumeOnly: true, reattach: true });
    await Promise.resolve();
    expect(peer.countOf("session/prompt")).toBe(1);
    expect(client.runOwnership("sess-1")).toBe("unknown");
    expect(logs.some(([m]) => /session\/load/.test(m))).toBe(true);
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await expect(p).resolves.toMatchObject({ kind: "receipt" });
  });

  it("a socket that drops with the load outstanding rejects the turn loudly and nothing escapes unhandled", async () => {
    const peer = honkPeer();
    const client = makeClient(peer);
    await client.connect();
    const p = client.prompt("sess-1", "hello", { clientReqId: "crid-1", reattach: true });
    peer.drop();
    await expect(p).rejects.toBeInstanceOf(DisconnectedDuringTurn);
    // Give a stray rejection of the load call a chance to surface.
    await new Promise((r) => setTimeout(r, 0));
  });

  it("a closed socket at reattach throws without leaking the crid into ourCrids", async () => {
    const peer = honkPeer();
    const client = makeClient(peer);
    await client.connect();
    peer.drop();
    await expect(
      client.prompt("sess-1", "hello", { clientReqId: "crid-1", reattach: true }),
    ).rejects.toThrow(/closed/);
    const ourCrids = (client as unknown as { ourCrids: Map<string, Set<string>> }).ourCrids;
    expect(ourCrids.has("sess-1")).toBe(false);
  });
});

describe("bead eng-agent-platform-555.26: session/load at most once per session per socket", () => {
  it("a second reattaching prompt on the same socket does not load again; a new socket does", async () => {
    let peer = new FakePeer();
    const init = (msg: Record<string, unknown>, p: FakePeer) => {
      if (msg.method === "initialize") p.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
    };
    peer.onRequest = init;
    let current = peer;
    const client = new GooseAcpClient({ url: "ws://fake/acp", transportFactory: () => current, log: () => {} });
    await client.connect();

    const p1 = client.prompt("sess-1", "a", { clientReqId: "c1", reattach: true });
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p1;
    const p2 = client.prompt("sess-1", "b", { clientReqId: "c2", reattach: true });
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p2;
    expect(peer.countOf("session/load")).toBe(1);

    peer.drop();
    peer = new FakePeer();
    peer.onRequest = init;
    current = peer;
    await client.connect();
    const p3 = client.prompt("sess-1", "c", { clientReqId: "c3", reattach: true });
    expect(peer.countOf("session/load")).toBe(1);
    peer.reply(peer.lastOf("session/prompt")!.id, { stopReason: "end_turn" });
    await p3;
  });
});

describe("_honk/quote notes forwarding", () => {
  it("forwards non-empty notes and parses prefills + unmatchedNotes, omitting blank notes", async () => {
    const peer = new FakePeer();
    peer.onRequest = (msg) => {
      if (msg.method === "initialize") {
        peer.reply(msg.id, { protocolVersion: 1, _meta: { honk: { protocol: 1 } } });
      } else if (msg.method === "_honk/quote") {
        peer.reply(msg.id, {
          summary: "# trimmed",
          replies: [
            {
              header: "# H1",
              passages: [["p1"]],
              prefills: ["draft 1"],
              inProgress: false,
            },
          ],
          notices: [],
          warnings: [],
          empty: null,
          model: "claude-opus-5-5",
          unmatchedNotes: ["extra"],
        });
      }
    };
    const client = new GooseAcpClient({ url: "ws://fake/acp", transportFactory: () => peer, log: () => {} });
    await client.connect();

    const res = await client.quote({
      sessionId: "sess-1",
      pick: { kind: "since" },
      full: false,
      notes: "draft 1\nextra",
    });
    expect((peer.lastOf("_honk/quote")!.params as Record<string, unknown>).notes).toBe(
      "draft 1\nextra",
    );
    expect(res.replies[0]!.prefills).toEqual(["draft 1"]);
    expect(res.unmatchedNotes).toEqual(["extra"]);

    await client.quote({
      sessionId: "sess-1",
      pick: { kind: "since" },
      full: false,
      notes: "   ",
    });
    expect((peer.lastOf("_honk/quote")!.params as Record<string, unknown>).notes).toBeUndefined();
  });
});

describe("ACP image prompt blocks", () => {
  it("sends image blocks alongside text in session/prompt", async () => {
    const peer = new FakePeer();
    peer.onRequest = (msg) => {
      if (msg.method === "initialize") {
        peer.reply(msg.id, {
          protocolVersion: 1,
          agentCapabilities: { promptCapabilities: { image: true } },
        });
      } else if (msg.method === "session/prompt") {
        peer.reply(msg.id, { stopReason: "end_turn" });
      }
    };
    const client = new GooseAcpClient({ url: "ws://fake/acp", transportFactory: () => peer, log: () => {} });
    await client.connect();
    expect(client.supportsImages).toBe(true);

    const outcome = await client.prompt("sess-1", "what is this?", {
      images: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
    });
    expect(outcome).toMatchObject({ kind: "receipt", stopReason: "end_turn" });
    expect((peer.lastOf("session/prompt")!.params as Record<string, unknown>).prompt).toEqual([
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      { type: "text", text: "what is this?" },
    ]);
  });

  it("omits empty text block when images are present, and keeps text-only shape when no images", async () => {
    const peer = new FakePeer();
    peer.onRequest = (msg) => {
      if (msg.method === "initialize") {
        peer.reply(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/prompt") {
        peer.reply(msg.id, { stopReason: "end_turn" });
      }
    };
    const client = new GooseAcpClient({ url: "ws://fake/acp", transportFactory: () => peer, log: () => {} });
    await client.connect();
    expect(client.supportsImages).toBe(true);

    await client.prompt("sess-1", "", {
      images: [{ type: "image", data: "AAAA", mimeType: "image/jpeg" }],
    });
    expect((peer.lastOf("session/prompt")!.params as Record<string, unknown>).prompt).toEqual([
      { type: "image", data: "AAAA", mimeType: "image/jpeg" },
    ]);

    await client.prompt("sess-1", "plain");
    expect((peer.lastOf("session/prompt")!.params as Record<string, unknown>).prompt).toEqual([
      { type: "text", text: "plain" },
    ]);
  });

  it("sends image blocks in _goose/unstable/session/steer", async () => {
    const peer = new FakePeer();
    peer.onRequest = (msg) => {
      if (msg.method === "initialize") {
        peer.reply(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "_goose/unstable/session/steer") {
        peer.reply(msg.id, { runId: "run_1", messageId: "m1" });
      }
    };
    const client = new GooseAcpClient({ url: "ws://fake/acp", transportFactory: () => peer, log: () => {} });
    await client.connect();

    const outcome = await client.steer("sess-1", "run_1", "also look here", {
      images: [{ type: "image", data: "R0lGODlh", mimeType: "image/gif" }],
    });
    expect(outcome).toEqual({ kind: "steered", runId: "run_1", messageId: "m1" });
    expect((peer.lastOf("_goose/unstable/session/steer")!.params as Record<string, unknown>).prompt).toEqual([
      { type: "image", data: "R0lGODlh", mimeType: "image/gif" },
      { type: "text", text: "also look here" },
    ]);
  });

  it("reports supportsImages false when initialize explicitly sets promptCapabilities.image to false", async () => {
    const peer = new FakePeer();
    peer.onRequest = (msg) => {
      if (msg.method === "initialize") {
        peer.reply(msg.id, {
          protocolVersion: 1,
          agentCapabilities: { promptCapabilities: { image: false } },
        });
      }
    };
    const client = new GooseAcpClient({ url: "ws://fake/acp", transportFactory: () => peer, log: () => {} });
    await client.connect();
    expect(client.supportsImages).toBe(false);
  });
});
