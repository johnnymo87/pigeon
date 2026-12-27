import { describe, expect, it, vi } from "vitest";
import { createQuoteHandler } from "../src/goose/quote-command";
import { GooseProtocolError } from "../src/goose/acp-client";
import { QuoteUnsupportedError, type QuoteResult } from "../src/goose/quote-types";
import type { QuoteMessage } from "../src/worker/poller";
import type { SessionRecord } from "../src/storage/types";
import type { UpsertOutboxInput } from "../src/storage/outbox-repo";

function makeMessage(overrides: Partial<QuoteMessage> = {}): QuoteMessage {
  return {
    commandId: "cmd_12345",
    commandType: "quote",
    sessionId: "ses_goose_1",
    chatId: "C12345",
    metadata: {
      pick: { kind: "since" },
      full: false,
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: "ses_goose_1",
    ppid: null,
    pid: null,
    startTime: null,
    lastHumanMsgId: null,
    notify: true,
    ptyPath: null,
    nvimSocket: null,
    backendProtocolVersion: null,
    pullSources: [],
    label: "my-session-label",
    title: "My Session Title",
    state: "running",
    backendKind: "goose-acp",
    backendEndpoint: "ws://127.0.0.1:4000/acp",
    backendAuthToken: "secret-token",
    backendSessionId: "native_goose_1",
    boundTopicKey: null,
    cwd: "/home/dev/project",
    createdAt: 1000,
    updatedAt: 1000,
    lastSeen: 1000,
    expiresAt: 2000,
    ...overrides,
  };
}

function makeQuoteResult(overrides: Partial<QuoteResult> = {}): QuoteResult {
  return {
    summary: "Trimmed 2 lines",
    replies: [
      {
        header: "# 11-24 13:00 · ask",
        passages: [["Line 1", "Line 2"], ["Line 3"]],
        inProgress: false,
      },
    ],
    notices: [],
    warnings: [],
    empty: null,
    model: "claude-opus-5-5",
    ...overrides,
  };
}

describe("createQuoteHandler", () => {
  it("returns quickly while run() proceeds detached", async () => {
    let resolveQuote!: (res: QuoteResult) => void;
    const quotePromise = new Promise<QuoteResult>((resolve) => {
      resolveQuote = resolve;
    });

    const quoteSpy = vi.fn().mockReturnValue(quotePromise);
    const client = {
      isHonk: true,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: quoteSpy,
      close: vi.fn(),
    };

    const outbox: UpsertOutboxInput[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => client,
      reply: vi.fn().mockResolvedValue(undefined),
      upsertOutbox: (input: UpsertOutboxInput) => outbox.push(input),
      machineId: "devbox",
    });

    const msg = makeMessage();
    const handlePromise = handler(msg);

    // handler resolves quickly before quote completes
    await expect(handlePromise).resolves.toBeUndefined();
    expect(outbox).toHaveLength(0);

    // now complete the quote call
    resolveQuote(makeQuoteResult());
    // wait a tick for detached run to complete
    await new Promise((r) => setTimeout(r, 10));

    expect(client.close).toHaveBeenCalledTimes(1);
    expect(outbox).toHaveLength(2);
  });

  it("ignores redelivered command id seen in the last hour", async () => {
    const replies: string[] = [];
    const createClient = vi.fn();
    let currentTime = 10_000;

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient,
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: vi.fn(),
      machineId: "devbox",
      now: () => currentTime,
    });

    const msg = makeMessage({ commandId: "cmd_repeat" });
    await handler(msg);
    await handler(msg);

    expect(createClient).toHaveBeenCalledTimes(1);

    // after > 1 hour, command id is accepted again
    currentTime += 3_600_001;
    await handler(msg);
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it("validates metadata and replies 'Malformed /quote' on bad metadata", async () => {
    const replies: string[] = [];
    const createClient = vi.fn();

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient,
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: vi.fn(),
      machineId: "devbox",
    });

    const msg = makeMessage({ metadata: { pick: { kind: "invalid" as any }, full: false } });
    await handler(msg);

    expect(replies).toEqual(["Malformed /quote"]);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("replies 'Session not found' when session does not exist", async () => {
    const replies: string[] = [];
    const handler = createQuoteHandler({
      getSession: () => null,
      createClient: vi.fn(),
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: vi.fn(),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(replies).toEqual(["Session not found"]);
  });

  it("replies '/quote works only for goose sessions for now.' for non-goose backend", async () => {
    const replies: string[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession({ backendKind: "opencode" }),
      createClient: vi.fn(),
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: vi.fn(),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(replies).toEqual(["/quote works only for goose sessions for now."]);
  });

  it("replies naming backendEndpoint when backendEndpoint is missing", async () => {
    const replies: string[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession({ backendEndpoint: null }),
      createClient: vi.fn(),
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: vi.fn(),
      machineId: "devbox",
    });

    await handler(makeMessage({ sessionId: "ses_goose_1" }));
    await new Promise((r) => setTimeout(r, 10));

    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("backendEndpoint");
    expect(replies[0]).toContain("ses_goose_1");
  });

  it("replies bare goose warning if client.isHonk is false and closes client", async () => {
    const replies: string[] = [];
    const client = {
      isHonk: false,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: vi.fn(),
      close: vi.fn(),
    };

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => client,
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: vi.fn(),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(client.connect).toHaveBeenCalled();
    expect(client.quote).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(replies).toEqual(["this session is on bare goose, not honkd; /quote needs honkd"]);
  });

  it("derives tag from boundTopicKey matching stallwatch:<tag>", async () => {
    const client = {
      isHonk: true,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: vi.fn().mockResolvedValue(makeQuoteResult()),
      close: vi.fn(),
    };

    const handler = createQuoteHandler({
      getSession: () => makeSession({ boundTopicKey: "stallwatch:my-program" }),
      createClient: () => client,
      reply: vi.fn(),
      upsertOutbox: vi.fn(),
      machineId: "devbox",
    });

    await handler(makeMessage({ commandId: "cmd_tagged" }));
    await new Promise((r) => setTimeout(r, 10));

    expect(client.quote).toHaveBeenCalledWith(
      expect.objectContaining({
        tag: "my-program",
        sessionId: "native_goose_1",
        quoteId: "cmd_tagged",
      }),
      { timeoutMs: 600_000 },
    );
  });

  it("omits tag when boundTopicKey is null or not a stallwatch tag", async () => {
    const client = {
      isHonk: true,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: vi.fn().mockResolvedValue(makeQuoteResult()),
      close: vi.fn(),
    };

    const handler = createQuoteHandler({
      getSession: () => makeSession({ boundTopicKey: null }),
      createClient: () => client,
      reply: vi.fn(),
      upsertOutbox: vi.fn(),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(client.quote).toHaveBeenCalledWith(
      expect.not.objectContaining({ tag: expect.anything() }),
      { timeoutMs: 600_000 },
    );
  });

  it("handles QuoteUnsupportedError with version message", async () => {
    const replies: string[] = [];
    const client = {
      isHonk: true,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: vi.fn().mockRejectedValue(new QuoteUnsupportedError()),
      close: vi.fn(),
    };

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => client,
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: vi.fn(),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(client.close).toHaveBeenCalledTimes(1);
    expect(replies).toEqual([
      "honkd on devbox does not support /quote yet (needs honk-9qf.31.7).",
    ]);
  });

  it("handles other errors from client.quote", async () => {
    const replies: string[] = [];
    const client = {
      isHonk: true,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: vi.fn().mockRejectedValue(new Error("socket timeout")),
      close: vi.fn(),
    };

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => client,
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: vi.fn(),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(client.close).toHaveBeenCalledTimes(1);
    expect(replies).toEqual(["/quote failed: socket timeout"]);
  });

  it("calls close() and sends a '/quote failed: …' reply when client.connect() rejects", async () => {
    const replies: string[] = [];
    const client = {
      isHonk: true,
      connect: vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:4000")),
      quote: vi.fn(),
      close: vi.fn(),
    };

    const outbox: UpsertOutboxInput[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => client,
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: (input: UpsertOutboxInput) => outbox.push(input),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(client.close).toHaveBeenCalledTimes(1);
    expect(client.quote).not.toHaveBeenCalled();
    expect(outbox).toHaveLength(0);
    expect(replies).toEqual(["/quote failed: connect ECONNREFUSED 127.0.0.1:4000"]);
  });

  it("times out hung client.connect() after 10_000 ms, sends '/quote failed: …', and closes client", async () => {
    vi.useFakeTimers();
    try {
      const replies: string[] = [];
      const client = {
        isHonk: true,
        connect: vi.fn().mockReturnValue(new Promise(() => {})), // never resolving
        quote: vi.fn(),
        close: vi.fn(),
      };

      const handler = createQuoteHandler({
        getSession: () => makeSession(),
        createClient: () => client,
        reply: async (text: string) => {
          replies.push(text);
        },
        upsertOutbox: vi.fn(),
        machineId: "devbox",
      });

      await handler(makeMessage());
      expect(client.close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10_000);

      expect(client.close).toHaveBeenCalledTimes(1);
      expect(replies).toEqual([
        "/quote failed: goose connect did not answer within 10000ms",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps body post at 12000 chars while keeping all passages in the stored quote modal", async () => {
    // 5 passages of 3400 chars each.
    // Body post shows 3 passages and ends with '… 2 more passage(s): open them with Answer.'
    // Stored quote has all 5 passages.
    const replies = Array.from({ length: 5 }, (_, i) => ({
      header: `# 11-24 13:0${i} · reply ${i + 1}`,
      passages: [[`passage ${i + 1} line: ${"x".repeat(3300)}`]],
      inProgress: false,
    }));
    const client = {
      isHonk: true,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: vi.fn().mockResolvedValue(makeQuoteResult({ replies })),
      close: vi.fn(),
    };

    const outbox: UpsertOutboxInput[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => client,
      reply: vi.fn(),
      upsertOutbox: (input: UpsertOutboxInput) => outbox.push(input),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(outbox).toHaveLength(2);
    const bodyInput = outbox[0]!;
    const answerInput = outbox[1]!;

    const bodyPayload = JSON.parse(bodyInput.payload);
    const bodyText = bodyPayload.messages.map((m: any) => m.text).join("");
    expect(bodyText.length).toBeLessThanOrEqual(12000);
    expect(bodyText).toContain("[1] 11-24 13:00 · reply 1");
    expect(bodyText).toContain("[2] 11-24 13:01 · reply 2");
    expect(bodyText).toContain("[3] 11-24 13:02 · reply 3");
    expect(bodyText).not.toContain("[4]");
    expect(bodyText).toContain("… 2 more passage(s): open them with Answer.");

    const answerPayload = JSON.parse(answerInput.payload);
    expect(answerPayload.quote.passages).toHaveLength(5);
    expect(answerPayload.quote.passages[0].header).toBe("# 11-24 13:00 · reply 1");
    expect(answerPayload.quote.passages[4].header).toBe("# 11-24 13:04 · reply 5");
  });

  it("replies emptyText when result.empty is present", async () => {
    const replies: string[] = [];
    const client = {
      isHonk: true,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: vi.fn().mockResolvedValue(
        makeQuoteResult({
          empty: "nothing_since",
          replies: [],
          summary: null,
        }),
      ),
      close: vi.fn(),
    };

    const outbox: UpsertOutboxInput[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => client,
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: (input: UpsertOutboxInput) => outbox.push(input),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(outbox).toHaveLength(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("Nothing has replied since your last message");
  });

  it("replies emptyText instead of posting when result.empty is null but zero passages after flattening", async () => {
    const replies: string[] = [];
    const client = {
      isHonk: true,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: vi.fn().mockResolvedValue(
        makeQuoteResult({
          empty: null,
          replies: [
            {
              header: "# 11-24 13:00 · ask",
              passages: [],
              inProgress: false,
            },
          ],
          summary: null,
        }),
      ),
      close: vi.fn(),
    };

    const outbox: UpsertOutboxInput[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => client,
      reply: async (text: string) => {
        replies.push(text);
      },
      upsertOutbox: (input: UpsertOutboxInput) => outbox.push(input),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(outbox).toHaveLength(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toBe("No replies to quote.");
  });

  it("upserts body and answer outbox entries with correct shapes and ordering", async () => {
    const quoteResult = makeQuoteResult({
      summary: "# honk: kept 2 lines",
      replies: [
        {
          header: "# 11-24 13:00 · ask",
          passages: [
            ["passage 1 line A", "passage 1 line B"],
            ["passage 2 line A"],
          ],
          inProgress: false,
        },
      ],
    });

    const client = {
      isHonk: true,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: vi.fn().mockResolvedValue(quoteResult),
      close: vi.fn(),
    };

    const outbox: UpsertOutboxInput[] = [];
    const nowTime = 50_000;

    const handler = createQuoteHandler({
      getSession: () =>
        makeSession({
          sessionId: "ses_abc",
          title: "Test Session",
          cwd: "/home/dev/test",
        }),
      createClient: () => client,
      reply: vi.fn(),
      upsertOutbox: (input: UpsertOutboxInput) => outbox.push(input),
      machineId: "devbox",
      now: () => nowTime,
    });

    await handler(makeMessage({ commandId: "cmd_999", sessionId: "ses_abc" }));
    await new Promise((r) => setTimeout(r, 10));

    expect(outbox).toHaveLength(2);

    // 1. Body entry
    const bodyEntry = outbox[0]!;
    expect(bodyEntry.notificationId).toBe("qt:ses_abc:cmd_999");
    expect(bodyEntry.sessionId).toBe("ses_abc");
    expect(bodyEntry.kind).toBe("quote");
    expect(bodyEntry.afterNotificationId).toBeUndefined();

    const bodyPayload = JSON.parse(bodyEntry.payload);
    expect(bodyPayload.title).toBe("Test Session");
    expect(bodyPayload.dir).toBe("/home/dev/test");
    expect(bodyPayload.threaded).toBe(true);
    expect(bodyPayload.replyMarkup).toBeUndefined();
    expect(bodyPayload.messages.length).toBeGreaterThanOrEqual(1);
    expect(bodyPayload.rich).toEqual({
      markdown: expect.stringContaining("📋 /quote since your last message · Test Session"),
      dialect: "slack",
    });

    // 2. Answer entry
    const answerEntry = outbox[1]!;
    expect(answerEntry.notificationId).toBe("qa:ses_abc:cmd_999");
    expect(answerEntry.sessionId).toBe("ses_abc");
    expect(answerEntry.kind).toBe("quote");
    expect(answerEntry.afterNotificationId).toBe("qt:ses_abc:cmd_999");

    const answerPayload = JSON.parse(answerEntry.payload);
    expect(answerPayload.title).toBe("Test Session");
    expect(answerPayload.dir).toBe("/home/dev/test");
    expect(answerPayload.threaded).toBe(true);
    expect(answerPayload.messages).toEqual([
      { text: "✍️ Answer 2 passage(s) from this /quote" },
    ]);
    expect(answerPayload.replyMarkup).toEqual({
      inline_keyboard: [[{ text: "Answer", callback_data: "quote:cmd_999" }]],
    });
    expect(answerPayload.quote).toEqual({
      v: 1,
      sessionId: "ses_abc",
      passages: [
        {
          header: "# 11-24 13:00 · ask",
          lines: ["passage 1 line A", "passage 1 line B"],
          first: true,
        },
        {
          header: "# 11-24 13:00 · ask",
          lines: ["passage 2 line A"],
          first: false,
        },
      ],
      total: 2,
    });
  });

  it("appends capping text to answer post when passages are capped", async () => {
    // Generate 50 passages (cap is 45)
    const passages: string[][] = [];
    for (let i = 0; i < 50; i++) {
      passages.push([`passage ${i}`]);
    }

    const quoteResult = makeQuoteResult({
      replies: [
        {
          header: "# 11-24 13:00 · ask",
          passages,
          inProgress: false,
        },
      ],
    });

    const client = {
      isHonk: true,
      connect: vi.fn().mockResolvedValue(undefined),
      quote: vi.fn().mockResolvedValue(quoteResult),
      close: vi.fn(),
    };

    const outbox: UpsertOutboxInput[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => client,
      reply: vi.fn(),
      upsertOutbox: (input: UpsertOutboxInput) => outbox.push(input),
      machineId: "devbox",
    });

    await handler(makeMessage());
    await new Promise((r) => setTimeout(r, 10));

    expect(outbox).toHaveLength(2);
    const answerPayload = JSON.parse(outbox[1]!.payload);
    expect(answerPayload.messages[0].text).toBe(
      "✍️ Answer 45 passage(s) from this /quote — the first 45 of 50",
    );
    expect(answerPayload.quote.total).toBe(50);
    expect(answerPayload.quote.passages).toHaveLength(45);
  });

  it("never produces an unhandled rejection when an error occurs in detached run", async () => {
    const logged: Array<{ msg: string; args: unknown[] }> = [];
    const handler = createQuoteHandler({
      getSession: () => {
        throw new Error("unexpected db error");
      },
      createClient: vi.fn(),
      reply: vi.fn(),
      upsertOutbox: vi.fn(),
      machineId: "devbox",
      log: (msg: string, ...args: unknown[]) => logged.push({ msg, args }),
    });

    await expect(handler(makeMessage())).resolves.toBeUndefined();
    await new Promise((r) => setTimeout(r, 10));

    expect(logged).toHaveLength(1);
    expect(logged[0]!.msg).toBe("failed");
    expect(logged[0]!.args[0]).toMatchObject({
      commandId: "cmd_12345",
      sessionId: "ses_goose_1",
      unhandled: true,
      error: "unexpected db error",
    });
  });

  it("forwards notes to client.quote, stores prefills + unmatchedNotes, and reports counts", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const quoteSpy = vi.fn().mockResolvedValue({
      summary: "# trimmed",
      replies: [
        {
          header: "# 11-28 08:00 · ask",
          passages: [["q1"], ["q2"]],
          prefills: ["yes on q1", null],
          inProgress: false,
        },
      ],
      notices: [],
      warnings: [],
      empty: null,
      model: "claude-opus-5-5",
      unmatchedNotes: ["extra thought"],
    });
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: quoteSpy,
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
    });

    await handler(
      makeMessage({
        commandId: "cmd_notes_1",
        metadata: { pick: { kind: "since" }, full: false, notes: "yes on q1\nextra thought" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(quoteSpy).toHaveBeenCalledWith(
      expect.objectContaining({ notes: "yes on q1\nextra thought" }),
      { timeoutMs: 600_000 },
    );
    expect(outbox).toHaveLength(2);
    const answerPayload = JSON.parse(outbox[1]!.payload);
    expect(answerPayload.messages[0].text).toBe(
      "✍️ Answer 2 passage(s) from this /quote (1 prefilled, 1 unmatched note)",
    );
    expect(answerPayload.quote.passages[0].prefill).toBe("yes on q1");
    expect(answerPayload.quote.passages[1].prefill).toBeUndefined();
    expect(answerPayload.quote.unmatchedNotes).toEqual(["extra thought"]);
  });

  it("preserves raw notes with a warning when an older honkd ignores notes (deploy-skew guard)", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockResolvedValue({
          summary: "# trimmed",
          replies: [
            {
              header: "# 11-28 08:00 · ask",
              passages: [["q1"]],
              inProgress: false,
            },
          ],
          notices: [],
          warnings: [],
          empty: null,
          model: "claude-opus-5-5",
        }),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
    });

    await handler(
      makeMessage({
        commandId: "cmd_notes_skew",
        metadata: { pick: { kind: "since" }, full: false, notes: "my important note" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(outbox).toHaveLength(2);
    const bodyPayload = JSON.parse(outbox[0]!.payload);
    expect(bodyPayload.messages[0].text).toContain("honkd on cloudbox did not match your notes");
    const answerPayload = JSON.parse(outbox[1]!.payload);
    expect(answerPayload.quote.unmatchedNotes).toEqual(["my important note"]);
  });

  it("still offers Answer modal when result is empty but unmatchedNotes is non-empty", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const replySpy = vi.fn();
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockResolvedValue({
          summary: null,
          replies: [],
          notices: [],
          warnings: [],
          empty: "nothing_since",
          model: null,
          unmatchedNotes: ["stand-alone note"],
        }),
        close: vi.fn(),
      }),
      reply: replySpy,
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
    });

    await handler(
      makeMessage({
        commandId: "cmd_notes_empty",
        metadata: { pick: { kind: "since" }, full: false, notes: "stand-alone note" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(replySpy).not.toHaveBeenCalled();
    expect(outbox).toHaveLength(2);
    const answerPayload = JSON.parse(outbox[1]!.payload);
    expect(answerPayload.messages[0].text).toBe(
      "✍️ Send 1 unmatched note(s) from this /quote",
    );
    expect(answerPayload.quote).toEqual({
      v: 1,
      sessionId: "ses_goose_1",
      passages: [],
      total: 0,
      unmatchedNotes: ["stand-alone note"],
      notesRaw: "stand-alone note",
    });
  });

  it("preserves raw notes in failure replies when /quote errors", async () => {
    const replySpy = vi.fn();
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockRejectedValue(new Error("socket closed")),
        quote: vi.fn(),
        close: vi.fn(),
      }),
      reply: replySpy,
      upsertOutbox: vi.fn(),
      machineId: "cloudbox",
    });

    await handler(
      makeMessage({
        commandId: "cmd_notes_err",
        metadata: { pick: { kind: "since" }, full: false, notes: "keep my @channel note" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(replySpy).toHaveBeenCalledTimes(1);
    const text = replySpy.mock.calls[0]![0] as string;
    expect(text).toContain("/quote failed: socket closed");
    expect(text).toContain("Your notes (copy before retrying):");
    expect(text).toContain("keep my @\u200dchannel note");
  });

  it("logs structured start and completed fields without leaking raw private notes", async () => {
    const logs: Array<{ msg: string; args: unknown[] }> = [];
    const outbox: UpsertOutboxInput[] = [];
    let currentTime = 100_000;
    const secretNote = "SUPER_SECRET_PRIVATE_NOTE_DO_NOT_LOG";

    const handler = createQuoteHandler({
      getSession: () => makeSession({ boundTopicKey: "stallwatch:eternal-machinery" }),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockImplementation(async () => {
          currentTime += 50;
        }),
        quote: vi.fn().mockImplementation(async () => {
          currentTime += 2800;
          return {
            summary: "# trimmed",
            replies: [
              {
                header: "# 11-29 23:06 · fyi",
                passages: [["p1"], ["p2"]],
                prefills: ["matched draft", null],
                inProgress: false,
              },
            ],
            notices: ["notice 1"],
            warnings: [],
            empty: null,
            model: "claude-opus-5-5",
            unmatchedNotes: ["unmatched 1", "unmatched 2"],
          };
        }),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "devbox",
      now: () => currentTime,
      log: (msg, ...args) => logs.push({ msg, args }),
    });

    await handler(
      makeMessage({
        commandId: "cmd_log_ok",
        metadata: {
          pick: { kind: "last", n: 3 },
          full: false,
          notes: `${secretNote}\n\nsecond line`,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(outbox).toHaveLength(2);
    // Must not leak raw notes text anywhere in logs
    expect(JSON.stringify(logs)).not.toContain(secretNote);
    expect(JSON.stringify(logs)).not.toContain("second line");
    expect(JSON.stringify(logs)).not.toContain("matched draft");
    expect(JSON.stringify(logs)).not.toContain("unmatched 1");

    const startEntry = logs.find((l) => l.msg === "start");
    expect(startEntry).toBeDefined();
    expect(startEntry!.args[0]).toMatchObject({
      commandId: "cmd_log_ok",
      sessionId: "ses_goose_1",
      backendSessionId: "native_goose_1",
      pick: "last:3",
      full: false,
      tag: "eternal-machinery",
      notesChars: `${secretNote}\n\nsecond line`.length,
      notesLines: 2,
    });

    const completedEntry = logs.find((l) => l.msg === "completed");
    expect(completedEntry).toBeDefined();
    expect(completedEntry!.args[0]).toMatchObject({
      commandId: "cmd_log_ok",
      sessionId: "ses_goose_1",
      backendSessionId: "native_goose_1",
      pick: "last:3",
      full: false,
      tag: "eternal-machinery",
      elapsedMs: 2850,
      rpcMs: 2800,
      model: "claude-opus-5-5",
      empty: null,
      outcome: "enqueued",
      replies: 1,
      passages: 2,
      cappedPassages: 2,
      prefilled: 1,
      unmatched: 2,
      droppedPrefills: 0,
      deploySkewFallback: false,
      notesChars: `${secretNote}\n\nsecond line`.length,
      notesLines: 2,
      warningsCount: 0,
      noticesCount: 1,
      rich: true,
      bodyNotificationId: "qt:ses_goose_1:cmd_log_ok",
      answerNotificationId: "qa:ses_goose_1:cmd_log_ok",
    });
  });

  it("logs structured failed and rejected events without leaking notes", async () => {
    const logs: Array<{ msg: string; args: unknown[] }> = [];
    let currentTime = 50_000;
    const secretNote = "SECRET_FAILURE_NOTE";

    const handler = createQuoteHandler({
      getSession: (id) =>
        id === "ses_missing" ? null : makeSession({ sessionId: id }),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockImplementation(async () => {
          currentTime += 1200;
          throw new QuoteUnsupportedError("method not found");
        }),
        close: vi.fn(),
      }),
      reply: vi.fn().mockResolvedValue(undefined),
      upsertOutbox: vi.fn(),
      machineId: "devbox",
      now: () => currentTime,
      log: (msg, ...args) => logs.push({ msg, args }),
    });

    await handler(
      makeMessage({
        commandId: "cmd_rej",
        sessionId: "ses_missing",
        metadata: { pick: { kind: "since" }, full: false, notes: secretNote },
      }),
    );
    await handler(
      makeMessage({
        commandId: "cmd_fail",
        sessionId: "ses_goose_1",
        metadata: { pick: { kind: "prev" }, full: true, notes: secretNote },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(JSON.stringify(logs)).not.toContain(secretNote);

    const rej = logs.find((l) => l.msg === "rejected");
    expect(rej?.args[0]).toMatchObject({
      commandId: "cmd_rej",
      sessionId: "ses_missing",
      reason: "session_not_found",
      pick: "since",
      full: false,
      notesChars: secretNote.length,
      notesLines: 1,
    });

    const fail = logs.find((l) => l.msg === "failed");
    expect(fail?.args[0]).toMatchObject({
      commandId: "cmd_fail",
      sessionId: "ses_goose_1",
      backendSessionId: "native_goose_1",
      pick: "prev",
      full: true,
      elapsedMs: 1200,
      unsupported: true,
      error: "method not found",
      notesChars: secretNote.length,
      notesLines: 1,
    });
  });

  it("adds a range hint notice when /quote <N> with notes matches zero passages", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const logs: Array<{ msg: string; args: unknown[] }> = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockResolvedValue({
          summary: "# kept 9 of 21 lines from 2 of 3 replies",
          replies: [
            {
              header: "# 11-29 23:06 · fyi",
              passages: [["something else"]],
              prefills: [null],
              inProgress: false,
            },
          ],
          notices: [],
          warnings: [],
          empty: null,
          model: "claude-opus-5-5",
          unmatchedNotes: ["note A", "note B"],
        }),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "devbox",
      log: (msg, ...args) => logs.push({ msg, args }),
    });

    await handler(
      makeMessage({
        commandId: "cmd_last3_zero",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "note A\nnote B" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(outbox).toHaveLength(2);
    const bodyPayload = JSON.parse(outbox[0]!.payload);
    expect(bodyPayload.messages[0].text).toContain(
      "None of your notes matched inside the last 3 replies — if they refer to earlier replies, try /quote (since your last message) or a larger number.",
    );
    const completed = logs.find((l) => l.msg === "completed");
    expect(completed?.args[0]).toMatchObject({
      prefilled: 0,
      unmatched: 2,
      zeroNotesMatchedInLastN: true,
    });
  });

  it("uses singular 'reply' for /quote 1 range hint and omits it for /quote (since)", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockResolvedValue({
          summary: "# trimmed",
          replies: [
            {
              header: "# 11-29 23:06 · fyi",
              passages: [["something else"]],
              prefills: [null],
              inProgress: false,
            },
          ],
          notices: [],
          warnings: [],
          empty: null,
          model: "claude-opus-5-5",
          unmatchedNotes: ["note A"],
        }),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "devbox",
    });

    await handler(
      makeMessage({
        commandId: "cmd_last1_zero",
        metadata: { pick: { kind: "last", n: 1 }, full: false, notes: "note A" },
      }),
    );
    await handler(
      makeMessage({
        commandId: "cmd_since_zero",
        metadata: { pick: { kind: "since" }, full: false, notes: "note A" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const last1Body = JSON.parse(outbox[0]!.payload).messages[0].text as string;
    expect(last1Body).toContain("inside the last 1 reply —");

    const sinceBody = JSON.parse(outbox[2]!.payload).messages[0].text as string;
    expect(sinceBody).not.toContain("None of your notes matched inside the last");
  });

  it("includes range hint on empty result for /quote <N> with unmatched notes, and omits it on deploy-skew or when any note matched", async () => {
    const outbox: UpsertOutboxInput[] = [];
    let mode: "empty" | "skew" | "matched" = "empty";
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockImplementation(async () => {
          if (mode === "empty") {
            return {
              summary: null,
              replies: [],
              notices: [],
              warnings: [],
              empty: "nothing_kept" as const,
              model: "claude-opus-5-5",
              unmatchedNotes: ["note A"],
            };
          }
          if (mode === "skew") {
            return {
              summary: "# trimmed",
              replies: [
                {
                  header: "# 11-29 23:06 · fyi",
                  passages: [["p1"]],
                  inProgress: false,
                },
              ],
              notices: [],
              warnings: [],
              empty: null,
              model: "claude-opus-5-5",
            };
          }
          return {
            summary: "# trimmed",
            replies: [
              {
                header: "# 11-29 23:06 · fyi",
                passages: [["p1"]],
                prefills: ["matched"],
                inProgress: false,
              },
            ],
            notices: [],
            warnings: [],
            empty: null,
            model: "claude-opus-5-5",
            unmatchedNotes: ["other note"],
          };
        }),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "devbox",
    });

    mode = "empty";
    await handler(
      makeMessage({
        commandId: "cmd_empty_last3",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "note A" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const emptyBody = JSON.parse(outbox[0]!.payload).messages[0].text as string;
    expect(emptyBody).toContain("None of your notes matched inside the last 3 replies");

    mode = "skew";
    await handler(
      makeMessage({
        commandId: "cmd_skew_last3",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "note A" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const skewBody = JSON.parse(outbox[2]!.payload).messages[0].text as string;
    expect(skewBody).not.toContain("None of your notes matched inside the last");

    mode = "matched";
    await handler(
      makeMessage({
        commandId: "cmd_matched_last3",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "note A\nother note" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const matchedBody = JSON.parse(outbox[4]!.payload).messages[0].text as string;
    expect(matchedBody).not.toContain("None of your notes matched inside the last");
  });

  it("omits range hint when matching did not run (full: true, trim failed warning, model: null, no_replies)", async () => {
    const outbox: UpsertOutboxInput[] = [];
    let mode: "full" | "trim_failed" | "no_replies" = "full";
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockImplementation(async () => {
          if (mode === "full") {
            return {
              summary: null,
              replies: [{ header: "# 11-29 23:06 · fyi", passages: [["p1"]], inProgress: false }],
              notices: [],
              warnings: [],
              empty: null,
              model: null,
              unmatchedNotes: ["note A"],
            };
          }
          if (mode === "trim_failed") {
            return {
              summary: null,
              replies: [{ header: "# 11-29 23:06 · fyi", passages: [["p1"]], inProgress: false }],
              notices: [],
              warnings: ["trim failed (503); quoted them all, untrimmed"],
              empty: null,
              model: "claude-opus-5-5",
              unmatchedNotes: ["note A"],
            };
          }
          return {
            summary: null,
            replies: [],
            notices: [],
            warnings: [],
            empty: "no_replies" as const,
            model: null,
            unmatchedNotes: ["note A"],
          };
        }),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "devbox",
    });

    mode = "full";
    await handler(
      makeMessage({
        commandId: "cmd_full_last3",
        metadata: { pick: { kind: "last", n: 3 }, full: true, notes: "note A" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(outbox[0]!.payload).messages[0].text).not.toContain(
      "None of your notes matched inside the last",
    );

    mode = "trim_failed";
    await handler(
      makeMessage({
        commandId: "cmd_trim_fail_last3",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "note A" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(outbox[2]!.payload).messages[0].text).not.toContain(
      "None of your notes matched inside the last",
    );

    mode = "no_replies";
    await handler(
      makeMessage({
        commandId: "cmd_no_replies_last3",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "note A" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(outbox[4]!.payload).messages[0].text).not.toContain(
      "None of your notes matched inside the last",
    );
  });

  it("logs a structured failed event with commandId when upsertOutbox throws", async () => {
    const logs: Array<{ msg: string; args: unknown[] }> = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockResolvedValue(makeQuoteResult()),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: () => {
        throw new Error("sqlite busy");
      },
      machineId: "devbox",
      log: (msg, ...args) => logs.push({ msg, args }),
    });

    await handler(makeMessage({ commandId: "cmd_outbox_boom" }));
    await new Promise((r) => setTimeout(r, 20));

    const fail = logs.find((l) => l.msg === "failed");
    expect(fail?.args[0]).toMatchObject({
      commandId: "cmd_outbox_boom",
      sessionId: "ses_goose_1",
      unhandled: true,
      error: "sqlite busy",
    });
  });

  it("shows exact skippedSinceLastPrompt hint for partial-unmatched and zero-matched trimmed quotes, with singular/plural grammar", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const logs: Array<{ msg: string; args: unknown[] }> = [];
    let skipped = 8;
    let prefill: string | null = "matched answer";

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockImplementation(async () => ({
          summary: "# kept 3 of 10 lines from 1 of 3 replies",
          replies: [
            {
              header: "# 11-30 12:00 · ask",
              passages: [["ship v2?"]],
              prefills: [prefill],
              inProgress: false,
            },
          ],
          notices: [],
          warnings: [],
          empty: null,
          model: "claude-opus-5-5",
          unmatchedNotes: ["note about reply 4"],
          skippedSinceLastPrompt: skipped,
        })),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
      log: (msg, ...args) => logs.push({ msg, args }),
    });

    // Partial unmatched + plural skipped
    await handler(
      makeMessage({
        commandId: "cmd_skipped_partial",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "ship v2\nnote about reply 4" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const partialBody = JSON.parse(outbox[0]!.payload).messages[0].text as string;
    expect(partialBody).toContain(
      "8 earlier replies since your last message were not searched; try /quote",
    );
    expect(partialBody).not.toContain("None of your notes matched inside the last");
    expect(logs.find((l) => l.msg === "completed")?.args[0]).toMatchObject({
      commandId: "cmd_skipped_partial",
      skippedSinceLastPrompt: 8,
      skippedRangeHint: true,
      zeroNotesMatchedInLastN: false,
      prefilled: 1,
      unmatched: 1,
    });

    // Zero matched + singular skipped (1)
    skipped = 1;
    prefill = null;
    await handler(
      makeMessage({
        commandId: "cmd_skipped_singular",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "note about reply 4" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const singularBody = JSON.parse(outbox[2]!.payload).messages[0].text as string;
    expect(singularBody).toContain(
      "1 earlier reply since your last message was not searched; try /quote",
    );
    expect(singularBody).not.toContain("None of your notes matched inside the last");
    const completedLogs = logs.filter((l) => l.msg === "completed");
    expect(completedLogs[1]?.args[0]).toMatchObject({
      commandId: "cmd_skipped_singular",
      skippedSinceLastPrompt: 1,
      skippedRangeHint: true,
      zeroNotesMatchedInLastN: false,
      prefilled: 0,
      unmatched: 1,
    });
  });

  it("shows exact skippedSinceLastPrompt hint on nothing_kept and non-last picks", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const logs: Array<{ msg: string; args: unknown[] }> = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockResolvedValue({
          summary: null,
          replies: [],
          notices: [],
          warnings: [],
          empty: "nothing_kept" as const,
          model: "claude-opus-5-5",
          unmatchedNotes: ["note about earlier reply"],
          skippedSinceLastPrompt: 5,
        }),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
      log: (msg, ...args) => logs.push({ msg, args }),
    });

    await handler(
      makeMessage({
        commandId: "cmd_skipped_nk",
        metadata: { pick: { kind: "prev" }, full: false, notes: "note about earlier reply" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const body = JSON.parse(outbox[0]!.payload).messages[0].text as string;
    expect(body).toContain(
      "5 earlier replies since your last message were not searched; try /quote",
    );
    expect(logs.find((l) => l.msg === "completed")?.args[0]).toMatchObject({
      skippedSinceLastPrompt: 5,
      skippedRangeHint: true,
      zeroNotesMatchedInLastN: false,
    });
  });

  it("omits skippedSinceLastPrompt hint when no notes went unmatched, when untrimmed, or when skippedSinceLastPrompt is 0", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const logs: Array<{ msg: string; args: unknown[] }> = [];
    let mode: "all_matched" | "no_notes" | "full" | "trim_failed" | "zero_skipped" = "all_matched";

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockImplementation(async () => {
          if (mode === "all_matched") {
            return {
              summary: "# trimmed",
              replies: [{ header: "# H", passages: [["p1"]], prefills: ["yes"], inProgress: false }],
              notices: [],
              warnings: [],
              empty: null,
              model: "claude-opus-5-5",
              skippedSinceLastPrompt: 8,
            };
          }
          if (mode === "no_notes") {
            return {
              summary: "# trimmed",
              replies: [{ header: "# H", passages: [["p1"]], inProgress: false }],
              notices: [],
              warnings: [],
              empty: null,
              model: "claude-opus-5-5",
              skippedSinceLastPrompt: 8,
            };
          }
          if (mode === "full") {
            return {
              summary: null,
              replies: [{ header: "# H", passages: [["p1"]], inProgress: false }],
              notices: [],
              warnings: [],
              empty: null,
              model: null,
              unmatchedNotes: ["note A"],
              skippedSinceLastPrompt: 8,
            };
          }
          if (mode === "trim_failed") {
            return {
              summary: null,
              replies: [{ header: "# H", passages: [["p1"]], inProgress: false }],
              notices: [],
              warnings: ["trim failed (503); quoted them all, untrimmed"],
              empty: null,
              model: "claude-opus-5-5",
              unmatchedNotes: ["note A"],
              skippedSinceLastPrompt: 8,
            };
          }
          return {
            summary: "# trimmed",
            replies: [{ header: "# H", passages: [["p1"]], prefills: [null], inProgress: false }],
            notices: [],
            warnings: [],
            empty: null,
            model: "claude-opus-5-5",
            unmatchedNotes: ["note A"],
            skippedSinceLastPrompt: 0,
          };
        }),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
      log: (msg, ...args) => logs.push({ msg, args }),
    });

    mode = "all_matched";
    await handler(
      makeMessage({
        commandId: "cmd_all_matched",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "yes" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(outbox[0]!.payload).messages[0].text).not.toContain("not searched");
    expect(logs.filter((l) => l.msg === "completed").at(-1)?.args[0]).toMatchObject({
      skippedSinceLastPrompt: 8,
      skippedRangeHint: false,
      zeroNotesMatchedInLastN: false,
    });

    mode = "no_notes";
    await handler(
      makeMessage({
        commandId: "cmd_no_notes",
        metadata: { pick: { kind: "last", n: 3 }, full: false },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(outbox[2]!.payload).messages[0].text).not.toContain("not searched");
    expect(logs.filter((l) => l.msg === "completed").at(-1)?.args[0]).toMatchObject({
      skippedSinceLastPrompt: 8,
      skippedRangeHint: false,
      zeroNotesMatchedInLastN: false,
    });

    mode = "full";
    await handler(
      makeMessage({
        commandId: "cmd_full_skipped",
        metadata: { pick: { kind: "last", n: 3 }, full: true, notes: "note A" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(outbox[4]!.payload).messages[0].text).not.toContain("not searched");
    expect(logs.filter((l) => l.msg === "completed").at(-1)?.args[0]).toMatchObject({
      skippedSinceLastPrompt: 8,
      skippedRangeHint: false,
      zeroNotesMatchedInLastN: false,
    });

    mode = "trim_failed";
    await handler(
      makeMessage({
        commandId: "cmd_trim_fail_skipped",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "note A" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(outbox[6]!.payload).messages[0].text).not.toContain("not searched");

    mode = "zero_skipped";
    await handler(
      makeMessage({
        commandId: "cmd_zero_skipped",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "note A" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const zeroSkippedBody = JSON.parse(outbox[8]!.payload).messages[0].text as string;
    expect(zeroSkippedBody).not.toContain("not searched");
    expect(zeroSkippedBody).not.toContain("None of your notes matched inside the last");
    expect(logs.filter((l) => l.msg === "completed").at(-1)?.args[0]).toMatchObject({
      skippedSinceLastPrompt: 0,
      skippedRangeHint: false,
      zeroNotesMatchedInLastN: false,
    });
  });

  it("falls back to #268 hint when skippedSinceLastPrompt is omitted and zero notes matched, but stays quiet on partial match", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const logs: Array<{ msg: string; args: unknown[] }> = [];
    let prefill: string | null = "matched";

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockImplementation(async () => ({
          summary: "# trimmed",
          replies: [{ header: "# H", passages: [["p1"]], prefills: [prefill], inProgress: false }],
          notices: [],
          warnings: [],
          empty: null,
          model: "claude-opus-5-5",
          unmatchedNotes: ["unmatched note"],
          // skippedSinceLastPrompt omitted (older honkd, or 0 skipped on current honkd)
        })),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
      log: (msg, ...args) => logs.push({ msg, args }),
    });

    // Partial match with omitted skippedSinceLastPrompt: no hint at all.
    await handler(
      makeMessage({
        commandId: "cmd_omitted_partial",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "matched\nunmatched note" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const partialBody = JSON.parse(outbox[0]!.payload).messages[0].text as string;
    expect(partialBody).not.toContain("not searched");
    expect(partialBody).not.toContain("None of your notes matched inside the last");
    expect(logs.filter((l) => l.msg === "completed").at(-1)?.args[0]).toMatchObject({
      skippedSinceLastPrompt: null,
      skippedRangeHint: false,
      zeroNotesMatchedInLastN: false,
    });

    // Zero match with omitted skippedSinceLastPrompt: #268 fallback fires.
    prefill = null;
    await handler(
      makeMessage({
        commandId: "cmd_omitted_zero",
        metadata: { pick: { kind: "last", n: 3 }, full: false, notes: "unmatched note" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const zeroBody = JSON.parse(outbox[2]!.payload).messages[0].text as string;
    expect(zeroBody).toContain("None of your notes matched inside the last 3 replies");
    expect(zeroBody).not.toContain("not searched");
    expect(logs.filter((l) => l.msg === "completed").at(-1)?.args[0]).toMatchObject({
      skippedSinceLastPrompt: null,
      skippedRangeHint: false,
      zeroNotesMatchedInLastN: true,
    });
  });

  it("records lastReplyId, lastReplyInProgress, and parentQuoteId on StoredQuote for /quote more", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const quoteSpy = vi.fn().mockResolvedValue({
      summary: "# honk: trimmed",
      replies: [
        {
          header: "# 11-30 18:10 (wake: mail) · ask",
          passages: [["ship v2?"]],
          prefills: ["yes"],
          inProgress: true,
        },
      ],
      notices: [],
      warnings: [],
      empty: null,
      model: "claude-opus-5-5",
      lastReplyId: "msg_99",
    } satisfies QuoteResult);

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: async () => {},
        quote: quoteSpy,
        close: () => {},
      }),
      reply: async () => {},
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
      now: () => 1000,
    });

    await handler(
      makeMessage({
        commandId: "cmd_more_1",
        metadata: {
          pick: { kind: "after", id: "msg_50", inclusive: true },
          full: false,
          notes: "yes to v2",
          parentQuoteId: "cmd_prev_1",
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(quoteSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        pick: { kind: "after", id: "msg_50", inclusive: true },
        full: false,
        notes: "yes to v2",
      }),
      expect.anything(),
    );

    expect(outbox).toHaveLength(2);
    const bodyPayload = JSON.parse(outbox[0]!.payload);
    expect(bodyPayload.messages[0].text).toContain("📋 /quote more ·");

    const answerPayload = JSON.parse(outbox[1]!.payload);
    expect(answerPayload.messages[0].text).toContain("new passage(s) from this /quote more (+ earlier in modal)");
    expect(answerPayload.quote).toMatchObject({
      v: 1,
      sessionId: "ses_goose_1",
      lastReplyId: "msg_99",
      lastReplyInProgress: true,
      parentQuoteId: "cmd_prev_1",
    });
  });

  it("reports a plain message with preserved notes when older honkd rejects after pick (-32602)", async () => {
    const replies: string[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: async () => {},
        quote: async () => {
          throw new GooseProtocolError(-32602, "unknown variant `after`, expected one of `since`, `prev`, `last`");
        },
        close: () => {},
      }),
      reply: async (text) => {
        replies.push(text);
      },
      upsertOutbox: () => {},
      machineId: "devbox",
      now: () => 1000,
    });

    await handler(
      makeMessage({
        commandId: "cmd_old_honkd",
        metadata: {
          pick: { kind: "after", id: "msg_50" },
          full: false,
          notes: "my note",
          parentQuoteId: "cmd_prev_1",
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("honkd on devbox does not support /quote more yet (needs honk-9qf.31.11).");
    expect(replies[0]).toContain("my note");
  });

  it("handles nothing_since on /quote more with and without notes", async () => {
    const replies: string[] = [];
    const outbox: UpsertOutboxInput[] = [];
    let unmatchedNotes: string[] | undefined;

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: async () => {},
        quote: async () => ({
          summary: null,
          replies: [],
          notices: [],
          warnings: [],
          empty: "nothing_since",
          model: null,
          ...(unmatchedNotes ? { unmatchedNotes } : {}),
        }),
        close: () => {},
      }),
      reply: async (text) => {
        replies.push(text);
      },
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
      now: () => 1000,
    });

    // Without notes: plain reply, no new outbox row
    await handler(
      makeMessage({
        commandId: "cmd_empty_no_notes",
        metadata: {
          pick: { kind: "after", id: "msg_50" },
          full: false,
          parentQuoteId: "cmd_prev_1",
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(replies).toEqual(["No new replies since your last /quote."]);
    expect(outbox).toHaveLength(0);

    // With notes: preserves parentQuoteId and lastReplyId on StoredQuote so earlier modal carries forward
    unmatchedNotes = ["extra note"];
    await handler(
      makeMessage({
        commandId: "cmd_empty_with_notes",
        metadata: {
          pick: { kind: "after", id: "msg_50", inclusive: true },
          full: false,
          notes: "extra note",
          parentQuoteId: "cmd_prev_1",
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(outbox).toHaveLength(2);
    const answerPayload = JSON.parse(outbox[1]!.payload);
    expect(answerPayload.quote).toMatchObject({
      v: 1,
      sessionId: "ses_goose_1",
      passages: [],
      unmatchedNotes: ["extra note"],
      lastReplyId: "msg_50",
      lastReplyInProgress: true,
      parentQuoteId: "cmd_prev_1",
    });
  });

  it("passes time pick to client.quote, renders notice verbatim, and records lastReplyId/lastReplyInProgress", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const quoteSpy = vi.fn().mockResolvedValue({
      summary: "# honk: trimmed",
      replies: [
        {
          header: "# 12-27 00:07 (wake: mail) · ask",
          passages: [["ship v3?"]],
          inProgress: true,
        },
      ],
      notices: ["no reply at 00:00; starting from 00:07"],
      warnings: [],
      empty: null,
      model: "claude-opus-5-5",
      lastReplyId: "msg_107",
    } satisfies QuoteResult);

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: async () => {},
        quote: quoteSpy,
        close: () => {},
      }),
      reply: async () => {},
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
      now: () => 1000,
    });

    await handler(
      makeMessage({
        commandId: "cmd_time_1",
        metadata: {
          pick: { kind: "time", from: "00:07" },
          full: false,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(quoteSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        pick: { kind: "time", from: "00:07" },
        full: false,
      }),
      expect.anything(),
    );

    expect(outbox).toHaveLength(2);
    const bodyPayload = JSON.parse(outbox[0]!.payload);
    expect(bodyPayload.messages[0].text).toContain("📋 /quote since 00:07 ·");
    expect(bodyPayload.messages[0].text).toContain("ℹ️ no reply at 00:00; starting from 00:07");

    const answerPayload = JSON.parse(outbox[1]!.payload);
    expect(answerPayload.quote).toMatchObject({
      v: 1,
      sessionId: "ses_goose_1",
      lastReplyId: "msg_107",
      lastReplyInProgress: true,
    });
  });

  it("suppresses skippedSinceLastPrompt hint for time pick even when skippedSinceLastPrompt > 0 and notes are unmatched", async () => {
    const outbox: UpsertOutboxInput[] = [];
    const logs: Array<{ msg: string; args: unknown[] }> = [];

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: vi.fn().mockResolvedValue(undefined),
        quote: vi.fn().mockResolvedValue({
          summary: "# trimmed",
          replies: [{ header: "# H", passages: [["p1"]], prefills: [null], inProgress: false }],
          notices: [],
          warnings: [],
          empty: null,
          model: "claude-opus-5-5",
          unmatchedNotes: ["unmatched note"],
          skippedSinceLastPrompt: 5,
        } satisfies QuoteResult),
        close: vi.fn(),
      }),
      reply: vi.fn(),
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
      log: (msg, ...args) => logs.push({ msg, args }),
    });

    await handler(
      makeMessage({
        commandId: "cmd_time_skip",
        metadata: {
          pick: { kind: "time", from: "00:07" },
          full: false,
          notes: "unmatched note",
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(outbox).toHaveLength(2);
    const bodyText = JSON.parse(outbox[0]!.payload).messages[0].text as string;
    expect(bodyText).not.toContain("not searched");
    expect(bodyText).not.toContain("earlier replies since your last message");
    expect(logs.filter((l) => l.msg === "completed").at(-1)?.args[0]).toMatchObject({
      skippedSinceLastPrompt: 5,
      skippedRangeHint: false,
    });
  });

  it("reports a plain message with preserved notes when older honkd rejects time pick (-32602 unknown variant)", async () => {
    const replies: string[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: async () => {},
        quote: async () => {
          throw new GooseProtocolError(
            -32602,
            "unknown variant `time`, expected one of `since`, `prev`, `last`, `after`",
          );
        },
        close: () => {},
      }),
      reply: async (text) => {
        replies.push(text);
      },
      upsertOutbox: () => {},
      machineId: "cloudbox",
      now: () => 1000,
    });

    await handler(
      makeMessage({
        commandId: "cmd_time_old_honkd",
        metadata: {
          pick: { kind: "time", from: "00:07" },
          full: false,
          notes: "my note",
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain(
      "honkd on cloudbox does not support /quote since <time> yet (needs honk-9qf.68).",
    );
    expect(replies[0]).toContain("my note");
  });

  it("shows honkd's own -32602 invalid-time error verbatim with preserved notes without misclassifying as older honkd", async () => {
    const replies: string[] = [];
    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: async () => {},
        quote: async () => {
          throw new GooseProtocolError(-32602, "invalid time `02-30 00:07` for pick");
        },
        close: () => {},
      }),
      reply: async (text) => {
        replies.push(text);
      },
      upsertOutbox: () => {},
      machineId: "cloudbox",
      now: () => 1000,
    });

    await handler(
      makeMessage({
        commandId: "cmd_time_invalid",
        metadata: {
          pick: { kind: "time", from: "02-30 00:07" },
          full: false,
          notes: "keep this note",
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(replies).toHaveLength(1);
    expect(replies[0]).toBe(
      "invalid time `02-30 00:07` for pick\n\nYour notes (copy before retrying):\nkeep this note",
    );
    expect(replies[0]).not.toContain("does not support /quote since <time>");
    expect(replies[0]).not.toContain("/quote failed:");
  });

  it("handles empty nothing_since on time pick with honkd's notice verbatim (with and without notes)", async () => {
    const replies: string[] = [];
    const outbox: UpsertOutboxInput[] = [];
    let unmatchedNotes: string[] | undefined;

    const handler = createQuoteHandler({
      getSession: () => makeSession(),
      createClient: () => ({
        isHonk: true,
        connect: async () => {},
        quote: async () => ({
          summary: null,
          replies: [],
          notices: ["no replies at or after 00:07; latest reply was at 23:45"],
          warnings: [],
          empty: "nothing_since",
          model: null,
          ...(unmatchedNotes ? { unmatchedNotes } : {}),
        }),
        close: () => {},
      }),
      reply: async (text) => {
        replies.push(text);
      },
      upsertOutbox: (input) => outbox.push(input),
      machineId: "cloudbox",
      now: () => 1000,
    });

    // Without notes
    await handler(
      makeMessage({
        commandId: "cmd_time_empty_no_notes",
        metadata: {
          pick: { kind: "time", from: "00:07" },
          full: false,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(replies).toEqual(["ℹ️ no replies at or after 00:07; latest reply was at 23:45"]);
    expect(outbox).toHaveLength(0);

    // With notes
    unmatchedNotes = ["remember this"];
    await handler(
      makeMessage({
        commandId: "cmd_time_empty_with_notes",
        metadata: {
          pick: { kind: "time", from: "00:07" },
          full: false,
          notes: "remember this",
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(outbox).toHaveLength(2);
    const bodyText = JSON.parse(outbox[0]!.payload).messages[0].text as string;
    expect(bodyText).toContain("ℹ️ no replies at or after 00:07; latest reply was at 23:45");
    expect(bodyText).not.toContain("Nothing has replied since your last message");
    expect(bodyText).toContain("- remember this");
    const answerPayload = JSON.parse(outbox[1]!.payload);
    expect(answerPayload.quote).toMatchObject({
      v: 1,
      sessionId: "ses_goose_1",
      passages: [],
      unmatchedNotes: ["remember this"],
    });
  });
});
