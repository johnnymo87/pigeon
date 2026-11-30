import { env, fetchMock } from "cloudflare:test";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import d1Schema from "../src/d1-schema.sql?raw";
import {
  isValidStoredQuote,
  putQuote,
  getQuote,
  getLatestQuoteForSession,
  saveQuoteDraft,
  getQuoteDraft,
  markQuoteSubmittedStatement,
  applyDraftToQuote,
  mergeWithParentQuote,
  sweepSlackQuotes,
  extractQuoteIdFromReplyMarkup,
  SLACK_QUOTE_TTL_MS,
  MAX_QUOTE_PAYLOAD_CHARS,
  type StoredQuote,
} from "../src/slack-quotes";
import { handleSendNotification } from "../src/notifications";
import { sha256Hex } from "../src/credentials";
import { slackSecretKeyForMachine, type SlackWorkspace } from "../src/chat/slack-config";
import { fakeSlack } from "./slack-harness";

beforeAll(async () => {
  for (const statement of d1Schema.split(";").map((s) => s.trim()).filter(Boolean)) {
    await env.DB.prepare(statement).run();
  }
});

let srv: ReturnType<typeof fakeSlack>;

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  srv = fakeSlack();
});

afterEach(() => {
  fetchMock.get("https://slack.com").cleanMocks();
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

let counter = 0;
const stamp = () => `${Date.now().toString(36)}${(++counter).toString(36)}`;

interface Machine {
  machineId: string;
  key: string;
  ws: SlackWorkspace;
}

async function mkMachine(): Promise<Machine> {
  const machineId = `m_${stamp()}`.toLowerCase().slice(0, 30);
  const key = ("pgk_" + machineId + "x".repeat(43)).slice(0, 47);
  await env.DB.prepare(
    `INSERT OR REPLACE INTO machine_credentials (key_sha256, machine_id, created_at, revoked_at, note)
     VALUES (?, ?, ?, NULL, 'test')`,
  )
    .bind(await sha256Hex(key), machineId, Date.now())
    .run();
  const ws: SlackWorkspace = {
    teamId: `T${stamp()}`.slice(0, 11).toUpperCase(),
    appId: "A1",
    domain: "test",
    botToken: `xoxb-${stamp()}`,
    userToken: `xoxp-${stamp()}`,
    signingSecret: "s1",
    ownerUserId: "U_OWNER",
  };
  return { machineId, key, ws };
}

function envFor(machines: Machine[]): Env {
  const e: Record<string, unknown> = { ...env };
  for (const m of machines) {
    e[slackSecretKeyForMachine(m.machineId)] = JSON.stringify(m.ws);
  }
  return e as unknown as Env;
}

async function seedSession(machineId: string, sessionId: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO sessions (session_id, machine_id, created_at, updated_at) VALUES (?, ?, ?, ?)",
  )
    .bind(sessionId, machineId, Date.now(), Date.now())
    .run();
}

function sampleQuote(sessionId: string): StoredQuote {
  return {
    v: 1,
    sessionId,
    passages: [
      {
        header: "# 11-24 13:05 (wake: mail) · ask",
        lines: ["line 1", "line 2"],
        first: true,
      },
      {
        header: "# 11-24 13:05 (wake: mail) · ask",
        lines: ["line 3"],
        first: false,
      },
    ],
    total: 2,
  };
}

describe("isValidStoredQuote", () => {
  it("accepts a well-formed StoredQuote", () => {
    expect(isValidStoredQuote(sampleQuote("ses_123"))).toBe(true);
  });

  it("rejects non-objects or null", () => {
    expect(isValidStoredQuote(null)).toBe(false);
    expect(isValidStoredQuote(undefined)).toBe(false);
    expect(isValidStoredQuote("quote")).toBe(false);
    expect(isValidStoredQuote(123)).toBe(false);
  });

  it("rejects v !== 1", () => {
    const q: unknown = { ...sampleQuote("ses_123"), v: 2 };
    expect(isValidStoredQuote(q)).toBe(false);
  });

  it("rejects non-string or empty sessionId", () => {
    expect(isValidStoredQuote({ ...sampleQuote("ses_123"), sessionId: "" })).toBe(false);
    expect(isValidStoredQuote({ ...sampleQuote("ses_123"), sessionId: 123 })).toBe(false);
  });

  it("rejects non-array passages or malformed passage", () => {
    expect(isValidStoredQuote({ ...sampleQuote("ses_123"), passages: null })).toBe(false);
    expect(isValidStoredQuote({ ...sampleQuote("ses_123"), passages: [] })).toBe(false);
    expect(
      isValidStoredQuote({
        ...sampleQuote("ses_123"),
        passages: [{ header: "h", lines: [123], first: true }],
      }),
    ).toBe(false);
    expect(
      isValidStoredQuote({
        ...sampleQuote("ses_123"),
        passages: [{ header: 123, lines: ["ok"], first: true }],
      }),
    ).toBe(false);
    expect(
      isValidStoredQuote({
        ...sampleQuote("ses_123"),
        passages: [{ header: "h", lines: ["ok"], first: "not-bool" }],
      }),
    ).toBe(false);
  });

  it("rejects invalid total", () => {
    expect(isValidStoredQuote({ ...sampleQuote("ses_123"), total: -1 })).toBe(false);
    expect(isValidStoredQuote({ ...sampleQuote("ses_123"), total: 1.5 })).toBe(false);
    expect(isValidStoredQuote({ ...sampleQuote("ses_123"), total: "2" })).toBe(false);
  });
});

describe("extractQuoteIdFromReplyMarkup", () => {
  it("extracts quoteId from callback_data quote:<id>", () => {
    const markup = {
      inline_keyboard: [[{ text: "Answer", callback_data: "quote:abcd1234efgh" }]],
    };
    expect(extractQuoteIdFromReplyMarkup(markup)).toBe("abcd1234efgh");
  });

  it("returns null when no quote callback_data exists", () => {
    expect(extractQuoteIdFromReplyMarkup(null)).toBe(null);
    expect(extractQuoteIdFromReplyMarkup({})).toBe(null);
    expect(
      extractQuoteIdFromReplyMarkup({
        inline_keyboard: [[{ text: "Other", callback_data: "cmd:tok:act" }]],
      }),
    ).toBe(null);
    expect(
      extractQuoteIdFromReplyMarkup({
        inline_keyboard: [[{ text: "Empty", callback_data: "quote:" }]],
      }),
    ).toBe(null);
  });
});

describe("putQuote and getQuote", () => {
  it("stores and retrieves a StoredQuote", async () => {
    const quoteId = `qid_${stamp()}`;
    const quote = sampleQuote("ses_put_get");
    await putQuote(env.DB, quoteId, quote);

    const retrieved = await getQuote(env.DB, quoteId);
    expect(retrieved).toEqual(quote);
  });

  it("is idempotent: duplicate putQuote does not overwrite or error", async () => {
    const quoteId = `qid_${stamp()}`;
    const quote1 = sampleQuote("ses_idem_1");
    const quote2 = { ...quote1, total: 99 };

    await putQuote(env.DB, quoteId, quote1);
    await putQuote(env.DB, quoteId, quote2);

    const retrieved = await getQuote(env.DB, quoteId);
    expect(retrieved?.total).toBe(2);
  });

  it("returns null for unknown quoteId", async () => {
    expect(await getQuote(env.DB, "nonexistent")).toBe(null);
  });

  it("returns null on corrupt JSON in payload_json", async () => {
    const quoteId = `qid_corrupt_${stamp()}`;
    await env.DB.prepare(
      "INSERT INTO slack_quotes (quote_id, session_id, payload_json, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind(quoteId, "ses_corrupt", "{not valid json", Date.now())
      .run();

    const retrieved = await getQuote(env.DB, quoteId);
    expect(retrieved).toBe(null);
  });

  it("handles missing table gracefully without throwing", async () => {
    const fakeDb = {
      prepare: () => {
        throw new Error("no such table: slack_quotes");
      },
    } as unknown as D1Database;

    await expect(putQuote(fakeDb, "qid", sampleQuote("s1"))).resolves.toBeUndefined();
    expect(await getQuote(fakeDb, "qid")).toBe(null);
  });
});

describe("sweepSlackQuotes", () => {
  it("returns 0 and does not throw when table is missing", async () => {
    const fakeDb = {
      prepare: () => {
        throw new Error("no such table: slack_quotes");
      },
    } as unknown as D1Database;

    expect(await sweepSlackQuotes(fakeDb)).toBe(0);
  });
  it("deletes rows older than 7 days and respects cap", async () => {
    const now = Date.now();
    const oldTime = now - SLACK_QUOTE_TTL_MS - 1000;
    const freshTime = now - 1000;

    await env.DB.prepare(
      "INSERT INTO slack_quotes (quote_id, session_id, payload_json, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("q_old_1", "ses_1", JSON.stringify(sampleQuote("ses_1")), oldTime)
      .run();
    await env.DB.prepare(
      "INSERT INTO slack_quotes (quote_id, session_id, payload_json, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("q_old_2", "ses_1", JSON.stringify(sampleQuote("ses_1")), oldTime)
      .run();
    await env.DB.prepare(
      "INSERT INTO slack_quotes (quote_id, session_id, payload_json, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("q_fresh", "ses_1", JSON.stringify(sampleQuote("ses_1")), freshTime)
      .run();

    // Cap at 1
    const swept1 = await sweepSlackQuotes(env.DB, { now, cap: 1 });
    expect(swept1).toBe(1);

    // Second sweep deletes the second old row
    const swept2 = await sweepSlackQuotes(env.DB, { now });
    expect(swept2).toBe(1);

    // Fresh row remains
    expect(await getQuote(env.DB, "q_fresh")).not.toBe(null);
    expect(await getQuote(env.DB, "q_old_1")).toBe(null);
    expect(await getQuote(env.DB, "q_old_2")).toBe(null);
  });
});

describe("POST /notifications/send with quote", () => {
  it("stores quote data in slack_quotes before posting and sends the message", async () => {
    const m = await mkMachine();
    const e = envFor([m]);
    const sid = `ses_${stamp()}`;
    await seedSession(m.machineId, sid);

    const quoteId = `qid_${stamp()}`;
    const quote = sampleQuote(sid);

    const req = new Request("https://worker/notifications/send", {
      method: "POST",
      headers: {
        authorization: `Bearer ${m.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: sid,
        text: "✍️ Answer 2 passage(s) from this /quote",
        threaded: false,
        replyMarkup: {
          inline_keyboard: [[{ text: "Answer", callback_data: `quote:${quoteId}` }]],
        },
        quote,
      }),
    });

    const res = await handleSendNotification(env.DB, e, req);
    expect(res.status).toBe(200);

    const stored = await getQuote(env.DB, quoteId);
    expect(stored).toEqual(quote);
  });

  it("merges parentQuoteId with parent passages + saved draft on /notifications/send", async () => {
    const m = await mkMachine();
    const e = envFor([m]);
    const sid = `gse_${stamp()}`;
    await seedSession(m.machineId, sid);

    const parentId = `qid_parent_${stamp()}`;
    await putQuote(env.DB, parentId, {
      v: 1,
      sessionId: sid,
      passages: [{ header: "# Old", lines: ["old question"], first: true }],
      total: 1,
      lastReplyId: "msg_10",
    });
    await saveQuoteDraft(env.DB, parentId, { answers: { "1": "draft answer to old" } });

    const childId = `qid_child_${stamp()}`;
    const childQuote: StoredQuote = {
      v: 1,
      sessionId: sid,
      passages: [{ header: "# New", lines: ["new question"], first: true, prefill: "from new notes" }],
      total: 1,
      lastReplyId: "msg_20",
      parentQuoteId: parentId,
    };

    const req = new Request("https://worker/notifications/send", {
      method: "POST",
      headers: {
        authorization: `Bearer ${m.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: sid,
        text: "✍️ Answer 1 new passage(s) from this /quote more (+ earlier in modal)",
        threaded: false,
        replyMarkup: {
          inline_keyboard: [[{ text: "Answer", callback_data: `quote:${childId}` }]],
        },
        quote: childQuote,
      }),
    });

    const res = await handleSendNotification(env.DB, e, req);
    expect(res.status).toBe(200);

    const stored = await getQuote(env.DB, childId);
    expect(stored).not.toBeNull();
    expect(stored!.passages).toEqual([
      { header: "# Old", lines: ["old question"], first: true, prefill: "draft answer to old", prefillSource: "draft" },
      { header: "# New", lines: ["new question"], first: true, prefill: "from new notes" },
    ]);
    expect(stored!.lastReplyId).toBe("msg_20");
    expect(stored!.total).toBe(2);
    expect(stored!.parentQuoteId).toBeUndefined();

    const parentRec = await getQuoteDraft(env.DB, parentId);
    expect(parentRec).toEqual({
      draft: null,
      submittedAt: null,
      supersededBy: childId,
    });
  });

  it("is idempotent on retry", async () => {
    const m = await mkMachine();
    const e = envFor([m]);
    const sid = `ses_${stamp()}`;
    await seedSession(m.machineId, sid);

    const quoteId = `qid_${stamp()}`;
    const quote = sampleQuote(sid);

    const makeReq = () =>
      new Request("https://worker/notifications/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${m.key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sessionId: sid,
          text: "✍️ Answer 2 passage(s) from this /quote",
          threaded: false,
          replyMarkup: {
            inline_keyboard: [[{ text: "Answer", callback_data: `quote:${quoteId}` }]],
          },
          quote,
        }),
      });

    const res1 = await handleSendNotification(env.DB, e, makeReq());
    expect(res1.status).toBe(200);

    const res2 = await handleSendNotification(env.DB, e, makeReq());
    expect(res2.status).toBe(200);

    const stored = await getQuote(env.DB, quoteId);
    expect(stored).toEqual(quote);
  });

  it("rejects invalid quote with 400", async () => {
    const m = await mkMachine();
    const e = envFor([m]);
    const sid = `ses_${stamp()}`;
    await seedSession(m.machineId, sid);

    const quoteId = `qid_${stamp()}`;
    const invalidQuote = { ...sampleQuote(sid), v: 2 }; // invalid version

    const req = new Request("https://worker/notifications/send", {
      method: "POST",
      headers: {
        authorization: `Bearer ${m.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: sid,
        text: "Answer",
        threaded: false,
        replyMarkup: {
          inline_keyboard: [[{ text: "Answer", callback_data: `quote:${quoteId}` }]],
        },
        quote: invalidQuote,
      }),
    });

    const res = await handleSendNotification(env.DB, e, req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/quote/i);
  });

  it("rejects quote when sessionId does not match body sessionId", async () => {
    const m = await mkMachine();
    const e = envFor([m]);
    const sid = `ses_${stamp()}`;
    await seedSession(m.machineId, sid);

    const quoteId = `qid_${stamp()}`;
    const mismatchQuote = sampleQuote("other_session");

    const req = new Request("https://worker/notifications/send", {
      method: "POST",
      headers: {
        authorization: `Bearer ${m.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: sid,
        text: "Answer",
        threaded: false,
        replyMarkup: {
          inline_keyboard: [[{ text: "Answer", callback_data: `quote:${quoteId}` }]],
        },
        quote: mismatchQuote,
      }),
    });

    const res = await handleSendNotification(env.DB, e, req);
    expect(res.status).toBe(400);
  });

  it("rejects quote when payload JSON exceeds 200,000 characters", async () => {
    const m = await mkMachine();
    const e = envFor([m]);
    const sid = `ses_${stamp()}`;
    await seedSession(m.machineId, sid);

    const quoteId = `qid_${stamp()}`;
    const hugeQuote: StoredQuote = {
      v: 1,
      sessionId: sid,
      passages: [
        {
          header: "h",
          lines: ["x".repeat(200_001)],
          first: true,
        },
      ],
      total: 1,
    };

    const req = new Request("https://worker/notifications/send", {
      method: "POST",
      headers: {
        authorization: `Bearer ${m.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: sid,
        text: "Answer",
        threaded: false,
        replyMarkup: {
          inline_keyboard: [[{ text: "Answer", callback_data: `quote:${quoteId}` }]],
        },
        quote: hugeQuote,
      }),
    });

    const res = await handleSendNotification(env.DB, e, req);
    expect(res.status).toBe(400);
  });

  it("missing slack_quotes table logs and posts anyway", async () => {
    const m = await mkMachine();
    const e = envFor([m]);
    const sid = `ses_${stamp()}`;
    await seedSession(m.machineId, sid);

    const quoteId = `qid_${stamp()}`;
    const quote = sampleQuote(sid);

    const dbProxy = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (query: string) => {
            if (query.includes("slack_quotes")) {
              throw new Error("no such table: slack_quotes");
            }
            return target.prepare(query);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const req = new Request("https://worker/notifications/send", {
      method: "POST",
      headers: {
        authorization: `Bearer ${m.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: sid,
        text: "✍️ Answer 2 passage(s) from this /quote",
        threaded: false,
        replyMarkup: {
          inline_keyboard: [[{ text: "Answer", callback_data: `quote:${quoteId}` }]],
        },
        quote,
      }),
    });

    const res = await handleSendNotification(dbProxy, e, req);
    expect(res.status).toBe(200);
  });

  it("isValidStoredQuote accepts prefill, unmatchedNotes, and empty passages when unmatchedNotes is non-empty", () => {
    expect(
      isValidStoredQuote({
        v: 1,
        sessionId: "gse_1",
        passages: [{ header: "# H", lines: ["a"], first: true, prefill: "yes" }],
        total: 1,
        unmatchedNotes: ["extra"],
      }),
    ).toBe(true);
    expect(
      isValidStoredQuote({
        v: 1,
        sessionId: "gse_1",
        passages: [],
        total: 0,
        unmatchedNotes: ["only unmatched"],
      }),
    ).toBe(true);
    expect(
      isValidStoredQuote({
        v: 1,
        sessionId: "gse_1",
        passages: [],
        total: 0,
        unmatchedNotes: [],
      }),
    ).toBe(false);
    expect(
      isValidStoredQuote({
        v: 1,
        sessionId: "gse_1",
        passages: [{ header: "# H", lines: ["a"], first: true, prefill: 123 }],
        total: 1,
      }),
    ).toBe(false);
    expect(
      isValidStoredQuote({
        v: 1,
        sessionId: "gse_1",
        passages: [{ header: "# H", lines: ["a"], first: true }],
        total: 1,
        unmatchedNotes: ["ok", 42],
      }),
    ).toBe(false);
  });
});

describe("/quote more storage, drafts, and parent merging", () => {
  it("getLatestQuoteForSession returns the most recent quote for that session", async () => {
    const sid = `gse_latest_${Date.now()}`;
    const q1: StoredQuote = {
      v: 1,
      sessionId: sid,
      passages: [{ header: "# H1", lines: ["a"], first: true }],
      total: 1,
      lastReplyId: "msg_1",
    };
    const q2: StoredQuote = {
      v: 1,
      sessionId: sid,
      passages: [{ header: "# H2", lines: ["b"], first: true }],
      total: 1,
      lastReplyId: "msg_2",
      lastReplyInProgress: true,
    };

    await putQuote(env.DB, `${sid}_q1`, q1, 1000);
    await putQuote(env.DB, `${sid}_q2`, q2, 2000);

    const latest = await getLatestQuoteForSession(env.DB, sid);
    expect(latest).not.toBeNull();
    expect(latest!.quoteId).toBe(`${sid}_q2`);
    expect(latest!.quote.lastReplyId).toBe("msg_2");
    expect(latest!.quote.lastReplyInProgress).toBe(true);
  });

  it("saveQuoteDraft saves drafts, respects action_ts ordering, and markQuoteSubmittedStatement blocks later overwrites", async () => {
    const qid = `q_draft_${Date.now()}`;
    await saveQuoteDraft(env.DB, qid, { answers: { "1": "v1" } }, 1000, "1732999999.200000");
    // Out-of-order older action_ts must NOT overwrite newer draft
    await saveQuoteDraft(env.DB, qid, { answers: { "1": "stale older" } }, 1500, "1732999999.100000");
    expect(await getQuoteDraft(env.DB, qid)).toEqual({
      draft: { answers: { "1": "v1" } },
      submittedAt: null,
      supersededBy: null,
    });

    // Newer action_ts updates the draft
    await saveQuoteDraft(env.DB, qid, { answers: { "1": "half typed" }, general: "misc" }, 1600, "1732999999.300000");
    const rec1 = await getQuoteDraft(env.DB, qid);
    expect(rec1).toEqual({
      draft: { answers: { "1": "half typed" }, general: "misc" },
      submittedAt: null,
      supersededBy: null,
    });

    await env.DB.batch([markQuoteSubmittedStatement(env.DB, qid, 2000)]);
    const rec2 = await getQuoteDraft(env.DB, qid);
    expect(rec2).toEqual({ draft: null, submittedAt: 2000, supersededBy: null });

    // A late view_closed / draft save after submission must NOT overwrite submitted state
    await saveQuoteDraft(env.DB, qid, { answers: { "1": "stale" } }, 3000, "1732999999.900000");
    const rec3 = await getQuoteDraft(env.DB, qid);
    expect(rec3).toEqual({ draft: null, submittedAt: 2000, supersededBy: null });
  });

  it("applyDraftToQuote updates prefills, distinguishes saved drafts, and respects cleared fields", () => {
    const base: StoredQuote = {
      v: 1,
      sessionId: "gse_1",
      passages: [
        { header: "# H1", lines: ["p1"], first: true },
        { header: "# H2", lines: ["p2"], first: true, prefill: "from notes" },
        { header: "# H3", lines: ["p3"], first: true, prefill: "clear me" },
      ],
      total: 3,
      unmatchedNotes: ["old unmatched"],
    };

    const applied = applyDraftToQuote(base, {
      answers: {
        "1": "typed by user",
        "2": "from notes", // unchanged from notes prefill
        "3": "",           // cleared by user
      },
      general: "edited general",
    });

    expect(applied.passages[0]).toMatchObject({ prefill: "typed by user", prefillSource: "draft" });
    expect(applied.passages[1]).toMatchObject({ prefill: "from notes", prefillSource: "notes" });
    expect(applied.passages[2]!.prefill).toBeUndefined();
    expect(applied.unmatchedNotes).toEqual(["edited general"]);
  });

  it("mergeWithParentQuote carries forward unsubmitted passages + draft, and skips submitted parents", () => {
    const parent: StoredQuote = {
      v: 1,
      sessionId: "gse_1",
      passages: [{ header: "# H1", lines: ["old Q"], first: true }],
      total: 1,
      unmatchedNotes: ["old note"],
      notesRaw: "old raw",
      lastReplyId: "msg_1",
    };
    const child: StoredQuote = {
      v: 1,
      sessionId: "gse_1",
      passages: [{ header: "# H2", lines: ["new Q"], first: true, prefill: "new prefill" }],
      total: 1,
      unmatchedNotes: ["new note"],
      notesRaw: "new raw",
      lastReplyId: "msg_2",
      parentQuoteId: "q_parent",
    };

    // Unsubmitted with saved draft: carries forward parent passages + draft + child passages
    const merged = mergeWithParentQuote(child, parent, {
      draft: { answers: { "1": "my half-written answer" }, general: "edited old note" },
      submittedAt: null,
      supersededBy: null,
    });
    expect(merged.passages).toHaveLength(2);
    expect(merged.passages[0]).toMatchObject({
      header: "# H1",
      prefill: "my half-written answer",
      prefillSource: "draft",
    });
    expect(merged.passages[1]).toMatchObject({
      header: "# H2",
      prefill: "new prefill",
    });
    expect(merged.unmatchedNotes).toEqual(["edited old note", "new note"]);
    expect(merged.notesRaw).toBe("old raw\nnew raw");
    expect(merged.lastReplyId).toBe("msg_2");
    expect(merged.total).toBe(2);
    expect(merged.parentQuoteId).toBeUndefined();

    // Submitted parent: does NOT carry forward parent passages or answers
    const fresh = mergeWithParentQuote(child, parent, {
      draft: null,
      submittedAt: 5000,
      supersededBy: null,
    });
    expect(fresh.passages).toHaveLength(1);
    expect(fresh.passages[0]!.header).toBe("# H2");
    expect(fresh.unmatchedNotes).toEqual(["new note"]);
    expect(fresh.total).toBe(1);
    expect(fresh.parentQuoteId).toBeUndefined();

    // When over 45 passages, keeps ALL child passages and drops oldest unanswered parent passages first
    const manyParentPassages = Array.from({ length: 44 }, (_, idx) => ({
      header: `# P${idx + 1}`,
      lines: [`parent ${idx + 1}`],
      first: true,
      ...(idx === 1 ? { prefill: "important draft on P2", prefillSource: "draft" as const } : {}),
    }));
    const bigParent: StoredQuote = {
      v: 1,
      sessionId: "gse_1",
      passages: manyParentPassages,
      total: 44,
    };
    const newChild: StoredQuote = {
      v: 1,
      sessionId: "gse_1",
      passages: [
        { header: "# New1", lines: ["new 1"], first: true },
        { header: "# New2", lines: ["new 2"], first: true },
        { header: "# New3", lines: ["new 3"], first: true },
      ],
      total: 3,
      parentQuoteId: "q_big_parent",
    };
    const capped = mergeWithParentQuote(newChild, bigParent, null);
    expect(capped.passages).toHaveLength(45);
    // Child passages are all preserved at the end
    expect(capped.passages.slice(-3).map((p) => p.header)).toEqual(["# New1", "# New2", "# New3"]);
    // Oldest unanswered parent passages (P1, P3) were dropped, while drafted P2 was kept!
    expect(capped.passages[0]!.header).toBe("# P2");
    expect(capped.passages[0]!.prefill).toBe("important draft on P2");
    expect(capped.passages[1]!.header).toBe("# P4");
  });
});
