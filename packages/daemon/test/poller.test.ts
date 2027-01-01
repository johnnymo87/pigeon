import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Poller,
  UNREGISTER_TIMEOUT_MS,
  LONG_POLL_RECONNECT_DELAY_MS,
  LONG_POLL_FETCH_OVERHEAD_MS,
  type PollerCallbacks,
  type PollerConfig,
  type ExecuteMessage,
  type LaunchMessage,
  type KillMessage,
  type InterruptMessage,
  type CompactMessage,
  type McpListMessage,
  type McpEnableMessage,
  type McpDisableMessage,
  type ModelListMessage,
  type ModelSetMessage,
  type TagMessage,
  type QuoteMessage,
} from "../src/worker/poller";

const BASE_CONFIG: PollerConfig = {
  workerUrl: "http://localhost:8787",
  apiKey: "test-key",
  machineId: "devbox",
};

function makeExecuteMsg(overrides?: Partial<ExecuteMessage>): ExecuteMessage {
  return {
    commandId: "cmd-1",
    chatId: "chat-1",
    commandType: "execute",
    sessionId: "sess-1",
    command: "ls",
    ...overrides,
  };
}

function makeLaunchMsg(overrides?: Partial<LaunchMessage>): LaunchMessage {
  return {
    commandId: "cmd-2",
    chatId: "chat-1",
    commandType: "launch",
    directory: "/home/user/project",
    prompt: "Hello world",
    ...overrides,
  };
}

function makeKillMsg(overrides?: Partial<KillMessage>): KillMessage {
  return {
    commandId: "cmd-3",
    chatId: "chat-1",
    commandType: "kill",
    sessionId: "sess-1",
    ...overrides,
  };
}

function makeInterruptMsg(overrides?: Partial<InterruptMessage>): InterruptMessage {
  return {
    commandId: "cmd-interrupt",
    chatId: "chat-1",
    commandType: "interrupt",
    sessionId: "sess-1",
    ...overrides,
  };
}

function makeCompactMsg(overrides?: Partial<CompactMessage>): CompactMessage {
  return {
    commandId: "cmd-4",
    chatId: "chat-1",
    commandType: "compact",
    sessionId: "sess-1",
    ...overrides,
  };
}

function makeCallbacks(overrides?: Partial<PollerCallbacks>): PollerCallbacks {
  return {
    onCommand: vi.fn().mockResolvedValue(undefined),
    onLaunch: vi.fn().mockResolvedValue(undefined),
    onKill: vi.fn().mockResolvedValue(undefined),
    onInterrupt: vi.fn().mockResolvedValue(undefined),
    onCompact: vi.fn().mockResolvedValue(undefined),
    onMcpList: vi.fn().mockResolvedValue(undefined),
    onMcpEnable: vi.fn().mockResolvedValue(undefined),
    onMcpDisable: vi.fn().mockResolvedValue(undefined),
    onModelList: vi.fn().mockResolvedValue(undefined),
    onModelSet: vi.fn().mockResolvedValue(undefined),
    onTagTop: vi.fn().mockResolvedValue(undefined),
    onTagList: vi.fn().mockResolvedValue(undefined),
    onTagSet: vi.fn().mockResolvedValue(undefined),
    onTagSetDir: vi.fn().mockResolvedValue(undefined),
    onQuote: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function makeQuoteMsg(overrides?: Partial<QuoteMessage>): QuoteMessage {
  return {
    commandId: "cmd-quote-1",
    chatId: "chat-1",
    commandType: "quote",
    sessionId: "sess-1",
    command: "/quote",
    metadata: {
      pick: { kind: "since" },
      full: false,
    },
    ...overrides,
  };
}

function makeMcpListMsg(overrides?: Partial<McpListMessage>): McpListMessage {
  return {
    commandId: "cmd-5",
    chatId: "chat-1",
    commandType: "mcp_list",
    sessionId: "sess-1",
    ...overrides,
  };
}

function makeMcpEnableMsg(overrides?: Partial<McpEnableMessage>): McpEnableMessage {
  return {
    commandId: "cmd-6",
    chatId: "chat-1",
    commandType: "mcp_enable",
    sessionId: "sess-1",
    serverName: "filesystem",
    ...overrides,
  };
}

function makeMcpDisableMsg(overrides?: Partial<McpDisableMessage>): McpDisableMessage {
  return {
    commandId: "cmd-7",
    chatId: "chat-1",
    commandType: "mcp_disable",
    sessionId: "sess-1",
    serverName: "filesystem",
    ...overrides,
  };
}

function makeModelListMsg(overrides?: Partial<ModelListMessage>): ModelListMessage {
  return {
    commandId: "cmd-8",
    chatId: "chat-1",
    commandType: "model_list",
    sessionId: "sess-1",
    ...overrides,
  };
}

function makeModelSetMsg(overrides?: Partial<ModelSetMessage>): ModelSetMessage {
  return {
    commandId: "cmd-9",
    chatId: "chat-1",
    commandType: "model_set",
    sessionId: "sess-1",
    model: "anthropic/claude-3-5-sonnet",
    ...overrides,
  };
}

function makeFetch(responses: Array<() => Response>): typeof fetch {
  let idx = 0;
  return vi.fn(async (_url: unknown, _init?: unknown) => {
    const next = responses[idx++];
    if (!next) {
      // Default: 204 no content
      return new Response(null, { status: 204 });
    }
    return next();
  }) as unknown as typeof fetch;
}

function json200(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function noContent(): Response {
  return new Response(null, { status: 204 });
}

function ackOk(): Response {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// ============================================================
// poll()
// ============================================================

describe("Poller.poll()", () => {
  it("sends GET to the correct URL with auth header", async () => {
    const fetchFn = vi.fn().mockResolvedValue(noContent()) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    await poller.poll();

    expect(fetchFn).toHaveBeenCalledWith(
      "http://localhost:8787/machines/devbox/next?timeout=25",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer test-key" }) }),
    );
  });

  /**
   * The capability header, byte-exact. The worker parses this same literal in
   * `packages/worker/test/backend-gate-seam.test.ts`; keeping the string pinned
   * on BOTH sides means a rename fails a suite instead of silently disabling
   * the gate, and a gate that never matches looks exactly like one that always
   * passes.
   */
  it("advertises its backends under the pinned header name", async () => {
    const fetchFn = vi.fn().mockResolvedValue(noContent()) as unknown as typeof fetch;
    const poller = new Poller({ ...BASE_CONFIG, backends: "opencode,goose" }, makeCallbacks(), { fetchFn });

    await poller.poll();

    expect(fetchFn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ "X-Pigeon-Backends": "opencode,goose" }),
      }),
    );
  });

  /**
   * Omitted entirely rather than sent empty. An absent header is what the
   * worker reads as a pre-gate daemon; an empty one would mean "I can serve
   * nothing" and refuse every command this daemon has.
   */
  it("omits the header entirely when no backends are configured", async () => {
    const fetchFn = vi.fn().mockResolvedValue(noContent()) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    await poller.poll();

    const init = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as RequestInit;
    expect(Object.keys(init.headers as Record<string, string>)).not.toContain("X-Pigeon-Backends");
  });

  it("returns null on 204", async () => {
    const fetchFn = vi.fn().mockResolvedValue(noContent()) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    const result = await poller.poll();
    expect(result).toBeNull();
  });

  it("returns the parsed message on 200", async () => {
    const msg = makeExecuteMsg();
    const fetchFn = vi.fn().mockResolvedValue(json200(msg)) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    const result = await poller.poll();
    expect(result).toEqual(msg);
  });

  it("URL-encodes the machineId", async () => {
    const fetchFn = vi.fn().mockResolvedValue(noContent()) as unknown as typeof fetch;
    const poller = new Poller(
      { ...BASE_CONFIG, machineId: "machine alpha" },
      makeCallbacks(),
      { fetchFn },
    );

    await poller.poll();

    const [url] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
    expect(url).toBe("http://localhost:8787/machines/machine%20alpha/next?timeout=25");
  });

  it("throws on non-200/204 status", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("error", { status: 500 })) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    await expect(poller.poll()).rejects.toThrow("Poll failed: 500");
  });
});

// ============================================================
// ack()
// ============================================================

describe("Poller.ack()", () => {
  it("sends POST to the correct ack URL with auth header", async () => {
    const fetchFn = vi.fn().mockResolvedValue(ackOk()) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    await poller.ack("cmd-123");

    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/commands/cmd-123/ack");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    expect(init.method).toBe("POST");
  });
});

// ============================================================
// start() / stop() — use fake timers
// ============================================================

describe("Poller start/stop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls immediately on start (does not wait for first interval)", async () => {
    const fetchFn = vi.fn().mockResolvedValue(noContent()) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    poller.start();
    // Let the immediate tick microtasks flush (no timer advance needed)
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    poller.stop();
  });

  it("dispatches execute commands to onCommand callback", async () => {
    const msg = makeExecuteMsg();
    const callbacks = makeCallbacks();
    // First call: return execute message; second (ack) returns ok; rest: 204
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onCommand).toHaveBeenCalledWith(msg);
    expect(callbacks.onLaunch).not.toHaveBeenCalled();
    expect(callbacks.onKill).not.toHaveBeenCalled();
    poller.stop();
  });

  it("dispatches launch commands to onLaunch callback", async () => {
    const msg = makeLaunchMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onLaunch).toHaveBeenCalledWith(msg);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
    expect(callbacks.onKill).not.toHaveBeenCalled();
    poller.stop();
  });

  it("passes a launch's inheritFromSessionId through to onLaunch", async () => {
    const msg = makeLaunchMsg({ inheritFromSessionId: "ses_parent01" });
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onLaunch).toHaveBeenCalledWith(expect.objectContaining({ inheritFromSessionId: "ses_parent01" }));
    poller.stop();
  });

  it("dispatches kill commands to onKill callback", async () => {
    const msg = makeKillMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onKill).toHaveBeenCalledWith(msg);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
    expect(callbacks.onLaunch).not.toHaveBeenCalled();
    poller.stop();
  });

  it("dispatches interrupt commands to onInterrupt callback", async () => {
    const msg = makeInterruptMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onInterrupt).toHaveBeenCalledWith(msg);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
    expect(callbacks.onKill).not.toHaveBeenCalled();
    poller.stop();
  });

  it("dispatches compact commands to onCompact callback", async () => {
    const msg = makeCompactMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onCompact).toHaveBeenCalledWith(msg);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
    expect(callbacks.onLaunch).not.toHaveBeenCalled();
    expect(callbacks.onKill).not.toHaveBeenCalled();
    poller.stop();
  });

  it("dispatches quote commands to onQuote callback and acks", async () => {
    const msg = makeQuoteMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onQuote).toHaveBeenCalledWith(msg);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
    const calls = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>;
    expect(calls).toHaveLength(2);
    expect(calls[1]![0]).toBe(`http://localhost:8787/commands/${msg.commandId}/ack`);
    poller.stop();
  });

  it("dispatches quote commands with malformed metadata to onQuote and acks", async () => {
    const msg = {
      commandId: "cmd-quote-malformed",
      chatId: "chat-1",
      commandType: "quote" as const,
      sessionId: "sess-1",
      command: "/quote bad",
      metadata: undefined,
    };
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onQuote).toHaveBeenCalledWith(msg);
    const calls = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>;
    expect(calls).toHaveLength(2);
    expect(calls[1]![0]).toBe(`http://localhost:8787/commands/${msg.commandId}/ack`);
    poller.stop();
  });

  it("acks quote command when onQuote callback is not provided", async () => {
    const msg = makeQuoteMsg();
    const callbacks = makeCallbacks({ onQuote: undefined });
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    const calls = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>;
    expect(calls).toHaveLength(2);
    expect(calls[1]![0]).toBe(`http://localhost:8787/commands/${msg.commandId}/ack`);
    poller.stop();
  });

  it("does not ack quote command when onQuote throws", async () => {
    const msg = makeQuoteMsg();
    const callbacks = makeCallbacks({
      onQuote: vi.fn().mockRejectedValue(new Error("quote failed")),
    });
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    const calls = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>;
    expect(calls).toHaveLength(1); // No ack call
    poller.stop();
  });

  it("acks after successful dispatch", async () => {
    const msg = makeExecuteMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    const calls = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>;
    // Second call should be the ack
    expect(calls).toHaveLength(2);
    expect(calls[1]![0]).toBe(`http://localhost:8787/commands/${msg.commandId}/ack`);
    poller.stop();
  });

  it("does not ack when dispatch throws", async () => {
    const msg = makeExecuteMsg();
    const callbacks = makeCallbacks({
      onCommand: vi.fn().mockRejectedValue(new Error("delivery failed")),
    });
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    const calls = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string]>;
    // Only the poll call should have been made, not the ack
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe("http://localhost:8787/machines/devbox/next?timeout=25");
    poller.stop();
  });

  it("stop() clears the polling interval", async () => {
    const fetchFn = vi.fn().mockResolvedValue(noContent()) as unknown as typeof fetch;
    const poller = new Poller({ ...BASE_CONFIG, pollIntervalMs: 1000 }, makeCallbacks(), { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    const callsBeforeStop = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls.length;

    poller.stop();

    // Advance timers — no more polls should fire
    await vi.advanceTimersByTimeAsync(5000);
    const callsAfterStop = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(callsAfterStop).toBe(callsBeforeStop);
  });

  it("parses messageThreadId off poll response and passes it to callbacks for execute, launch, and mcp_list", async () => {
    const callbacks = makeCallbacks();

    // 1. Execute message with messageThreadId
    const execMsg = { ...makeExecuteMsg(), messageThreadId: 101 };
    const fetchFn1 = makeFetch([() => json200(execMsg), () => ackOk()]);
    const poller1 = new Poller(BASE_CONFIG, callbacks, { fetchFn: fetchFn1 });
    poller1.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onCommand).toHaveBeenCalledWith(expect.objectContaining({
      commandType: "execute",
      messageThreadId: 101,
    }));
    poller1.stop();

    // 2. Launch message with messageThreadId
    const launchMsg = { ...makeLaunchMsg(), messageThreadId: 102 };
    const fetchFn2 = makeFetch([() => json200(launchMsg), () => ackOk()]);
    const poller2 = new Poller(BASE_CONFIG, callbacks, { fetchFn: fetchFn2 });
    poller2.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onLaunch).toHaveBeenCalledWith(expect.objectContaining({
      commandType: "launch",
      messageThreadId: 102,
    }));
    poller2.stop();

    // 3. McpList message with messageThreadId
    const mcpMsg = { ...makeMcpListMsg(), messageThreadId: 103 };
    const fetchFn3 = makeFetch([() => json200(mcpMsg), () => ackOk()]);
    const poller3 = new Poller(BASE_CONFIG, callbacks, { fetchFn: fetchFn3 });
    poller3.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onMcpList).toHaveBeenCalledWith(expect.objectContaining({
      commandType: "mcp_list",
      messageThreadId: 103,
    }));
    poller3.stop();
  });

  it("prevents overlapping polls", async () => {
    const resolvers: Array<() => void> = [];
    let pollCallCount = 0;

    const fetchFn = vi.fn(async () => {
      pollCallCount++;
      // Each call hangs until resolved
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      return noContent();
    }) as unknown as typeof fetch;

    const poller = new Poller({ ...BASE_CONFIG, pollIntervalMs: 100 }, makeCallbacks(), { fetchFn });

    poller.start();
    // Let first tick start (immediate)
    await vi.advanceTimersByTimeAsync(0);
    // Trigger 3 intervals while first tick is still pending
    await vi.advanceTimersByTimeAsync(300);

    // Only one poll should have started (the first one, still pending)
    expect(pollCallCount).toBe(1);

    // Unblock the first poll and stop before more ticks fire
    poller.stop();
    resolvers[0]?.();
    await vi.advanceTimersByTimeAsync(0);
  });
});

// ============================================================
// HTTP methods
// ============================================================

describe("Poller.registerSession()", () => {
  it("sends POST to /sessions/register with correct body", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    await poller.registerSession("sess-abc", "My Session");

    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/sessions/register");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.sessionId).toBe("sess-abc");
    expect(body.machineId).toBe("devbox");
    expect(body.label).toBe("My Session");
  });

  it("omits label when not provided", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    await poller.registerSession("sess-no-label");

    const [, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.label).toBeUndefined();
  });
});

describe("Poller.sendNotification()", () => {
  it("sends POST to /notifications/send with correct body", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    const result = await poller.sendNotification({ sessionId: "sess-1", text: "Hello!", replyMarkup: { inline_keyboard: [] } });

    expect(result.ok).toBe(true);
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/notifications/send");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.sessionId).toBe("sess-1");
    // The worker resolves the chat: none is sent.
    expect(body).not.toHaveProperty("chatId");
    expect(body.text).toBe("Hello!");
    expect(body.media).toBeUndefined();
  });

  it("includes media array in POST body when provided", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    const media = [{ key: "outbound/123/photo.png", mime: "image/png", filename: "photo.png" }];
    await poller.sendNotification({ sessionId: "sess-2", text: "With media!", replyMarkup: { inline_keyboard: [] }, media });

    const [, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.media).toEqual(media);
  });

  it("omits media field when media array is empty", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    await poller.sendNotification({ sessionId: "sess-3", text: "No media!", replyMarkup: { inline_keyboard: [] }, media: [] });

    const [, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.media).toBeUndefined();
  });

  it("includes onTopicUnavailable in POST body when provided", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    await poller.sendNotification({
      sessionId: "sess-1",
      text: "Hello!",
      replyMarkup: { inline_keyboard: [] },
      onTopicUnavailable: "retry",
    });

    const [, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.onTopicUnavailable).toBe("retry");
  });

  it("omits onTopicUnavailable field when undefined", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    await poller.sendNotification({
      sessionId: "sess-1",
      text: "Hello!",
      replyMarkup: { inline_keyboard: [] },
    });

    const [, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.onTopicUnavailable).toBeUndefined();
  });
});

describe("Poller.uploadMedia()", () => {
  it("sends multipart form to /media/upload", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, key: "outbound/123-abc/photo.png" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    const data = new ArrayBuffer(8);
    const result = await poller.uploadMedia("outbound/123-abc/photo.png", data, "image/png", "photo.png");

    expect(result.ok).toBe(true);
    expect(result.key).toBe("outbound/123-abc/photo.png");

    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/media/upload");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    // body is FormData
    expect(init.body).toBeInstanceOf(FormData);
  });

  it("marks a 4xx refusal permanent and a 5xx transient (pigeon-4ogz.23)", async () => {
    const respond = (status: number) =>
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "nope" }), { status, headers: { "Content-Type": "application/json" } }),
      ) as unknown as typeof fetch;

    const refused = await new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: respond(413) })
      .uploadMedia("k", new ArrayBuffer(4), "image/png", "a.png");
    expect(refused).toMatchObject({ ok: false, permanent: true });

    const down = await new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: respond(503) })
      .uploadMedia("k", new ArrayBuffer(4), "image/png", "a.png");
    expect(down).toMatchObject({ ok: false, permanent: false });

    const limited = await new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: respond(429) })
      .uploadMedia("k", new ArrayBuffer(4), "image/png", "a.png");
    expect(limited).toMatchObject({ ok: false, permanent: false });
  });

  it("bounds the upload with a timeout signal", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, key: "k" }), { status: 200 }),
    ) as unknown as typeof fetch;
    await new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn }).uploadMedia("k", new ArrayBuffer(4), "image/png", "a.png");
    const [, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns { ok: false, key: '' } on fetch error", async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error("Network error")) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    const result = await poller.uploadMedia("key", new ArrayBuffer(4), "image/jpeg", "test.jpg");
    expect(result.ok).toBe(false);
    expect(result.key).toBe("");
  });
});

// ============================================================
// editNotification
// ============================================================

describe("Poller.editNotification()", () => {
  it("editNotification calls worker /notifications/edit", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    const result = await poller.editNotification("q:sess:req", "new text", { inline_keyboard: [] });

    expect(result.ok).toBe(true);
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/notifications/edit");
    expect(init.method).toBe("POST");
    expect(String(init.body)).toContain('"notificationId":"q:sess:req"');
  });

  it("editNotification sends correct body fields", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    await poller.editNotification("notif-id", "updated text", { inline_keyboard: [[]] });

    const [, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.notificationId).toBe("notif-id");
    expect(body.text).toBe("updated text");
    expect(body.replyMarkup).toEqual({ inline_keyboard: [[]] });
  });

  it("editNotification returns ok:false on network error", async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error("network error")) as unknown as typeof fetch;
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });

    const result = await poller.editNotification("q:sess:req", "text", { inline_keyboard: [] });
    expect(result.ok).toBe(false);
  });
});

// ============================================================
// New message type dispatch tests (MCP/Model)
// ============================================================

describe("Poller dispatch — mcp_list", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("dispatches mcp_list commands to onMcpList callback", async () => {
    const msg = makeMcpListMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onMcpList).toHaveBeenCalledWith(msg);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
    expect(callbacks.onLaunch).not.toHaveBeenCalled();
    expect(callbacks.onKill).not.toHaveBeenCalled();
    expect(callbacks.onCompact).not.toHaveBeenCalled();
    poller.stop();
  });
});

describe("Poller dispatch — mcp_enable", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("dispatches mcp_enable commands to onMcpEnable callback", async () => {
    const msg = makeMcpEnableMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onMcpEnable).toHaveBeenCalledWith(msg);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
    expect(callbacks.onLaunch).not.toHaveBeenCalled();
    poller.stop();
  });
});

describe("Poller dispatch — mcp_disable", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("dispatches mcp_disable commands to onMcpDisable callback", async () => {
    const msg = makeMcpDisableMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onMcpDisable).toHaveBeenCalledWith(msg);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
    expect(callbacks.onMcpEnable).not.toHaveBeenCalled();
    poller.stop();
  });
});

describe("Poller dispatch — model_list", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("dispatches model_list commands to onModelList callback", async () => {
    const msg = makeModelListMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onModelList).toHaveBeenCalledWith(msg);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
    expect(callbacks.onMcpList).not.toHaveBeenCalled();
    poller.stop();
  });
});

describe("Poller dispatch — model_set", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("dispatches model_set commands to onModelSet callback", async () => {
    const msg = makeModelSetMsg();
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([
      () => json200(msg),
      () => ackOk(),
    ]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onModelSet).toHaveBeenCalledWith(msg);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
    expect(callbacks.onModelList).not.toHaveBeenCalled();
    poller.stop();
  });
});

describe("Poller.sendNotification() rate limits", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sendNotification returns ok: false and retryAfter on rate limit (429)", async () => {
    const poller = new Poller(BASE_CONFIG, makeCallbacks());
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "rate_limited", retryAfter: 17 }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      }),
    );
    (poller as unknown as { fetchFn: typeof fetch }).fetchFn = fetchMock as unknown as typeof fetch;

    const res = await poller.sendNotification({ sessionId: "sess-1", text: "hello", replyMarkup: { inline_keyboard: [] } });
    expect(res).toEqual({
      ok: false,
      kind: "http_error",
      status: 429,
      body: { error: "rate_limited", retryAfter: 17 },
      retryAfter: 17,
    });
  });

  it("strips garbage retryAfter from 429 response body", async () => {
    const poller = new Poller(BASE_CONFIG, makeCallbacks());
    
    const garbagePayloads = [
      { error: "rate_limited", retryAfter: "30" },
      { error: "rate_limited", retryAfter: -5 },
      { error: "rate_limited", retryAfter: 0 },
      { error: "rate_limited", retryAfter: null },
      { error: "rate_limited" },
    ];

    for (const payload of garbagePayloads) {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify(payload), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        }),
      );
      (poller as unknown as { fetchFn: typeof fetch }).fetchFn = fetchMock as unknown as typeof fetch;

      const res = await poller.sendNotification({ sessionId: "sess-1", text: "hello", replyMarkup: { inline_keyboard: [] } });
      expect(res).toEqual({
        ok: false,
        kind: "http_error",
        status: 429,
        body: payload,
      });
    }
  });
});

describe("Poller.sendNotification() structured results", () => {
  it("returns transport_error when fetch throws", async () => {
    const cause = new Error("ECONNREFUSED");
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause }));
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchMock as unknown as typeof fetch });

    const res = await poller.sendNotification({ sessionId: "sess-1", text: "hi", replyMarkup: {} });
    expect(res).toEqual({
      ok: false,
      kind: "transport_error",
      error: "fetch failed",
      cause,
    });
  });

  it("returns http_error with status and parsed body for non-2xx with JSON body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchMock as unknown as typeof fetch });

    const res = await poller.sendNotification({ sessionId: "sess-1", text: "hi", replyMarkup: {} });
    expect(res).toEqual({
      ok: false,
      kind: "http_error",
      status: 401,
      body: { ok: false, error: "Unauthorized" },
    });
  });

  it("returns http_error for non-2xx with NON-JSON body without throwing or misreporting as transport_error", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("<html>502 Bad Gateway</html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchMock as unknown as typeof fetch });

    const res = await poller.sendNotification({ sessionId: "sess-1", text: "hi", replyMarkup: {} });
    expect(res).toEqual({
      ok: false,
      kind: "http_error",
      status: 502,
      body: "<html>502 Bad Gateway</html>",
    });
  });

  it("returns app_rejection for 2xx response where payload ok is false", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: "Chat not found" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchMock as unknown as typeof fetch });

    const res = await poller.sendNotification({ sessionId: "sess-1", text: "hi", replyMarkup: {} });
    expect(res).toEqual({
      ok: false,
      kind: "app_rejection",
      status: 200,
      body: { ok: false, error: "Chat not found" },
    });
  });

  it("returns success with retryAfter on 2xx with ok=true and retryAfter", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, retryAfter: 15 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchMock as unknown as typeof fetch });

    const res = await poller.sendNotification({ sessionId: "sess-1", text: "hi", replyMarkup: {} });
    expect(res).toEqual({
      ok: true,
      kind: "success",
      status: 200,
      body: { ok: true, retryAfter: 15 },
      retryAfter: 15,
    });
  });

  it("returns success on 2xx response with ok=true", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, messageId: 100 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchMock as unknown as typeof fetch });

    const res = await poller.sendNotification({ sessionId: "sess-1", text: "hi", replyMarkup: {} });
    expect(res).toEqual({
      ok: true,
      kind: "success",
      status: 200,
      body: { ok: true, messageId: 100 },
    });
  });
});

describe("Poller.registerSession() structured results", () => {
  it("returns success result on 200 ok=true", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchMock as unknown as typeof fetch });

    const res = await poller.registerSession("sess-1", "Label");
    expect(res).toEqual({
      ok: true,
      kind: "success",
      status: 200,
      body: { ok: true },
    });
  });

  it("returns transport_error when fetch throws", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("DNS failure"));
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchMock as unknown as typeof fetch });

    const res = await poller.registerSession("sess-1");
    expect(res).toEqual({
      ok: false,
      kind: "transport_error",
      error: "DNS failure",
    });
  });

  it("returns http_error on non-2xx status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("Internal Error", { status: 500 }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchMock as unknown as typeof fetch });

    const res = await poller.registerSession("sess-1");
    expect(res).toEqual({
      ok: false,
      kind: "http_error",
      status: 500,
      body: "Internal Error",
    });
  });

  it("returns app_rejection on 200 status with ok=false", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: "invalid session" }), { status: 200 }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchMock as unknown as typeof fetch });

    const res = await poller.registerSession("sess-1");
    expect(res).toEqual({
      ok: false,
      kind: "app_rejection",
      status: 200,
      body: { ok: false, error: "invalid session" },
    });
  });
});

describe("Poller — worker health instrumentation", () => {
  function makeMonitor() {
    const seen: Array<{ endpoint: string; kind: string; status?: number }> = [];
    return {
      seen,
      record(endpoint: "register" | "send", result: { kind: string; status?: number }) {
        seen.push({
          endpoint,
          kind: result.kind,
          ...(typeof result.status === "number" ? { status: result.status } : {}),
        });
      },
    };
  }

  it("reports a registerSession 5xx to the health monitor", async () => {
    const monitor = makeMonitor();
    const fetchMock = vi.fn().mockResolvedValue(new Response("boom", { status: 503 }));
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), {
      fetchFn: fetchMock as unknown as typeof fetch,
      healthMonitor: monitor,
    });

    await poller.registerSession("sess-1");

    expect(monitor.seen).toEqual([{ endpoint: "register", kind: "http_error", status: 503 }]);
  });

  it("reports a sendNotification 5xx to the health monitor", async () => {
    const monitor = makeMonitor();
    const fetchMock = vi.fn().mockResolvedValue(new Response("boom", { status: 500 }));
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), {
      fetchFn: fetchMock as unknown as typeof fetch,
      healthMonitor: monitor,
    });

    await poller.sendNotification({
      sessionId: "sess-1",
      text: "hi",
      replyMarkup: {},
    });

    expect(monitor.seen).toEqual([{ endpoint: "send", kind: "http_error", status: 500 }]);
  });

  it("reports successes too, since only a success can clear an episode", async () => {
    const monitor = makeMonitor();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), {
      fetchFn: fetchMock as unknown as typeof fetch,
      healthMonitor: monitor,
    });

    await poller.registerSession("sess-1");
    await poller.sendNotification({
      sessionId: "sess-1",
      text: "hi",
      replyMarkup: {},
    });

    expect(monitor.seen).toEqual([
      { endpoint: "register", kind: "success", status: 200 },
      { endpoint: "send", kind: "success", status: 200 },
    ]);
  });

  it("still returns the result to the caller when a monitor is wired", async () => {
    const monitor = makeMonitor();
    const fetchMock = vi.fn().mockResolvedValue(new Response("boom", { status: 503 }));
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), {
      fetchFn: fetchMock as unknown as typeof fetch,
      healthMonitor: monitor,
    });

    const res = await poller.sendNotification({
      sessionId: "sess-1",
      text: "hi",
      replyMarkup: {},
    });

    expect(res).toEqual({ ok: false, kind: "http_error", status: 503, body: "boom" });
  });

  it("does NOT report unregisterSession — it is not one of the two watched routes", async () => {
    const monitor = makeMonitor();
    const fetchMock = vi.fn().mockResolvedValue(new Response("boom", { status: 503 }));
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), {
      fetchFn: fetchMock as unknown as typeof fetch,
      healthMonitor: monitor,
    });

    await poller.unregisterSession("sess-1");

    expect(monitor.seen).toEqual([]);
  });

  it("works with no monitor wired at all", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("boom", { status: 503 }));
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), {
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    await expect(poller.registerSession("sess-1")).resolves.toMatchObject({ status: 503 });
  });
});

describe("Poller: inbound action clears unread", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function driveWith(msg: unknown, overrides?: Record<string, unknown>) {
    const seen: string[] = [];
    const callbacks = makeCallbacks({
      onInboundForSession: (id: string) => seen.push(id),
      ...overrides,
    } as Partial<PollerCallbacks>);
    const fetchFn = makeFetch([() => json200(msg), () => ackOk()]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });
    return { seen, callbacks, poller };
  }

  // Answering a question card is a CALLBACK, not a reply -- but it reaches the
  // daemon as an execute command, exactly like a typed reply. Clearing at dispatch
  // rather than in the reply handler is what keeps the badge from contradicting the
  // needs-you pin after the most common interaction of all. Slash commands,
  // interrupts and compactions are user actions on a session too.
  it.each([
    ["execute", makeExecuteMsg({ sessionId: "s1" })],
    ["interrupt", { commandId: "c2", commandType: "interrupt", sessionId: "s2", chatId: "c" }],
    ["compact", { commandId: "c3", commandType: "compact", sessionId: "s3", chatId: "c" }],
    ["kill", { commandId: "c4", commandType: "kill", sessionId: "s4", chatId: "c" }],
    ["model_set", { commandId: "c5", commandType: "model_set", sessionId: "s5", chatId: "c", model: "m" }],
  ])("clears on an inbound %s command", async (_label, msg) => {
    const { seen, poller } = driveWith(msg);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([(msg as { sessionId: string }).sessionId]);
  });

  // A launch has no session yet -- it creates one. Nothing to clear, and reaching
  // for an absent sessionId must not throw inside dispatch.
  it("does not clear for a launch, which carries no session", async () => {
    const { seen, poller } = driveWith(makeLaunchMsg());
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([]);
  });

  it("clears even when the handler throws, because the user still acted", async () => {
    const { seen, poller } = driveWith(makeExecuteMsg({ sessionId: "s7" }), {
      onCommand: vi.fn().mockRejectedValue(new Error("boom")),
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["s7"]);
  });

  // A badge is never worth dropping a command for.
  it("still dispatches when the clear hook itself throws", async () => {
    const callbacks = makeCallbacks({
      onInboundForSession: () => { throw new Error("db gone"); },
    } as Partial<PollerCallbacks>);
    const fetchFn = makeFetch([() => json200(makeExecuteMsg()), () => ackOk()]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onCommand).toHaveBeenCalledTimes(1);
  });

  // Version skew -- the worker deploying a new command type before the daemon knows
  // it -- produces an unrecognised message that warns and returns WITHOUT acking, so
  // it is redelivered until the worker's 24h cleanup. Clearing there would re-clear
  // on every retry, silently marking read whatever arrived in between.
  it("does not clear for an unrecognised command type", async () => {
    const { seen, poller } = driveWith({
      commandId: "c9",
      commandType: "teleport",
      sessionId: "s9",
      chatId: "c",
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([]);
  });

  it("is optional -- a poller wired without it still dispatches", async () => {
    const callbacks = makeCallbacks();
    const fetchFn = makeFetch([() => json200(makeExecuteMsg()), () => ackOk()]);
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onCommand).toHaveBeenCalledTimes(1);
  });
});

describe("Poller.lookupTopics()", () => {
  it("POSTs the ids to /topics/lookup with auth and the caller's signal, returning the map", async () => {
    const topics = { s1: { chatId: "-1001", messageThreadId: 3, state: "open" }, s2: null };
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ topics }), { status: 200 }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch });
    const signal = new AbortController().signal;

    expect(await poller.lookupTopics(["s1", "s2"], signal)).toEqual(topics);

    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/topics/lookup");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    expect(JSON.parse(init.body as string)).toEqual({ sessionIds: ["s1", "s2"] });
    expect(init.signal).toBe(signal);
  });

  it("throws on a non-2xx so the caller can fail open", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("nope", { status: 404 }));
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch });
    await expect(poller.lookupTopics(["s1"])).rejects.toThrow(/404/);
  });

  it("throws when the body has no topics map", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch });
    await expect(poller.lookupTopics(["s1"])).rejects.toThrow();
  });
});

describe("Poller.resolveNamedTopic()", () => {
  it("POSTs key/name (no chat id: the worker resolves it) to /topics/named and returns the thread", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ chatId: "slack:T1", messageThreadId: 9, created: true }), { status: 200 }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch });
    expect(await poller.resolveNamedTopic({ key: "k", name: "n", staleThreadId: 3 })).toEqual({
      messageThreadId: 9,
      created: true,
      chatId: "slack:T1",
    });
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/topics/named");
    expect(JSON.parse(init.body as string)).toEqual({ key: "k", name: "n", staleThreadId: 3 });
  });

  it("does not surface a numeric (pre-deletion) chat id", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ chatId: "-100123", messageThreadId: 9, created: false }), { status: 200 }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch });
    expect(await poller.resolveNamedTopic({ key: "k", name: "n" })).toEqual({ messageThreadId: 9, created: false });
  });

  it("throws on non-2xx or a bad body", async () => {
    const f1 = vi.fn().mockResolvedValue(new Response("{}", { status: 502 }));
    await expect(new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: f1 as unknown as typeof fetch }).resolveNamedTopic({ key: "k", name: "n" })).rejects.toThrow();
    const f2 = vi.fn().mockResolvedValue(new Response(JSON.stringify({ messageThreadId: "x" }), { status: 200 }));
    await expect(new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: f2 as unknown as typeof fetch }).resolveNamedTopic({ key: "k", name: "n" })).rejects.toThrow();
  });
});

describe("Poller.bindNamedTopic()", () => {
  it("POSTs sessionId/key/name (no chat id) to /topics/named/bind and returns the thread", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ chatId: "slack:T1", messageThreadId: 17, created: false, bound: true, sessionId: "ses_1" }),
        { status: 200 },
      ),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch });
    const result = await poller.bindNamedTopic({ sessionId: "ses_1", key: "k1", name: "Topic 1" });
    expect(result).toEqual({ messageThreadId: 17, chatId: "slack:T1" });
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/topics/named/bind");
    expect(init.headers).toMatchObject({
      Authorization: `Bearer ${BASE_CONFIG.apiKey}`,
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body as string)).toEqual({
      sessionId: "ses_1",
      key: "k1",
      name: "Topic 1",
    });
  });

  it("throws when bound is not true, or on non-2xx", async () => {
    // Missing or false bound flag
    const f1 = vi.fn().mockResolvedValue(new Response(JSON.stringify({ messageThreadId: 17, bound: false }), { status: 200 }));
    await expect(new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: f1 as unknown as typeof fetch }).bindNamedTopic({ sessionId: "ses_1", key: "k1", name: "Topic 1" })).rejects.toThrow();

    // 409 session not registered
    const f2 = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "session not registered" }), { status: 409 }));
    await expect(new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: f2 as unknown as typeof fetch }).bindNamedTopic({ sessionId: "ses_1", key: "k1", name: "Topic 1" })).rejects.toThrow("session not registered");
  });
});

describe("Poller.unbindNamedTopic()", () => {
  it("POSTs sessionId to /topics/named/unbind and returns unbound count", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ unbound: 1 }), { status: 200 }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch });
    const result = await poller.unbindNamedTopic("ses_1");
    expect(result).toEqual({ unbound: 1 });
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/topics/named/unbind");
    expect(init.headers).toMatchObject({
      Authorization: `Bearer ${BASE_CONFIG.apiKey}`,
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body as string)).toEqual({ sessionId: "ses_1" });
  });

  it("throws on non-2xx or invalid response body", async () => {
    const f1 = vi.fn().mockResolvedValue(new Response("{}", { status: 502 }));
    await expect(new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: f1 as unknown as typeof fetch }).unbindNamedTopic("ses_1")).rejects.toThrow();

    const f2 = vi.fn().mockResolvedValue(new Response(JSON.stringify({ unbound: "not a number" }), { status: 200 }));
    await expect(new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: f2 as unknown as typeof fetch }).unbindNamedTopic("ses_1")).rejects.toThrow();
  });
});

describe("Poller.renameTopic()", () => {
  it("POSTs sessionId, title, and dir to /topics/rename and returns the parsed 200 body", async () => {
    const responseBody = { renamed: true, name: "New Title · ~/repo" };
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(responseBody), { status: 200 }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch });
    const signal = new AbortController().signal;

    const result = await poller.renameTopic(
      { sessionId: "ses_1", title: "New Title", dir: "~/repo" },
      signal,
    );

    expect(result).toEqual(responseBody);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/topics/rename");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({
      sessionId: "ses_1",
      title: "New Title",
      dir: "~/repo",
    });
    expect(init.signal).toBe(signal);
  });

  it("throws Error('topics/rename returned <status>: <error>') on non-200 with error body", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "unknown_session" }), { status: 404 }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch });

    await expect(
      poller.renameTopic({ sessionId: "ses_1", title: "New Title", dir: "~/repo" }),
    ).rejects.toMatchObject({
      message: "topics/rename returned 404: unknown_session",
      status: 404,
      workerError: "unknown_session",
    });
  });

  it("throws Error('topics/rename returned <status>: <error>') on non-200 without json error", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" }),
    );
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch });

    await expect(
      poller.renameTopic({ sessionId: "ses_1", title: "New Title", dir: "~/repo" }),
    ).rejects.toThrow("topics/rename returned 502: Bad Gateway");
  });
});

describe("Poller: unregisterSession immediate flag (pigeon-xehy)", () => {
  function capture() {
    const bodies: unknown[] = [];
    const fetchFn = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    });
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), {
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    return { bodies, poller };
  }

  it("omits `immediate` by default, so janitorial unregisters defer the topic close", async () => {
    const { bodies, poller } = capture();

    await poller.unregisterSession("sess-defer");

    expect(bodies[0]).toEqual({ sessionId: "sess-defer" });
  });

  it("sends `immediate: true` when an interactive caller asks for it", async () => {
    const { bodies, poller } = capture();

    await poller.unregisterSession("sess-kill", { immediate: true });

    expect(bodies[0]).toEqual({ sessionId: "sess-kill", immediate: true });
  });
});

describe("Poller: unregisterSession timeout (pigeon-4ogz.21)", () => {
  it("defaults to a bounded wait", () => {
    expect(UNREGISTER_TIMEOUT_MS).toBeGreaterThan(0);
    expect(UNREGISTER_TIMEOUT_MS).toBeLessThanOrEqual(20_000);
  });

  it("gives up on a hung worker call and reports a transport error instead of hanging", async () => {
    let seenSignal: AbortSignal | undefined;
    const fetchFn = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      seenSignal = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    });
    const poller = new Poller(BASE_CONFIG, makeCallbacks(), {
      fetchFn: fetchFn as unknown as typeof fetch,
      unregisterTimeoutMs: 20,
    });

    const result = await poller.unregisterSession("sess-hung", { immediate: true });

    expect(seenSignal).toBeDefined();
    expect(result).toMatchObject({ ok: false, kind: "transport_error" });
  });
});

describe("Poller dispatch — tag commands", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const cases: Array<[TagMessage, keyof PollerCallbacks]> = [
    [{ commandId: "cmd-t1", commandType: "tag_top", sessionId: "sess-1", chatId: "chat-1" }, "onTagTop"],
    [{ commandId: "cmd-t2", commandType: "tag_list", sessionId: "sess-1", chatId: "chat-1" }, "onTagList"],
    [
      { commandId: "cmd-t3", commandType: "tag_set", sessionId: "sess-1", chatId: "chat-1", targetSessionId: "sess-9", tag: "billing" },
      "onTagSet",
    ],
    [
      { commandId: "cmd-t4", commandType: "tag_set_dir", sessionId: "sess-1", chatId: "chat-1", pattern: "/home/dev/projects/mono/*", tag: "fbm" },
      "onTagSetDir",
    ],
  ];

  for (const [msg, callbackName] of cases) {
    it(`dispatches ${msg.commandType} to ${callbackName}`, async () => {
      const callbacks = makeCallbacks();
      const fetchFn = makeFetch([() => json200(msg), () => ackOk()]);
      const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });

      poller.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(callbacks[callbackName]).toHaveBeenCalledWith(msg);
      expect(callbacks.onCommand).not.toHaveBeenCalled();
      poller.stop();
    });
  }

  it("acks a tag command, so it is not redelivered every lease expiry", async () => {
    const acked: string[] = [];
    const callbacks = makeCallbacks();
    const fetchFn = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes("/next")) {
        return Promise.resolve(
          new Response(JSON.stringify(cases[0]![0]), { status: 200, headers: { "content-type": "application/json" } }),
        );
      }
      acked.push(String(url));
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    });
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn: fetchFn as unknown as typeof fetch });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(acked.some((u) => u.includes("cmd-t1"))).toBe(true);
    poller.stop();
  });

  it("gracefully handles and acks a stale tag_set_dir command even without onTagSetDir callback", async () => {
    const acked: string[] = [];
    const callbacks = makeCallbacks();
    delete callbacks.onTagSetDir;
    const staleMsg = {
      commandId: "cmd-stale-dir",
      commandType: "tag_set_dir" as const,
      sessionId: "sess-1",
      pattern: "/home/dev/projects/mono/*",
      tag: "fbm",
    };
    const fetchFn = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes("/next")) {
        return Promise.resolve(
          new Response(JSON.stringify(staleMsg), { status: 200, headers: { "content-type": "application/json" } }),
        );
      }
      acked.push(String(url));
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    });
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn: fetchFn as unknown as typeof fetch });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(acked.some((u) => u.includes("cmd-stale-dir"))).toBe(true);
    poller.stop();
  });

  it("dispatches stale tag_set_dir to onTagSetDir which can reply and acks", async () => {
    const acked: string[] = [];
    const replies: string[] = [];
    const callbacks = makeCallbacks();
    callbacks.onTagSetDir = vi.fn().mockImplementation(async (_msg) => {
      replies.push("/tag dir was removed; tag sessions individually");
    });
    const staleMsg = {
      commandId: "cmd-stale-dir-reply",
      commandType: "tag_set_dir" as const,
      sessionId: "sess-1",
      pattern: "/home/dev/projects/mono/*",
      tag: "fbm",
    };
    const fetchFn = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes("/next")) {
        return Promise.resolve(
          new Response(JSON.stringify(staleMsg), { status: 200, headers: { "content-type": "application/json" } }),
        );
      }
      acked.push(String(url));
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    });
    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn: fetchFn as unknown as typeof fetch });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(callbacks.onTagSetDir).toHaveBeenCalledWith(staleMsg);
    expect(replies).toEqual(["/tag dir was removed; tag sessions individually"]);
    expect(acked.some((u) => u.includes("cmd-stale-dir-reply"))).toBe(true);
    poller.stop();
  });
});

describe("Poller remote launch items (pigeon-k0qn.17)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("pollNext() returns launches array and strips it from msg", async () => {
    const rawLaunch = { item: "launch", launch_id: "ln-1", from: "ses_1", directory: "/tmp", prompt: "hi" };
    const command = makeExecuteMsg();
    const fetchFn = vi.fn().mockResolvedValue(
      json200({
        ...command,
        swarm: [{ item: "message", msg_id: "m-1" }],
        launches: [rawLaunch],
      }),
    ) as unknown as typeof fetch;

    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });
    const { msg, swarm, launches } = await poller.pollNext();

    expect(launches).toEqual([rawLaunch]);
    expect(swarm).toHaveLength(1);
    expect(msg).toEqual(command);
    expect((msg as Record<string, unknown> | null)?.launches).toBeUndefined();
    expect((msg as Record<string, unknown> | null)?.swarm).toBeUndefined();
  });

  it("pollNext() returns empty launches on 204 or when body has no launches", async () => {
    const fetch204 = vi.fn().mockResolvedValue(noContent()) as unknown as typeof fetch;
    const poller204 = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetch204 });
    const res204 = await poller204.pollNext();
    expect(res204.launches).toEqual([]);

    const fetchNoLaunches = vi.fn().mockResolvedValue(json200({ ...makeExecuteMsg() })) as unknown as typeof fetch;
    const pollerNoLaunches = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchNoLaunches });
    const resNoLaunches = await pollerNoLaunches.pollNext();
    expect(resNoLaunches.launches).toEqual([]);
  });

  it("pollNext() returns launches when body has no commandId", async () => {
    const rawLaunch = { item: "launch_result", result_id: "r-1", launch_id: "ln-1" };
    const fetchFn = vi.fn().mockResolvedValue(
      json200({
        launches: [rawLaunch],
      }),
    ) as unknown as typeof fetch;

    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });
    const { msg, swarm, launches } = await poller.pollNext();

    expect(msg).toBeNull();
    expect(swarm).toEqual([]);
    expect(launches).toEqual([rawLaunch]);
  });

  it("calls callbacks in order: onRelayItems -> onLaunchItems -> command dispatch", async () => {
    const callOrder: string[] = [];
    const rawRelay = { item: "message", msg_id: "m-1" };
    const rawLaunch = { item: "launch", launch_id: "ln-1" };
    const msg = makeExecuteMsg();

    const onRelayItems = vi.fn(async () => {
      callOrder.push("relay");
    });
    const onLaunchItems = vi.fn(async () => {
      callOrder.push("launch");
    });
    const onCommand = vi.fn(async () => {
      callOrder.push("command");
    });

    const callbacks = makeCallbacks({
      onRelayItems,
      onLaunchItems,
      onCommand,
    });

    const fetchFn = makeFetch([
      () =>
        json200({
          ...msg,
          swarm: [rawRelay],
          launches: [rawLaunch],
        }),
      () => ackOk(),
    ]);

    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(onRelayItems).toHaveBeenCalledWith([rawRelay]);
    expect(onLaunchItems).toHaveBeenCalledWith([rawLaunch]);
    expect(onCommand).toHaveBeenCalledWith(msg);
    expect(callOrder).toEqual(["relay", "launch", "command"]);
    poller.stop();
  });

  it("a throwing onLaunchItems does not cost the command (dispatched and acked)", async () => {
    const rawLaunch = { item: "launch", launch_id: "ln-1" };
    const msg = makeExecuteMsg();
    const acked: string[] = [];

    const onLaunchItems = vi.fn().mockRejectedValue(new Error("launch processing exploded"));
    const onCommand = vi.fn().mockResolvedValue(undefined);

    const callbacks = makeCallbacks({
      onLaunchItems,
      onCommand,
    });

    const fetchFn = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes("/next")) {
        return Promise.resolve(
          json200({
            ...msg,
            launches: [rawLaunch],
          }),
        );
      }
      if (String(url).includes("/ack")) {
        acked.push(String(url));
        return Promise.resolve(ackOk());
      }
      return Promise.resolve(noContent());
    });

    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn: fetchFn as unknown as typeof fetch });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(onLaunchItems).toHaveBeenCalledWith([rawLaunch]);
    expect(onCommand).toHaveBeenCalledWith(msg);
    expect(acked.some((u) => u.includes("cmd-1"))).toBe(true);
    poller.stop();
  });

  it("does not call onLaunchItems when launches is empty", async () => {
    const onLaunchItems = vi.fn().mockResolvedValue(undefined);
    const callbacks = makeCallbacks({ onLaunchItems });

    const fetchFn = makeFetch([
      () => json200({ ...makeExecuteMsg() }),
      () => ackOk(),
    ]);

    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(onLaunchItems).not.toHaveBeenCalled();
    poller.stop();
  });

  it("calls onLaunchItems on a tick where pollNext returns no command but has launches", async () => {
    const rawLaunch = {
      item: "launch",
      from_machine: "devbox",
      launch_id: "rl_001",
      from: "ses_sender",
      directory: "/home/dev/projects/pigeon",
      prompt: "test",
      tag: null,
      expires_at: Date.now() + 60_000,
    };
    const onLaunchItems = vi.fn().mockResolvedValue(undefined);
    const onCommand = vi.fn().mockResolvedValue(undefined);
    const callbacks = makeCallbacks({ onLaunchItems, onCommand });

    const fetchFn = makeFetch([
      () =>
        new Response(JSON.stringify({ launches: [rawLaunch] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ]);

    const poller = new Poller(BASE_CONFIG, callbacks, { fetchFn });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(onLaunchItems).toHaveBeenCalledWith([rawLaunch]);
    expect(onCommand).not.toHaveBeenCalled();
    poller.stop();
  });
});

describe("Poller.lookupSessionOwner() (pigeon-k0qn.2)", () => {
  const mk = (res: Response) => {
    const fetchFn = vi.fn().mockResolvedValue(res);
    return { fetchFn, poller: new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch }) };
  };

  it("GETs /sessions/:id/owner with auth and the caller's signal", async () => {
    const { fetchFn, poller } = mk(new Response(JSON.stringify({ machine_id: "cloudbox", last_seen: 42 }), { status: 200 }));
    const signal = new AbortController().signal;
    expect(await poller.lookupSessionOwner("ses_a b", signal)).toEqual({ machineId: "cloudbox", lastSeen: 42 });
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/sessions/ses_a%20b/owner");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    expect(init.signal).toBe(signal);
  });

  it("404 (unknown session, or an old worker without the route) -> null", async () => {
    const { poller } = mk(new Response("nope", { status: 404 }));
    expect(await poller.lookupSessionOwner("ses_x")).toBeNull();
  });

  it("throws on other non-2xx and on a malformed body", async () => {
    await expect(mk(new Response("x", { status: 503 })).poller.lookupSessionOwner("ses_x")).rejects.toThrow(/503/);
    await expect(
      mk(new Response(JSON.stringify({ machine_id: 1 }), { status: 200 })).poller.lookupSessionOwner("ses_x"),
    ).rejects.toThrow(/malformed/);
  });
});

describe("Poller.listRemoteSessions() (pigeon-k0qn.9)", () => {
  const mk = (res: Response) => {
    const fetchFn = vi.fn().mockResolvedValue(res);
    return { fetchFn, poller: new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn: fetchFn as unknown as typeof fetch }) };
  };
  const listing = {
    machine_id: "cloudbox",
    sessions: [{ session_id: "ses_onDevbox01", machine_id: "devbox", label: "pigeon", updated_at: 42 }],
    machines: [{ machine_id: "devbox", relay: "not_accepted", last_poll_at: 40 }],
    truncated: false,
  };

  it("GETs /sessions/remote with auth, the limit and the caller's signal, and returns the listing", async () => {
    const { fetchFn, poller } = mk(new Response(JSON.stringify(listing), { status: 200 }));
    const signal = new AbortController().signal;
    expect(await poller.listRemoteSessions(25, signal)).toEqual({ ok: true, listing });
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/sessions/remote?limit=25");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    expect(init.signal).toBe(signal);
  });

  it("omits limit when none is given", async () => {
    const { fetchFn, poller } = mk(new Response(JSON.stringify(listing), { status: 200 }));
    await poller.listRemoteSessions(undefined);
    expect((fetchFn.mock.calls[0] as [string])[0]).toBe("http://localhost:8787/sessions/remote");
  });

  it("reports a non-2xx as {ok:false} with the status and the worker's error code", async () => {
    const { poller } = mk(new Response(JSON.stringify({ error: "machine_credential_required" }), { status: 401 }));
    expect(await poller.listRemoteSessions(undefined)).toEqual({ ok: false, status: 401, error: "machine_credential_required" });
    const old = mk(new Response("Not found", { status: 404 })).poller;
    expect(await old.listRemoteSessions(undefined)).toEqual({ ok: false, status: 404, error: null });
  });

  it("throws on a malformed 2xx body", async () => {
    await expect(
      mk(new Response(JSON.stringify({ sessions: "x" }), { status: 200 })).poller.listRemoteSessions(undefined),
    ).rejects.toThrow(/malformed/);
  });
});

describe("Poller.ensureTopic() (pigeon-ailu)", () => {
  const mk = (
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
    healthMonitor?: { record: ReturnType<typeof vi.fn> },
  ) => {
    const fetchFn = vi.fn(handler);
    return {
      fetchFn,
      poller: new Poller(BASE_CONFIG, makeCallbacks(), {
        fetchFn: fetchFn as unknown as typeof fetch,
        ...(healthMonitor ? { healthMonitor: healthMonitor as unknown as import("../src/worker/worker-health").WorkerHealthMonitor } : {}),
      }),
    };
  };

  it("POSTs /topics/ensure with auth and returns ok result without recording healthMonitor", async () => {
    const healthMonitor = { record: vi.fn() };
    const { fetchFn, poller } = mk(
      () =>
        Response.json({
          ok: true,
          chatId: "slack:T1",
          messageThreadId: 1099511627777,
          url: "https://ws.slack.com/archives/C123",
          name: "fix bug · ~/proj",
        }),
      healthMonitor,
    );
    const signal = new AbortController().signal;
    const res = await poller.ensureTopic(
      { sessionId: "gse_1", dir: "/home/dev/proj", title: "fix bug", provisional: true },
      signal,
    );
    expect(res).toEqual({
      ok: true,
      chatId: "slack:T1",
      messageThreadId: 1099511627777,
      url: "https://ws.slack.com/archives/C123",
      name: "fix bug · ~/proj",
    });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("http://localhost:8787/topics/ensure");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(init?.signal).toBe(signal);
    expect(JSON.parse(String(init?.body))).toEqual({
      sessionId: "gse_1",
      dir: "/home/dev/proj",
      title: "fix bug",
      provisional: true,
    });
    expect(healthMonitor.record).not.toHaveBeenCalled();
  });

  it("returns null url/name when omitted on 200 and rejects malformed 200 bodies", async () => {
    const okRes = await mk(() =>
      Response.json({ ok: true, chatId: "slack:T1", messageThreadId: 42 }),
    ).poller.ensureTopic({ sessionId: "gse_1", dir: "/tmp" });
    expect(okRes).toEqual({ ok: true, chatId: "slack:T1", messageThreadId: 42, url: null, name: null });

    const badRes = await mk(() =>
      Response.json({ ok: true, chatId: 123, messageThreadId: "x" }),
    ).poller.ensureTopic({ sessionId: "gse_1", dir: "/tmp" });
    expect(badRes).toEqual({ ok: false, error: "unexpected response from POST /topics/ensure" });
  });

  it("formats 502 topic_unavailable with reason and provider createError", async () => {
    const res1 = await mk(() =>
      Response.json(
        {
          ok: false,
          error: "topic_unavailable",
          reason: "create_failed",
          createError: { description: "name_taken" },
        },
        { status: 502 },
      ),
    ).poller.ensureTopic({ sessionId: "gse_1", dir: "/tmp" });
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.error).toContain("topic_unavailable");
      expect(res1.error).toContain("create_failed");
      expect(res1.error).toContain("name_taken");
    }

    const res2 = await mk(() =>
      Response.json(
        {
          ok: false,
          error: "topic_unavailable",
          reason: "create_failed",
          createError: { error: "slack_500" },
        },
        { status: 502 },
      ),
    ).poller.ensureTopic({ sessionId: "gse_1", dir: "/tmp" });
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.error).toContain("slack_500");
    }
  });

  it("formats 429 rate_limited including retryAfter", async () => {
    const res = await mk(() =>
      Response.json({ ok: false, error: "rate_limited", retryAfter: 17 }, { status: 429 }),
    ).poller.ensureTopic({ sessionId: "gse_1", dir: "/tmp" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("rate_limited");
      expect(res.error).toContain("17");
    }
  });

  it("distinguishes 404 old worker from 404 unknown_session", async () => {
    const oldWorker = await mk(() => new Response("Not Found", { status: 404 })).poller.ensureTopic({
      sessionId: "gse_1",
      dir: "/tmp",
    });
    expect(oldWorker).toEqual({ ok: false, error: "worker does not support POST /topics/ensure (404)" });

    const unknownSession = await mk(() =>
      Response.json({ error: "unknown_session" }, { status: 404 }),
    ).poller.ensureTopic({ sessionId: "gse_1", dir: "/tmp" });
    expect(unknownSession).toEqual({ ok: false, error: "unknown_session" });
  });

  it("catches network errors without throwing and does not touch healthMonitor", async () => {
    const healthMonitor = { record: vi.fn() };
    const res = await mk(() => {
      throw new TypeError("fetch failed");
    }, healthMonitor).poller.ensureTopic({ sessionId: "gse_1", dir: "/tmp" });
    expect(res).toEqual({ ok: false, error: "fetch failed" });
    expect(healthMonitor.record).not.toHaveBeenCalled();
  });
});

// ============================================================
// Long polling (pigeon-xpfl)
// ============================================================

describe("Poller long polling (pigeon-xpfl)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("omits ?timeout= when longPollTimeoutSec is 0", async () => {
    const fetchFn = vi.fn().mockResolvedValue(noContent()) as unknown as typeof fetch;
    const poller = new Poller({ ...BASE_CONFIG, longPollTimeoutSec: 0 }, makeCallbacks(), { fetchFn });

    await poller.poll();

    expect(fetchFn).toHaveBeenCalledWith(
      "http://localhost:8787/machines/devbox/next",
      expect.any(Object),
    );
  });

  it("reconnects quickly after a held 25s long poll returns 204", async () => {
    let calls = 0;
    const fetchFn = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          calls++;
          setTimeout(() => resolve(noContent()), 25_000);
        }),
    ) as unknown as typeof fetch;

    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });
    poller.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    // Worker finishes 25s hold
    await vi.advanceTimersByTimeAsync(25_000);
    expect(calls).toBe(1);

    // Next poll opens after LONG_POLL_RECONNECT_DELAY_MS (100ms), NOT after 5000ms
    await vi.advanceTimersByTimeAsync(LONG_POLL_RECONNECT_DELAY_MS);
    expect(calls).toBe(2);

    poller.stop();
  });

  it("does not tight-loop when an older worker ignores ?timeout=25 and returns 204 immediately", async () => {
    const fetchFn = vi.fn().mockResolvedValue(noContent()) as unknown as typeof fetch;
    const poller = new Poller({ ...BASE_CONFIG, pollIntervalMs: 5000 }, makeCallbacks(), { fetchFn });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);

    // At 4999ms, still only 1 call
    await vi.advanceTimersByTimeAsync(4999);
    expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);

    // At 5000ms, 2nd call fires
    await vi.advanceTimersByTimeAsync(1);
    expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(2);

    poller.stop();
  });

  it("stop() aborts the in-flight poll request", async () => {
    let capturedSignal: AbortSignal | undefined;
    const fetchFn = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    }) as unknown as typeof fetch;

    const poller = new Poller(BASE_CONFIG, makeCallbacks(), { fetchFn });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(capturedSignal?.aborted).toBe(false);
    poller.stop();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("aborts a hung long poll after timeout + overhead and backs off before retrying", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const fetchFn = vi.fn((_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    }) as unknown as typeof fetch;

    const poller = new Poller(
      { ...BASE_CONFIG, pollIntervalMs: 5000, longPollTimeoutSec: 25 },
      makeCallbacks(),
      { fetchFn },
    );
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    // Client-side fetch timeout fires at 25s + 15s = 40s
    await vi.advanceTimersByTimeAsync(25_000 + LONG_POLL_FETCH_OVERHEAD_MS);
    expect(signals[0]?.aborted).toBe(true);

    // Retries after pollIntervalMs (5s) error backoff
    await vi.advanceTimersByTimeAsync(5000);
    expect(signals).toHaveLength(2);

    poller.stop();
  });
});
