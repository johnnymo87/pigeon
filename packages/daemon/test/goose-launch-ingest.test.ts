import { describe, expect, it, vi } from "vitest";
import {
  ingestGooseLaunchCommand,
  provisionalLaunchTitle,
  type GooseLaunchInput,
} from "../src/goose/launch-ingest";
import { openStorageDb, type StorageDb } from "../src/storage/database";
import { GOOSE_BACKEND_KIND } from "../src/goose/backend-kind";
import type { Reachability } from "../src/goose/preflight";

/**
 * The goose launch path.
 *
 * The property that shapes everything here: **nothing may throw once the goose
 * session has been minted.** A throw propagates to the poller, which then skips
 * the ack, so the command is redelivered -- and a redelivered launch mints a
 * SECOND goose session. Losing the confirmation message is recoverable; silently
 * doubling the session is not. Before the mint the opposite holds: a throw is
 * the correct retry, because nothing exists yet to duplicate.
 */
function harness(over: Partial<GooseLaunchInput> = {}) {
  const storage = openStorageDb(":memory:");
  const replies: string[] = [];
  const prompted: Array<{ sessionId: string; text: string }> = [];
  const started: Array<{ sessionId: string; notify: boolean; label: string | null | undefined }> = [];
  const closed: string[] = [];
  let minted = 0;

  const input: GooseLaunchInput = {
    commandId: "cmd-1",
    directory: "/tmp/proj",
    prompt: "do the thing",
    chatId: "chat-1",
    machineId: "devbox",
    acpUrl: "ws://127.0.0.1:1/acp",
    acpToken: "tok",
    sessions: storage.sessions,
    now: () => 1_000,
    reachability: async (): Promise<Reachability> => ({ kind: "ok" }),
    createMintClient: () => ({
      connect: async () => {},
      newSession: async () => { minted++; return `20260920_${minted}`; },
      close: () => { closed.push("mint-client"); },
    }),
    runnerFor: (session) => ({
      deliver: async (_commandId: string, text: string) => {
        prompted.push({ sessionId: session.sessionId, text });
        return { ok: true as const };
      },
    }),
    onSessionStart: async (sessionId, notify, label) => { started.push({ sessionId, notify, label }); },
    sendChatReply: async (_chat, text) => { replies.push(text); },
    mintPigeonId: () => "gse_fixed",
    mintTimeoutMs: 5_000,
    ...over,
  };

  return { input, storage, replies, prompted, started, closed, mintedCount: () => minted };
}

describe("ingestGooseLaunchCommand", () => {
  it("mints a goose session, registers it under a pigeon id, and prompts it", async () => {
    const h = harness();
    await ingestGooseLaunchCommand(h.input);

    const row = h.storage.sessions.get("gse_fixed");
    expect(row?.backendKind).toBe(GOOSE_BACKEND_KIND);
    expect(row?.backendSessionId).toBe("20260920_1");
    expect(row?.label).toBe("20260920_1");
    expect(row?.cwd).toBe("/tmp/proj");
    // The prompt goes through the RUNNER, not the minting client: the runner is
    // what owns the turn, routes updates, and reports the stop.
    expect(h.prompted).toEqual([{ sessionId: "gse_fixed", text: "do the thing" }]);
    h.storage.db.close();
  });

  it("closes the throwaway minting client rather than leaking its socket", async () => {
    const h = harness();
    await ingestGooseLaunchCommand(h.input);
    expect(h.closed).toEqual(["mint-client"]);
    h.storage.db.close();
  });

  it("announces the session so the worker can route to it", async () => {
    const h = harness();
    await ingestGooseLaunchCommand(h.input);
    expect(h.started).toEqual([{ sessionId: "gse_fixed", notify: true, label: "20260920_1" }]);
    h.storage.db.close();
  });

  it("expands a bare project name and resolves ~, as the opencode path does", async () => {
    const h = harness({ directory: "~/somewhere" });
    await ingestGooseLaunchCommand(h.input);
    expect(h.storage.sessions.get("gse_fixed")?.cwd).toBe(`${process.env.HOME}/somewhere`);
    h.storage.db.close();
  });

  it("tells the human the session id and directory", async () => {
    const h = harness();
    await ingestGooseLaunchCommand(h.input);
    expect(h.replies).toHaveLength(1);
    expect(h.replies[0]).toContain("gse_fixed");
    expect(h.replies[0]).toContain("/tmp/proj");
  });

  /**
   * launch-ingest.ts ends its opencode confirmation with "The pigeon plugin will
   * notify you...". goose has no plugin -- that is the entire reason this path
   * exists -- so repeating it would promise a mechanism that is not there.
   */
  it("does not promise the pigeon plugin, which a goose session does not have", async () => {
    const h = harness();
    await ingestGooseLaunchCommand(h.input);
    expect(h.replies[0]).not.toContain("plugin");
    h.storage.db.close();
  });

  it("names goose's own id too, so the session is findable in goose's own CLI", async () => {
    const h = harness();
    await ingestGooseLaunchCommand(h.input);
    expect(h.replies[0]).toContain("20260920_1");
    h.storage.db.close();
  });

  /**
   * A LAUNCH never throws, and that is a different answer from the one the
   * delivery adapter gives for the same failures.
   *
   * The adapter throws on an unreachable serve so the command is redelivered,
   * because there the command is the human's message to a live session and
   * losing it is expensive. Two things make that wrong here.
   *
   * First, the retry is neither bounded nor visible on this path.
   * MAX_REDELIVERIES lives in ingestWorkerCommand, which only the `execute`
   * path enters; onLaunch calls this module directly. So a throw buys a retry
   * every 60s for up to 24h, with NOTHING said to the human -- and the most
   * common failure of all is "goose serve was not running".
   *
   * Second, a lost launch costs the human one retyped line, where a lost
   * message costs them what they wrote. The opencode launch path already
   * answers this way: unhealthy serve, say so, ack.
   */
  describe("before the mint: report and ack, never throw", () => {
    it("reports an unreachable serve rather than retrying silently for 24h", async () => {
      const h = harness({
        reachability: async (): Promise<Reachability> => ({ kind: "unreachable", cause: "ECONNREFUSED" }),
      });
      await expect(ingestGooseLaunchCommand(h.input)).resolves.toBeUndefined();
      expect(h.replies.join("\n")).toMatch(/ECONNREFUSED/);
      expect(h.mintedCount()).toBe(0);
      h.storage.db.close();
    });

    it("reports a client that cannot connect, rather than throwing", async () => {
      const h = harness({
        createMintClient: () => ({
          connect: async () => { throw new Error("handshake refused"); },
          newSession: async () => "unused",
          close: () => {},
        }),
      });
      await expect(ingestGooseLaunchCommand(h.input)).resolves.toBeUndefined();
      expect(h.replies.join("\n")).toMatch(/handshake refused/);
      h.storage.db.close();
    });

    /**
     * goose has no per-request timeout by design, and a socket that opens and
     * then never answers emits no close event. The poller dispatches SERIALLY,
     * so an unbounded await here freezes command delivery for EVERY session on
     * the machine -- including another session's /interrupt -- until the daemon
     * is restarted. The runner bounds exactly these calls for exactly this
     * reason; so must this path.
     */
    it("bounds a mint that never answers, instead of freezing the poller", async () => {
      const h = harness({
        mintTimeoutMs: 40,
        createMintClient: () => ({
          connect: async () => {},
          newSession: () => new Promise<string>(() => { /* never settles */ }),
          close: () => {},
        }),
      });
      await expect(ingestGooseLaunchCommand(h.input)).resolves.toBeUndefined();
      expect(h.replies.join("\n")).toMatch(/did not answer/i);
      h.storage.db.close();
    });

    it("closes the client even when the mint fails, so the socket is not leaked", async () => {
      const h = harness({
        createMintClient: () => ({
          connect: async () => {},
          newSession: async () => { throw new Error("nope"); },
          close: () => { h.closed.push("mint-client"); },
        }),
      });
      await ingestGooseLaunchCommand(h.input);
      expect(h.closed).toEqual(["mint-client"]);
      h.storage.db.close();
    });

    it("reports and does NOT throw for a permanently wrong credential", async () => {
      const h = harness({
        reachability: async (): Promise<Reachability> => ({ kind: "auth-failed" }),
      });
      // Retrying a rejected token every 60s for a day fixes nothing.
      await ingestGooseLaunchCommand(h.input);
      expect(h.replies[0]).toMatch(/token/i);
      expect(h.mintedCount()).toBe(0);
      h.storage.db.close();
    });

    it("reports and does NOT throw when the port is not goose at all", async () => {
      const h = harness({
        reachability: async (): Promise<Reachability> => ({ kind: "not-goose", status: 200 }),
      });
      await ingestGooseLaunchCommand(h.input);
      expect(h.replies[0]).toMatch(/port/i);
      expect(h.mintedCount()).toBe(0);
      h.storage.db.close();
    });
  });

  describe("after the mint, a throw would duplicate the session", () => {
    /**
     * THE case this module is shaped around. If sending the first prompt throws
     * and that escapes, the poller skips the ack and redelivers -- and the
     * redelivered launch mints a second goose session, leaving the human with
     * two, one of which nobody is watching.
     */
    it("reports a failed first prompt instead of throwing", async () => {
      const h = harness({
        runnerFor: () => ({
          deliver: async () => { throw new Error("socket died"); },
        }),
      });

      await expect(ingestGooseLaunchCommand(h.input)).resolves.toBeUndefined();

      // The session still exists and is still registered -- it was really
      // created, and pretending otherwise would orphan it.
      expect(h.storage.sessions.get("gse_fixed")?.backendSessionId).toBe("20260920_1");
      // And the human is told, naming the session so it can be driven by hand.
      expect(h.replies.join("\n")).toMatch(/socket died/);
      expect(h.replies.join("\n")).toContain("gse_fixed");
      h.storage.db.close();
    });

    it("reports a failed announcement instead of throwing", async () => {
      const h = harness({
        onSessionStart: async () => { throw new Error("worker 503"); },
      });
      await expect(ingestGooseLaunchCommand(h.input)).resolves.toBeUndefined();
      expect(h.replies.join("\n")).toMatch(/worker 503/);
      h.storage.db.close();
    });

    /**
     * Documents an exposure rather than a guarantee, so nobody reads the
     * not-throwing above as full idempotence.
     *
     * A redelivery DOES mint a second session. Never throwing after the mint is
     * what makes redelivery unlikely -- the handler returns, so the poller acks
     * -- but an ack that fails on the wire, or a daemon killed mid-handler,
     * still redelivers. The opencode launch path has exactly the same exposure.
     *
     * Deliberately not closed with an `inbox.persist` claim gate: that turns
     * this LOUD failure (two sessions, both visible) into a SILENT one (a
     * daemon that dies between the claim and the mint drops the launch with
     * nobody told), which is the worse trade for this system.
     */
    it("does mint twice on redelivery -- known, and loud rather than silent", async () => {
      const h = harness();
      await ingestGooseLaunchCommand(h.input);
      await ingestGooseLaunchCommand(h.input);
      expect(h.mintedCount()).toBe(2);
      h.storage.db.close();
    });
  });

  /**
   * honk-9qf.30: a launched goose session opens in `honk chat` in nvim+tmux, as
   * an opencode launch opens its TUI. `oc-auto-attach goose:<native id>` does
   * the opening; this path only fires it, once the first prompt is sent.
   */
  describe("auto-attach", () => {
    it("opens goose:<native id> once the first prompt is accepted", async () => {
      const attached: string[] = [];
      const h = harness({ autoAttach: (target) => { attached.push(target); } });
      await ingestGooseLaunchCommand(h.input);
      expect(attached).toEqual(["goose:20260920_1"]);
      h.storage.db.close();
    });

    it("does not open a session whose first prompt was refused", async () => {
      const attached: string[] = [];
      const h = harness({
        autoAttach: (target) => { attached.push(target); },
        runnerFor: () => ({ deliver: async () => ({ ok: false, error: "steer-timeout" }) }),
      });
      await ingestGooseLaunchCommand(h.input);
      expect(attached).toEqual([]);
      h.storage.db.close();
    });

    it("does not open a session whose first prompt threw", async () => {
      const attached: string[] = [];
      const h = harness({
        autoAttach: (target) => { attached.push(target); },
        runnerFor: () => ({ deliver: async () => { throw new Error("socket died"); } }),
      });
      await ingestGooseLaunchCommand(h.input);
      expect(attached).toEqual([]);
      h.storage.db.close();
    });

    it("does not open anything when the mint fails", async () => {
      const attached: string[] = [];
      const h = harness({
        autoAttach: (target) => { attached.push(target); },
        createMintClient: () => ({
          connect: async () => {},
          newSession: async () => { throw new Error("no extensions"); },
          close: () => {},
        }),
      });
      await ingestGooseLaunchCommand(h.input);
      expect(attached).toEqual([]);
      h.storage.db.close();
    });

    it("a throwing autoAttach changes nothing the human is told", async () => {
      const plain = harness();
      await ingestGooseLaunchCommand(plain.input);
      plain.storage.db.close();

      const h = harness({ autoAttach: () => { throw new Error("spawn EACCES"); } });
      await expect(ingestGooseLaunchCommand(h.input)).resolves.toBeUndefined();
      expect(h.replies).toEqual(plain.replies);
      h.storage.db.close();
    });
  });

  /**
   * 555.29.7: a goose session joins a program the same way an opencode one does.
   * session-tags keys it as goose:<native id>, never pigeon's gse_ id, which
   * session-tags refuses on `set`.
   */
  describe("tagging", () => {
    const ok = (stdout: string) => vi.fn().mockResolvedValue({ code: 0, stdout, stderr: "" });

    it("applies --tag to goose:<native> after registering and prompting", async () => {
      const order: string[] = [];
      const runOcTags = vi.fn(async (args: string[]) => {
        order.push(`tag:${args.join(" ")}`);
        return { code: 0, stdout: "Tagged session 'goose:20260920_1' as 'mono-ci'\n", stderr: "" };
      });
      const onTagged = vi.fn();
      const h = harness({
        tag: "mono-ci",
        runOcTags,
        onTagged,
        onSessionStart: async () => { order.push("register"); },
        runnerFor: () => ({ deliver: async () => { order.push("prompt"); return { ok: true as const }; } }),
      });
      await ingestGooseLaunchCommand(h.input);
      expect(runOcTags).toHaveBeenCalledWith(["set", "--", "mono-ci", "goose:20260920_1"]);
      expect(order).toEqual(["register", "prompt", "tag:set -- mono-ci goose:20260920_1"]);
      // The footer cache is keyed by PIGEON id, so that is what gets refreshed.
      expect(onTagged).toHaveBeenCalledWith("gse_fixed");
      expect(h.replies[0]).toContain("Tagged session 'goose:20260920_1' as 'mono-ci'");
      h.storage.db.close();
    });

    it("reports a tagging failure in the reply, and the launch still stands", async () => {
      const h = harness({
        tag: "mono-ci",
        runOcTags: vi.fn().mockResolvedValue({ code: 1, stdout: "", stderr: "Traceback\nsqlite3.OperationalError: database is locked\n" }),
      });
      await expect(ingestGooseLaunchCommand(h.input)).resolves.toBeUndefined();
      expect(h.prompted).toHaveLength(1);
      expect(h.replies[0]).toContain("goose session started");
      expect(h.replies[0]).toContain("Tag not applied: sqlite3.OperationalError: database is locked");
      h.storage.db.close();
    });

    it("reports a tagging runner that rejects (timeout) without throwing", async () => {
      const h = harness({ tag: "mono-ci", runOcTags: vi.fn().mockRejectedValue(Object.assign(new Error("Command failed"), { killed: true })) });
      await expect(ingestGooseLaunchCommand(h.input)).resolves.toBeUndefined();
      expect(h.replies[0]).toContain("Tag not applied: oc-tags timed out");
      h.storage.db.close();
    });

    it("says so when oc-tags is not installed", async () => {
      const h = harness({ tag: "mono-ci", runOcTags: null });
      await ingestGooseLaunchCommand(h.input);
      expect(h.replies[0]).toContain("Tag not applied: oc-tags is not installed on devbox");
      h.storage.db.close();
    });

    it("still tags when the first prompt was not accepted, and says both", async () => {
      const runOcTags = ok("Tagged session 'goose:20260920_1' as 'mono-ci'\n");
      const h = harness({
        tag: "mono-ci",
        runOcTags,
        runnerFor: () => ({ deliver: async () => ({ ok: false, error: "busy" }) }),
      });
      await ingestGooseLaunchCommand(h.input);
      expect(runOcTags).toHaveBeenCalled();
      expect(h.replies[0]).toContain("its first prompt was not accepted");
      expect(h.replies[0]).toContain("as 'mono-ci'");
      h.storage.db.close();
    });

    it("does not tag when registration failed and no session exists", async () => {
      const runOcTags = vi.fn();
      const h = harness({ tag: "mono-ci", runOcTags });
      // A row of another kind under the pigeon id the mint will pick.
      h.storage.sessions.upsert({ sessionId: "gse_fixed", backendKind: "opencode" } as never, 1);
      await ingestGooseLaunchCommand(h.input);
      expect(runOcTags).not.toHaveBeenCalled();
      h.storage.db.close();
    });

    it("inherits a goose context session's tag through goose:<native>", async () => {
      const runOcTagsWhich = ok("billing\tmanual\tgoose:20261101_9\tsession\n");
      const runOcTags = ok("Tagged session 'goose:20260920_1' as 'billing'\n");
      const h = harness({ inheritFromSessionId: "gse_parent", runOcTagsWhich, runOcTags });
      h.storage.sessions.upsert({
        sessionId: "gse_parent", backendKind: GOOSE_BACKEND_KIND, backendSessionId: "20261101_9",
        backendEndpoint: "ws://x", cwd: "/tmp",
      } as never, 1);
      await ingestGooseLaunchCommand(h.input);
      expect(runOcTagsWhich).toHaveBeenCalledWith(["which", "--", "goose:20261101_9"]);
      expect(runOcTags).toHaveBeenCalledWith(["set", "--", "billing", "goose:20260920_1"]);
      expect(h.replies[0]).toContain("(inherited from gse_parent)");
      h.storage.db.close();
    });

    it("inherits the program, not stall-watcher-runs, from a coordinator context", async () => {
      const runOcTagsWhich = vi.fn();
      const runOcTags = ok("Tagged session 'goose:20260920_1' as 'mono-ci'\n");
      const h = harness({ inheritFromSessionId: "gse_coord", runOcTagsWhich, runOcTags });
      h.storage.sessions.upsert({
        sessionId: "gse_coord", backendKind: GOOSE_BACKEND_KIND, backendSessionId: "20261101_2",
        backendEndpoint: "ws://x", cwd: "/tmp",
      } as never, 1);
      h.storage.sessions.setBoundTopicKey("gse_coord", "stallwatch:mono-ci", 1);
      await ingestGooseLaunchCommand(h.input);
      expect(runOcTagsWhich).not.toHaveBeenCalled();
      expect(runOcTags).toHaveBeenCalledWith(["set", "--", "mono-ci", "goose:20260920_1"]);
      expect(h.replies[0]).toContain("(program of coordinator gse_coord)");
      h.storage.db.close();
    });

    it("says nothing about tags on an ordinary untagged launch", async () => {
      const runOcTags = vi.fn();
      const h = harness({ runOcTags });
      await ingestGooseLaunchCommand(h.input);
      expect(runOcTags).not.toHaveBeenCalled();
      expect(h.replies[0]).not.toContain("\u{1F3F7}");
      h.storage.db.close();
    });
  });
});

describe("ingestGooseLaunchCommand --model", () => {
  function withModelClient(setModel: (sid: string, model: string) => Promise<void>) {
    const calls: string[] = [];
    return {
      calls,
      createMintClient: () => ({
        connect: async () => {},
        newSession: async () => "20261130_1",
        setModel: async (sid: string, model: string) => { calls.push(`${sid}=${model}`); await setModel(sid, model); },
        close: () => { calls.push("close"); },
      }),
    };
  }

  it("sets the model, then pins it, BEFORE registering or prompting the session", async () => {
    const order: string[] = [];
    const c = withModelClient(async () => { order.push("set"); });
    const held: Array<[string, string]> = [];
    const h = harness({
      model: "claude-opus-5-5",
      createMintClient: c.createMintClient,
      holdModel: async (target, model) => { order.push("pin"); held.push([target, model]); return "pinned: the fleet model switch will not move it"; },
      onSessionStart: async () => { order.push("register"); },
      runnerFor: () => ({ deliver: async () => { order.push("prompt"); return { ok: true as const }; } }),
    });
    await ingestGooseLaunchCommand(h.input);
    expect(c.calls).toEqual(["20261130_1=claude-opus-5-5", "close"]);
    expect(order).toEqual(["set", "pin", "register", "prompt"]);
    expect(held).toEqual([["goose:20261130_1", "claude-opus-5-5"]]);
    expect(h.replies[0]).toContain("model claude-opus-5-5");
    expect(h.replies[0]).toContain("pinned");
    h.storage.db.close();
  });

  it("does not prompt (or register) a session whose model goose refused, and says so", async () => {
    const c = withModelClient(async () => { throw new Error("unknown model nope"); });
    const h = harness({ model: "nope", createMintClient: c.createMintClient, holdModel: async () => "held" });
    await ingestGooseLaunchCommand(h.input);
    expect(h.prompted).toEqual([]);
    expect(h.started).toEqual([]);
    expect(h.storage.sessions.get("gse_fixed")).toBeFalsy();
    expect(c.calls).toContain("close");
    expect(h.replies).toHaveLength(1);
    expect(h.replies[0]).toContain("unknown model nope");
    expect(h.replies[0]).toContain("20261130_1");
    expect(h.replies[0]).toContain("Nothing was prompted");
    h.storage.db.close();
  });

  it("refuses rather than silently ignoring --model when the client cannot switch models", async () => {
    const h = harness({ model: "gemini-4-neon" });
    await ingestGooseLaunchCommand(h.input);
    expect(h.prompted).toEqual([]);
    expect(h.replies[0]).toContain("cannot switch models");
    h.storage.db.close();
  });

  it("refuses an opencode-style provider/model before minting anything", async () => {
    const c = withModelClient(async () => {});
    const h = harness({ model: "google-vertex-anthropic/claude-opus-5-5@default", createMintClient: c.createMintClient });
    await ingestGooseLaunchCommand(h.input);
    expect(h.mintedCount()).toBe(0);
    expect(c.calls).toEqual([]);
    expect(h.prompted).toEqual([]);
    expect(h.replies[0]).toContain("bare model id");
    expect(h.replies[0]).not.toContain("--backend opencode");
    h.storage.db.close();
  });

  it("never sets a model or holds anything on an ordinary launch", async () => {
    const c = withModelClient(async () => {});
    const hold = vi.fn(async () => "held");
    const h = harness({ createMintClient: c.createMintClient, holdModel: hold });
    await ingestGooseLaunchCommand(h.input);
    expect(c.calls).toEqual(["close"]);
    expect(hold).not.toHaveBeenCalled();
    expect(h.replies[0]).not.toContain("model");
    h.storage.db.close();
  });

  it("still reports a started session when the hold throws", async () => {
    const c = withModelClient(async () => {});
    const h = harness({
      model: "gemini-4-neon",
      createMintClient: c.createMintClient,
      holdModel: async () => { throw new Error("boom"); },
    });
    await ingestGooseLaunchCommand(h.input);
    expect(h.prompted).toHaveLength(1);
    expect(h.replies[0]).toContain("goose session started");
    expect(h.replies[0]).toContain("model pin failed: boom");
    h.storage.db.close();
  });
});

describe("provisionalLaunchTitle (pigeon-ailu)", () => {
  it("keeps short prompts and collapses whitespace", () => {
    expect(provisionalLaunchTitle("fix the login bug")).toBe("fix the login bug");
    expect(provisionalLaunchTitle("  fix\n\tthe   login\r\nbug  ")).toBe("fix the login bug");
  });

  it("returns empty string for empty or whitespace-only prompts", () => {
    expect(provisionalLaunchTitle("")).toBe("");
    expect(provisionalLaunchTitle("   \n\t  ")).toBe("");
  });

  it("replaces middle-dot separator with hyphen separator", () => {
    expect(provisionalLaunchTitle("alpha · beta · gamma")).toBe("alpha - beta - gamma");
  });

  it("clamps long prompts at word boundary >= 20 without ellipsis", () => {
    const prompt = "investigate the intermittent database connection timeout in production worker";
    const out = provisionalLaunchTitle(prompt);
    expect(out.length).toBeLessThanOrEqual(48);
    expect(out.endsWith("…")).toBe(false);
    expect(out).toBe("investigate the intermittent database connection");
  });

  it("hard-clamps without splitting a word when no space is at index >= 20", () => {
    const longWord = "a".repeat(60);
    expect(provisionalLaunchTitle(longWord)).toBe("a".repeat(48));
    const earlySpace = "short " + "x".repeat(60);
    expect(provisionalLaunchTitle(earlySpace)).toBe(("short " + "x".repeat(60)).slice(0, 48));
  });

  it("is surrogate-safe when clamping near an emoji", () => {
    // 47 ASCII chars + 1 surrogate pair (2 code units) = 49 code units total.
    const prompt = "a".repeat(47) + "🚀done";
    const out = provisionalLaunchTitle(prompt);
    expect(out).toBe("a".repeat(47));
    expect(out.length).toBe(47);
  });
});

describe("ingestGooseLaunchCommand channel creation (pigeon-ailu)", () => {
  it("ensures the Slack channel after session start and deliver, with Open channel button", async () => {
    const order: string[] = [];
    const sentButtons: Array<Array<Array<{ text: string; url: string }>> | undefined> = [];
    const ensureTopic = vi.fn(async (params: { sessionId: string; dir: string; title?: string; provisional?: boolean }) => {
      order.push("ensureTopic");
      expect(params).toEqual({
        sessionId: "gse_fixed",
        dir: "/tmp/proj",
        title: provisionalLaunchTitle("fix\nthe\tthing · fast"),
        provisional: true,
      });
      return {
        ok: true as const,
        chatId: "slack:T1",
        messageThreadId: 1099511627777,
        url: "https://ws.slack.com/archives/C999",
        name: "fix the thing - fast · /tmp/proj",
      };
    });
    const h = harness({
      prompt: "fix\nthe\tthing · fast",
      onSessionStart: async () => { order.push("onSessionStart"); },
      runnerFor: () => ({
        deliver: async () => {
          order.push("deliver");
          return { ok: true as const };
        },
      }),
      ensureTopic,
      sendChatReply: async (_chat, text, _entities, urlButtons) => {
        h.replies.push(text);
        sentButtons.push(urlButtons);
      },
    });
    await ingestGooseLaunchCommand(h.input);
    expect(order).toEqual(["onSessionStart", "deliver", "ensureTopic"]);
    expect(ensureTopic).toHaveBeenCalledTimes(1);
    expect(h.replies[0]).toContain("Channel is ready");
    expect(h.replies[0]).not.toContain("⚠️");
    expect(sentButtons).toEqual([[[{ text: "Open channel", url: "https://ws.slack.com/archives/C999" }]]]);
    h.storage.db.close();
  });

  it("reports channel ready without button when ensureTopic returns url: null", async () => {
    const sentButtons: unknown[] = [];
    const h = harness({
      ensureTopic: async () => ({
        ok: true as const,
        chatId: "slack:T1",
        messageThreadId: 42,
        url: null,
        name: null,
      }),
      sendChatReply: async (_chat, text, _entities, urlButtons) => {
        h.replies.push(text);
        sentButtons.push(urlButtons);
      },
    });
    await ingestGooseLaunchCommand(h.input);
    expect(h.replies[0]).toContain("Channel is ready");
    expect(sentButtons).toEqual([undefined]);
    h.storage.db.close();
  });

  it("warns loudly and still succeeds when ensureTopic returns ok: false", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sentButtons: unknown[] = [];
    try {
      const h = harness({
        ensureTopic: async () => ({ ok: false as const, error: "rate_limited: retry after 10s" }),
        sendChatReply: async (_chat, text, _entities, urlButtons) => {
          h.replies.push(text);
          sentButtons.push(urlButtons);
        },
      });
      await ingestGooseLaunchCommand(h.input);
      expect(h.prompted).toHaveLength(1);
      expect(h.replies[0]).toContain("goose session started");
      expect(h.replies[0]).toContain(
        "⚠️ Could not create Slack channel now (rate_limited: retry after 10s). It will be created when the first turn ends.",
      );
      expect(h.replies[0]).toContain("You'll get a message when the turn ends.");
      expect(sentButtons).toEqual([undefined]);
      expect(warn).toHaveBeenCalled();
      h.storage.db.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("warns loudly and still succeeds when ensureTopic throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({
        ensureTopic: async () => { throw new Error("socket closed"); },
      });
      await expect(ingestGooseLaunchCommand(h.input)).resolves.toBeUndefined();
      expect(h.replies[0]).toContain("goose session started");
      expect(h.replies[0]).toContain("⚠️ Could not create Slack channel now (socket closed).");
      expect(warn).toHaveBeenCalled();
      h.storage.db.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("stops waiting on timeout without aborting the in-flight request and still succeeds", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let receivedSignal: AbortSignal | undefined;
    try {
      const h = harness({
        channelTimeoutMs: 25,
        ensureTopic: async (_params, signal) => {
          receivedSignal = signal;
          return new Promise(() => {
            // Never settles within the 25ms wait; stays in flight without abort.
          });
        },
      });
      await expect(ingestGooseLaunchCommand(h.input)).resolves.toBeUndefined();
      expect(receivedSignal).toBeUndefined();
      expect(h.replies[0]).toContain("goose session started");
      expect(h.replies[0]).toContain("⚠️ Slack is slow (timed out after 25ms); the channel may still appear shortly, otherwise it will be created when the first turn ends.");
      expect(warn).toHaveBeenCalled();
      h.storage.db.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("does not call ensureTopic when deliver fails", async () => {
    const ensureTopic = vi.fn(async () => ({
      ok: true as const,
      chatId: "slack:T1",
      messageThreadId: 1,
      url: "https://ws.slack.com/archives/C1",
      name: "x",
    }));
    const h = harness({
      runnerFor: () => ({
        deliver: async () => ({ ok: false as const, error: "busy" }),
      }),
      ensureTopic,
    });
    await ingestGooseLaunchCommand(h.input);
    expect(ensureTopic).not.toHaveBeenCalled();
    h.storage.db.close();
  });
});

describe("ingestGooseLaunchCommand default-model hook", () => {
  it("uses the default-model hook when --model is omitted, sets model before prompt, does not pin, and reports read-back model", async () => {
    const order: string[] = [];
    const holdModel = vi.fn(async () => "pinned");
    let currentModel = "claude-opus-5-6";

    const h = harness({
      machineId: "cloudbox",
      holdModel,
      resolveDefaultModel: {
        hasHook: () => true,
        resolve: async (tag) => {
          order.push(`hook:${tag ?? ""}`);
          return { kind: "ok", model: "gemini-4-neon" };
        },
      },
      createMintClient: () => ({
        isHonk: true,
        connect: async () => { order.push("connect"); },
        newSession: async () => { order.push("newSession"); return "20261229_1"; },
        setModel: async (_sid, model) => {
          order.push(`setModel:${model}`);
          currentModel = model;
        },
        listModels: async () => {
          order.push("listModels");
          return { current: currentModel };
        },
        close: () => { order.push("close"); },
      }),
      runnerFor: (session) => ({
        deliver: async (_cmd, text) => {
          order.push(`deliver:${session.sessionId}`);
          h.prompted.push({ sessionId: session.sessionId, text });
          return { ok: true as const };
        },
      }),
    });

    await ingestGooseLaunchCommand(h.input);

    expect(order).toEqual([
      "hook:",
      "connect",
      "newSession",
      "setModel:gemini-4-neon",
      "listModels",
      "close",
      "deliver:gse_fixed",
    ]);
    expect(holdModel).not.toHaveBeenCalled();
    expect(h.replies[0]).toContain("🤖 model gemini-4-neon");
    expect(h.replies[0]).not.toContain("pinned");
    expect(h.replies[0]).not.toContain("⚠️");
    h.storage.db.close();
  });

  it("passes lowercased explicit --tag to the default-model hook", async () => {
    const hookTags: Array<string | undefined> = [];
    const h = harness({
      tag: "Mono-CI",
      runOcTags: async () => ({ code: 0, stdout: "Tagged session 'goose:20260920_1' as 'mono-ci'\n", stderr: "" }),
      resolveDefaultModel: {
        hasHook: () => true,
        resolve: async (tag) => {
          hookTags.push(tag);
          return { kind: "ok", model: "gemini-4-neon" };
        },
      },
      createMintClient: () => ({
        isHonk: true,
        connect: async () => {},
        newSession: async () => "20260920_1",
        setModel: async () => {},
        listModels: async () => ({ current: "gemini-4-neon" }),
        close: () => {},
      }),
    });

    await ingestGooseLaunchCommand(h.input);
    expect(hookTags).toEqual(["mono-ci"]);
    expect(h.replies[0]).toContain("🤖 model gemini-4-neon");
    expect(h.replies[0]).toContain("🏷 Tagged session");
    h.storage.db.close();
  });

  it("passes inherited session tag to the default-model hook without running oc-tags which twice", async () => {
    const hookTags: Array<string | undefined> = [];
    const whichCalls: string[][] = [];
    const setCalls: string[][] = [];

    const h = harness({
      inheritFromSessionId: "gse_parent",
      runOcTagsWhich: async (args) => {
        whichCalls.push([...args]);
        return { code: 0, stdout: "billing\tmanual\tgoose:parent_native\tsession\n", stderr: "" };
      },
      runOcTags: async (args) => {
        setCalls.push([...args]);
        return { code: 0, stdout: "Tagged session 'goose:20260920_1' as 'billing'\n", stderr: "" };
      },
      resolveDefaultModel: {
        hasHook: () => true,
        resolve: async (tag) => {
          hookTags.push(tag);
          return { kind: "ok", model: "gemini-4-neon" };
        },
      },
      createMintClient: () => ({
        isHonk: true,
        connect: async () => {},
        newSession: async () => "20260920_1",
        setModel: async () => {},
        listModels: async () => ({ current: "gemini-4-neon" }),
        close: () => {},
      }),
    });

    h.storage.sessions.upsert({
      sessionId: "gse_parent",
      backendKind: GOOSE_BACKEND_KIND,
      backendSessionId: "parent_native",
      backendEndpoint: "ws://127.0.0.1:1/acp",
      cwd: "/tmp/proj",
      label: "parent",
      state: "active",
      notify: true,
    }, 1);

    await ingestGooseLaunchCommand(h.input);

    expect(hookTags).toEqual(["billing"]);
    expect(whichCalls).toHaveLength(1);
    expect(setCalls).toEqual([["set", "--", "billing", "goose:20260920_1"]]);
    expect(h.replies[0]).toContain("🤖 model gemini-4-neon");
    expect(h.replies[0]).toContain("inherited from gse_parent");
    h.storage.db.close();
  });

  it("passes bound coordinator program tag to the default-model hook", async () => {
    const hookTags: Array<string | undefined> = [];
    const h = harness({
      inheritFromSessionId: "gse_coord",
      runOcTags: async () => ({ code: 0, stdout: "Tagged session 'goose:20260920_1' as 'pigeon'\n", stderr: "" }),
      resolveDefaultModel: {
        hasHook: () => true,
        resolve: async (tag) => {
          hookTags.push(tag);
          return { kind: "ok", model: "gemini-4-neon" };
        },
      },
      createMintClient: () => ({
        isHonk: true,
        connect: async () => {},
        newSession: async () => "20260920_1",
        setModel: async () => {},
        listModels: async () => ({ current: "gemini-4-neon" }),
        close: () => {},
      }),
    });

    h.storage.sessions.upsert({
      sessionId: "gse_coord",
      backendKind: GOOSE_BACKEND_KIND,
      backendSessionId: "coord_native",
      backendEndpoint: "ws://127.0.0.1:1/acp",
      cwd: "/tmp/proj",
      label: "coord",
      state: "active",
      notify: true,
    }, 1);
    h.storage.sessions.setBoundTopicKey("gse_coord", "stallwatch:pigeon", 1);

    await ingestGooseLaunchCommand(h.input);

    expect(hookTags).toEqual(["pigeon"]);
    expect(h.replies[0]).toContain("🤖 model gemini-4-neon");
    h.storage.db.close();
  });

  it("explicit --model wins over hook, is pinned, and aborts if read-back disagrees", async () => {
    const hookResolve = vi.fn(async () => ({ kind: "ok" as const, model: "gemini-4-neon" }));
    const holdModel = vi.fn(async () => "pinned: the fleet model switch will not move it");

    const h = harness({
      model: "claude-opus-5-6",
      holdModel,
      resolveDefaultModel: { hasHook: () => true, resolve: hookResolve },
      createMintClient: () => ({
        isHonk: true,
        connect: async () => {},
        newSession: async () => "20260920_1",
        setModel: async () => {},
        listModels: async () => ({ current: "claude-opus-5-6" }),
        close: () => {},
      }),
    });

    await ingestGooseLaunchCommand(h.input);
    expect(hookResolve).not.toHaveBeenCalled();
    expect(holdModel).toHaveBeenCalledWith("goose:20260920_1", "claude-opus-5-6");
    expect(h.replies[0]).toContain("🤖 model claude-opus-5-6 (pinned: the fleet model switch will not move it)");
    h.storage.db.close();

    // Now test read-back disagreement on explicit --model: must abort before prompting.
    const h2 = harness({
      model: "claude-opus-5-6",
      holdModel: vi.fn(async () => "pinned"),
      createMintClient: () => ({
        isHonk: true,
        connect: async () => {},
        newSession: async () => "20260920_2",
        setModel: async () => {},
        listModels: async () => ({ current: "gemini-4-neon" }),
        close: () => {},
      }),
    });
    await ingestGooseLaunchCommand(h2.input);
    expect(h2.prompted).toHaveLength(0);
    expect(h2.replies[0]).toContain("Could not start a goose session");
    expect(h2.replies[0]).toContain("gemini-4-neon");
    h2.storage.db.close();
  });

  it("keeps goose default silently when hook is absent (devbox) and reports read-back model", async () => {
    const setModel = vi.fn(async () => {});
    const h = harness({
      machineId: "devbox",
      resolveDefaultModel: {
        hasHook: () => false,
        resolve: async () => ({ kind: "absent" }),
      },
      createMintClient: () => ({
        isHonk: true,
        connect: async () => {},
        newSession: async () => "20260920_1",
        setModel,
        listModels: async () => ({ current: "claude-opus-5-6" }),
        close: () => {},
      }),
    });

    await ingestGooseLaunchCommand(h.input);
    expect(setModel).not.toHaveBeenCalled();
    expect(h.prompted).toHaveLength(1);
    expect(h.replies[0]).toContain("🤖 model claude-opus-5-6");
    expect(h.replies[0]).not.toContain("⚠️");
    h.storage.db.close();
  });

  it("proceeds on goose default and warns plainly when the hook fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const setModel = vi.fn(async () => {});
    try {
      const h = harness({
        machineId: "cloudbox",
        resolveDefaultModel: {
          hasHook: () => true,
          resolve: async () => ({ kind: "failed", reason: "state file corrupt" }),
        },
        createMintClient: () => ({
          isHonk: true,
          connect: async () => {},
          newSession: async () => "20260920_1",
          setModel,
          listModels: async () => ({ current: "claude-opus-5-6" }),
          close: () => {},
        }),
      });

      await ingestGooseLaunchCommand(h.input);
      expect(setModel).not.toHaveBeenCalled();
      expect(h.prompted).toHaveLength(1);
      expect(h.replies[0]).toContain("🤖 model claude-opus-5-6");
      expect(h.replies[0]).toContain("⚠️ Default-model hook failed (state file corrupt); launched on goose's default.");
      h.storage.db.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("proceeds on goose default and warns plainly when setModel fails for the hook model", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({
        machineId: "cloudbox",
        resolveDefaultModel: {
          hasHook: () => true,
          resolve: async () => ({ kind: "ok", model: "gemini-4-neon" }),
        },
        createMintClient: () => ({
          isHonk: true,
          connect: async () => {},
          newSession: async () => "20260920_1",
          setModel: async () => { throw new Error("unknown model gemini-4-neon"); },
          listModels: async () => ({ current: "claude-opus-5-6" }),
          close: () => {},
        }),
      });

      await ingestGooseLaunchCommand(h.input);
      expect(h.prompted).toHaveLength(1);
      expect(h.replies[0]).toContain("🤖 model claude-opus-5-6");
      expect(h.replies[0]).toContain(
        "⚠️ Could not set default model gemini-4-neon (unknown model gemini-4-neon); launched on claude-opus-5-6.",
      );
      h.storage.db.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("surfaces a stderr warning note from a zero-exit hook (e.g. stale follower fallback)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({
        machineId: "macbook",
        resolveDefaultModel: {
          hasHook: () => true,
          resolve: async () => ({
            kind: "ok",
            model: "claude-opus-5-6",
            note: "follower state stale; launching on Opus",
          }),
        },
        createMintClient: () => ({
          isHonk: true,
          connect: async () => {},
          newSession: async () => "20260920_1",
          setModel: async () => {},
          listModels: async () => ({ current: "claude-opus-5-6" }),
          close: () => {},
        }),
      });

      await ingestGooseLaunchCommand(h.input);
      expect(h.prompted).toHaveLength(1);
      expect(h.replies[0]).toContain("🤖 model claude-opus-5-6");
      expect(h.replies[0]).toContain("⚠️ Default-model hook: follower state stale; launching on Opus");
      h.storage.db.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("drops the setModel failure warning when read-back shows the hook model actually took effect", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({
        machineId: "cloudbox",
        resolveDefaultModel: {
          hasHook: () => true,
          resolve: async () => ({ kind: "ok", model: "gemini-4-neon" }),
        },
        createMintClient: () => ({
          isHonk: true,
          connect: async () => {},
          newSession: async () => "20260920_1",
          setModel: async () => { throw new Error("goose set model did not answer within 5000ms"); },
          listModels: async () => ({ current: "gemini-4-neon" }),
          close: () => {},
        }),
      });

      await ingestGooseLaunchCommand(h.input);
      expect(h.prompted).toHaveLength(1);
      expect(h.replies[0]).toContain("🤖 model gemini-4-neon");
      expect(h.replies[0]).not.toContain("⚠️");
      h.storage.db.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("reports the read-back model and warns loudly if setModel resolved but read-back returned a different model", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({
        machineId: "cloudbox",
        resolveDefaultModel: {
          hasHook: () => true,
          resolve: async () => ({ kind: "ok", model: "gemini-4-neon" }),
        },
        createMintClient: () => ({
          isHonk: true,
          connect: async () => {},
          newSession: async () => "20260920_1",
          setModel: async () => {},
          listModels: async () => ({ current: "claude-opus-5-6" }),
          close: () => {},
        }),
      });

      await ingestGooseLaunchCommand(h.input);
      expect(h.prompted).toHaveLength(1);
      expect(h.replies[0]).toContain("🤖 model claude-opus-5-6");
      expect(h.replies[0]).toContain("⚠️ Default-model hook requested gemini-4-neon, but session is on claude-opus-5-6.");
      h.storage.db.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("falls back to lookupGooseModel when listModels is unavailable (-32601)", async () => {
    const h = harness({
      machineId: "cloudbox",
      lookupGooseModel: (sid) => (sid === "20260920_1" ? "gemini-4-neon" : undefined),
      resolveDefaultModel: {
        hasHook: () => true,
        resolve: async () => ({ kind: "ok", model: "gemini-4-neon" }),
      },
      createMintClient: () => ({
        isHonk: true,
        connect: async () => {},
        newSession: async () => "20260920_1",
        setModel: async () => {},
        listModels: async () => {
          throw Object.assign(new Error("Method not found"), { code: -32601 });
        },
        close: () => {},
      }),
    });

    await ingestGooseLaunchCommand(h.input);
    expect(h.prompted).toHaveLength(1);
    expect(h.replies[0]).toContain("🤖 model gemini-4-neon");
    expect(h.replies[0]).not.toContain("⚠️");
    h.storage.db.close();
  });
});
