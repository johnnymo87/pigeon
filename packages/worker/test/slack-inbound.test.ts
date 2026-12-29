/**
 * Slack ingress (bead pigeon-4ogz.4; spec docs/plans/2026-11-20-slack-transport-design.md §5 and
 * its "Verification" list). Requests go through `worker.fetch`, signed with the workspace's
 * signing secret, so routing, the signature check and the handlers are exercised together. Slack
 * is a fetchMock with `disableNetConnect` and `assertNoPendingInterceptors`, so a missing OR an
 * unexpected Slack call fails the test. Every test uses its own machine, team and session ids:
 * the D1 tables are shared by the whole file.
 */
import { env, fetchMock } from "cloudflare:test";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import d1Schema from "../src/d1-schema.sql?raw";
import worker from "../src/index";
import { slackChatId, slackSecretKeyForMachine, type SlackWorkspace } from "../src/chat/slack-config";
import { slackSignature, verifySlackSignature } from "../src/chat/slack-verify";
import { finalize, reserve } from "../src/topics";
import { MAX_COMMAND_LENGTH } from "../src/chat/limits";
import { handleSlackRequest, pickSlackFile, SLACK_APP_COMMANDS, slackTextToPlain, sweepSlackSeenEvents } from "../src/slack-inbound";
import { getQuoteDraft, markQuoteSuperseded, putQuote, type StoredQuote } from "../src/slack-quotes";
import manifestRaw from "../slack/manifest.template.json?raw";

beforeAll(async () => {
  for (const statement of d1Schema.split(";").map((s) => s.trim()).filter(Boolean)) {
    await env.DB.prepare(statement).run();
  }
});

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  slackCalls.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  try {
    fetchMock.assertNoPendingInterceptors();
  } finally {
    fetchMock.deactivate();
  }
});

// ─── fixtures ──────────────────────────────────────────────────────────────

let counter = 0;
const stamp = () => `${Date.now().toString(36)}${(++counter).toString(36)}`;

const OWNER = "U0OWNER";

interface Box {
  machineId: string;
  ws: SlackWorkspace;
  chat: string;
  env: Env;
}

async function mkBox(opts: { online?: boolean } = {}): Promise<Box> {
  const machineId = `si${stamp()}`.toLowerCase().slice(0, 30);
  const ws: SlackWorkspace = {
    teamId: `T${stamp()}`.toUpperCase(),
    appId: "A0APP",
    domain: "acme",
    botToken: "xoxb-bot",
    userToken: "xoxp-user",
    signingSecret: `sig-${machineId}`,
    ownerUserId: OWNER,
  };
  if (opts.online !== false) {
    await env.DB.prepare("INSERT OR REPLACE INTO machines (machine_id, last_poll_at) VALUES (?, ?)")
      .bind(machineId, Date.now())
      .run();
  }
  const boxEnv = {
    ...env,
    [slackSecretKeyForMachine(machineId)]: JSON.stringify(ws),
  } as unknown as Env;
  return { machineId, ws, chat: slackChatId(ws), env: boxEnv };
}

async function seedSession(machineId: string, sessionId?: string): Promise<string> {
  const id = sessionId ?? `ses_${String(++counter).padStart(4, "0")}in${Date.now().toString(36)}`;
  const now = Date.now();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO sessions (session_id, machine_id, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(id, machineId, "inbound", now, now)
    .run();
  return id;
}

async function seedChannel(ws: SlackWorkspace, channelId = `C${stamp()}`.toUpperCase()) {
  await env.DB.prepare("INSERT INTO slack_conversations (team_id, channel_id, created_at, owner_invited) VALUES (?, ?, ?, 1)")
    .bind(ws.teamId, channelId, Date.now())
    .run();
  const row = await env.DB.prepare("SELECT handle FROM slack_conversations WHERE team_id = ? AND channel_id = ?")
    .bind(ws.teamId, channelId)
    .first<{ handle: number }>();
  return { channelId, handle: row!.handle };
}

/** A session with its own Slack channel (a `topics` row under slack:<team>). */
async function seedSessionChannel(box: Box) {
  const sessionId = await seedSession(box.machineId);
  const ch = await seedChannel(box.ws);
  await reserve(env.DB, { sessionId, machineId: box.machineId, chatId: box.chat, name: "title · ~/proj" });
  await finalize(env.DB, { sessionId, chatId: box.chat, messageThreadId: ch.handle, name: "title · ~/proj", provisional: false });
  return { sessionId, ...ch };
}

async function seedNamedChannel(box: Box, key: string) {
  const ch = await seedChannel(box.ws);
  await env.DB.prepare(
    `INSERT INTO named_topics (chat_id, topic_key, message_thread_id, name, reopen_checked_at, hint_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, NULL, 0, 0)`,
  )
    .bind(box.chat, key, ch.handle, key)
    .run();
  return ch;
}

/** A post the worker made, with its `messages` row when it belongs to a session. */
async function seedPost(
  box: Box,
  channelId: string,
  ts: string,
  text: string,
  session?: { sessionId: string; notificationId?: string; token?: string },
) {
  await env.DB.prepare("INSERT INTO slack_posts (team_id, channel_id, ts, text, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(box.ws.teamId, channelId, ts, text, Date.now())
    .run();
  const row = await env.DB.prepare("SELECT handle FROM slack_posts WHERE team_id = ? AND channel_id = ? AND ts = ?")
    .bind(box.ws.teamId, channelId, ts)
    .first<{ handle: number }>();
  if (session) {
    await env.DB.prepare(
      "INSERT INTO messages (chat_id, message_id, session_id, token, notification_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(box.chat, row!.handle, session.sessionId, session.token ?? `tok${stamp()}`, session.notificationId ?? null, Date.now())
      .run();
  }
  return row!.handle;
}

interface SlackCall {
  method: string;
  params: URLSearchParams;
}
const slackCalls: SlackCall[] = [];

function slack(method: string, reply: Record<string, unknown>) {
  fetchMock
    .get("https://slack.com")
    .intercept({ method: "POST", path: `/api/${method}` })
    .reply(200, (opts: { body?: unknown }) => {
      slackCalls.push({ method, params: new URLSearchParams(String(opts.body)) });
      return reply;
    });
}
const slackOf = (method: string) => slackCalls.filter((c) => c.method === method);

async function signed(
  box: Box,
  endpoint: string,
  body: string,
  contentType: string,
  opts: { secret?: string; ts?: number; signature?: string; machine?: string } = {},
): Promise<Request> {
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const sig = opts.signature ?? (await slackSignature(opts.secret ?? box.ws.signingSecret, ts, body));
  return new Request(`https://worker/slack/${opts.machine ?? box.machineId}/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": contentType, "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
    body,
  });
}

type Waits = Promise<unknown>[];

async function call(box: Box, req: Request, waits?: Waits): Promise<Response> {
  if (!waits) return worker.fetch(req, box.env);
  const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
  return worker.fetch(req, box.env, ctx);
}

/** The when-typed fields every routed message carries (pigeon-9dnz); exact values are pinned in their own test. */
const SENT = { sentAt: expect.any(Number), messageTs: expect.stringMatching(/^\d+\.\d+$/) };

function eventBody(box: Box, event: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "event_callback",
    team_id: box.ws.teamId,
    api_app_id: box.ws.appId,
    event_id: `Ev${stamp()}`,
    event: { type: "message", user: OWNER, ts: `${1700000000 + ++counter}.000100`, ...event },
    ...extra,
  });
}

async function sendEvent(box: Box, event: Record<string, unknown>, extra: Record<string, unknown> = {}, waits?: Waits) {
  return call(box, await signed(box, "events", eventBody(box, event, extra), "application/json"), waits);
}

async function sendCommand(box: Box, command: string, text: string, channelId: string, user = OWNER) {
  const form = new URLSearchParams({
    team_id: box.ws.teamId,
    api_app_id: box.ws.appId,
    user_id: user,
    channel_id: channelId,
    command,
    text,
    response_url: "https://example.invalid/r",
  }).toString();
  return call(box, await signed(box, "commands", form, "application/x-www-form-urlencoded"));
}

async function sendAction(box: Box, channelId: string, action: Record<string, unknown>, user = OWNER, triggerId = "trig-123") {
  const payload = {
    type: "block_actions",
    trigger_id: triggerId,
    api_app_id: box.ws.appId,
    team: { id: box.ws.teamId },
    user: { id: user },
    channel: { id: channelId },
    container: { channel_id: channelId, message_ts: "1.1" },
    actions: [{ action_id: "b0_0", type: "button", ...action }],
  };
  const form = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  return call(box, await signed(box, "interactivity", form, "application/x-www-form-urlencoded"));
}

async function sendSubmission(box: Box, view: Record<string, unknown>, user = OWNER) {
  const payload = {
    type: "view_submission",
    api_app_id: box.ws.appId,
    team: { id: box.ws.teamId },
    user: { id: user },
    view,
  };
  const form = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  return call(box, await signed(box, "interactivity", form, "application/x-www-form-urlencoded"));
}

interface CommandRow {
  command_id: string;
  machine_id: string;
  session_id: string | null;
  command_type: string;
  command: string;
  chat_id: string;
  message_thread_id: number | null;
  metadata_json: string | null;
  media_json: string | null;
  directory: string | null;
}

async function commandsFor(machineId: string): Promise<CommandRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM commands WHERE machine_id = ? ORDER BY created_at")
    .bind(machineId)
    .all<CommandRow>();
  return results ?? [];
}

async function json(res: Response) {
  return (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

// ─── signature, routing, team check ────────────────────────────────────────

describe("signature and routing", () => {
  it("verifySlackSignature: good, bad, stale, missing", async () => {
    const now = 1_700_000_000_000;
    const ts = String(now / 1000);
    const good = await slackSignature("s3cret", ts, "body");
    const h = (sig: string | null, t: string | null = ts) => {
      const headers = new Headers();
      if (sig !== null) headers.set("x-slack-signature", sig);
      if (t !== null) headers.set("x-slack-request-timestamp", t);
      return headers;
    };
    expect(await verifySlackSignature(h(good), "body", "s3cret", now)).toEqual({ ok: true });
    expect(await verifySlackSignature(h(good), "body!", "s3cret", now)).toEqual({ ok: false, reason: "mismatch" });
    expect(await verifySlackSignature(h(good), "body", "other", now)).toEqual({ ok: false, reason: "mismatch" });
    expect(await verifySlackSignature(h(good), "body", "s3cret", now + 301_000)).toEqual({ ok: false, reason: "stale" });
    expect(await verifySlackSignature(h(good), "body", "s3cret", now - 301_000)).toEqual({ ok: false, reason: "stale" });
    expect(await verifySlackSignature(h(null), "body", "s3cret", now)).toEqual({ ok: false, reason: "missing" });
    expect(await verifySlackSignature(h(good, null), "body", "s3cret", now)).toEqual({ ok: false, reason: "missing" });
  });

  it("with no workspace secret for the path's machine, every endpoint is the router's ordinary 404", async () => {
    const box = await mkBox();
    for (const endpoint of ["events", "commands", "interactivity"]) {
      const req = await signed(box, endpoint, "{}", "application/json", { machine: "nosuchmachine" });
      const res = await call(box, req);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Not found" });
    }
    const plain = await worker.fetch(new Request("https://worker/slack/x/events", { method: "POST", body: "{}" }), env);
    expect(plain.status).toBe(404);
    expect(await plain.json()).toEqual({ error: "Not found" });
  });

  it("refuses a bad, a stale and another workspace's signature on all three endpoints", async () => {
    const box = await mkBox();
    const other = await mkBox();
    for (const endpoint of ["events", "commands", "interactivity"]) {
      const bad = await call(box, await signed(box, endpoint, "{}", "application/json", { signature: "v0=00" }));
      expect(bad.status).toBe(401);
      const stale = await call(
        box,
        await signed(box, endpoint, "{}", "application/json", { ts: Math.floor(Date.now() / 1000) - 600 }),
      );
      expect(stale.status).toBe(401);
      // Signed with the other machine's (valid) secret, sent to this machine's path.
      const crossed = await call(box, await signed(box, endpoint, "{}", "application/json", { secret: other.ws.signingSecret }));
      expect(crossed.status).toBe(401);
    }
  });

  it("answers url_verification with its challenge, without a team or app id", async () => {
    const box = await mkBox();
    const body = JSON.stringify({ token: "legacy", challenge: "chal-123", type: "url_verification" });
    const res = await call(box, await signed(box, "events", body, "application/json"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: "chal-123" });
  });

  it("refuses an event, a command and an interaction whose team_id or api_app_id is not the workspace's", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    expect((await sendEvent(box, { channel: ch.channelId, text: "x" }, { team_id: "TOTHER" })).status).toBe(403);
    expect((await sendEvent(box, { channel: ch.channelId, text: "x" }, { api_app_id: "AOTHER" })).status).toBe(403);
    const form = new URLSearchParams({ team_id: "TOTHER", api_app_id: box.ws.appId, user_id: OWNER, command: "/kill", channel_id: ch.channelId });
    expect((await call(box, await signed(box, "commands", form.toString(), "application/x-www-form-urlencoded"))).status).toBe(403);
    const payload = new URLSearchParams({
      payload: JSON.stringify({ type: "block_actions", team: { id: box.ws.teamId }, api_app_id: "AOTHER", user: { id: OWNER } }),
    });
    expect((await call(box, await signed(box, "interactivity", payload.toString(), "application/x-www-form-urlencoded"))).status).toBe(403);
    expect(await commandsFor(box.machineId)).toEqual([]);
  });
});

// ─── events ────────────────────────────────────────────────────────────────

describe("events", () => {
  it("a message in a session's channel queues an execute command for it, addressed to the channel", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const res = await sendEvent(box, { channel: ch.channelId, text: "fix the &lt;b&gt; tag &amp; see <https://x.io/a|x.io/a>" });
    expect(res.status).toBe(200);
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      session_id: ch.sessionId,
      command_type: "execute",
      command: "fix the <b> tag & see https://x.io/a",
      chat_id: box.chat,
      message_thread_id: ch.handle,
    });
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({ senderId: OWNER, ...SENT });
  });

  it("carries when the message was typed (its ts, as epoch ms) and the thread it is in (pigeon-9dnz)", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await sendEvent(box, { channel: ch.channelId, text: "top", ts: "1765432100.123456" });
    await seedPost(box, ch.channelId, "1765432000.000200", "Alert: she is fighting");
    await sendEvent(box, { channel: ch.channelId, text: "in thread", ts: "1765432101.000001", thread_ts: "1765432000.000200" });
    // A thread parent's own event (thread_ts === ts) is a top-level message, not a reply.
    await sendEvent(box, { channel: ch.channelId, text: "parent", ts: "1765432102.5", thread_ts: "1765432102.5" });
    // A ts that is not a Slack ts carries nothing rather than a wrong time.
    await sendEvent(box, { channel: ch.channelId, text: "odd", ts: "not-a-ts" });
    const metas = (await commandsFor(box.machineId)).map((r) => JSON.parse(r.metadata_json!));
    expect(metas[0]).toEqual({ senderId: OWNER, sentAt: 1765432100123, messageTs: "1765432100.123456" });
    expect(metas[1]).toMatchObject({ sentAt: 1765432101000, messageTs: "1765432101.000001", threadTs: "1765432000.000200" });
    expect(metas[2]).toEqual({ senderId: OWNER, sentAt: 1765432102500, messageTs: "1765432102.5" });
    expect(metas[3]).toEqual({ senderId: OWNER });
  });

  it("Slack's in-channel echo of one of our slash commands is not injected as a prompt", async () => {
    // A command answered `in_channel` makes Slack post the typed command as an ordinary owner
    // message, which arrives as a message event. The command itself already ran.
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    for (const text of ["/retitle Live check retitled", "/kill", "/launch devbox pigeon hi", "/tag  x", "/Retitle Mixed"]) {
      expect((await sendEvent(box, { channel: ch.channelId, text })).status).toBe(200);
    }
    expect(await commandsFor(box.machineId)).toEqual([]);
    // Text that merely starts with a slash is still a prompt.
    await sendEvent(box, { channel: ch.channelId, text: "/tmp/x is full" });
    await sendEvent(box, { channel: ch.channelId, text: "/launchpad is broken" });
    expect((await commandsFor(box.machineId)).map((r) => r.command)).toEqual(["/tmp/x is full", "/launchpad is broken"]);
  });

  it("a retried event (same event_id) queues once", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const body = eventBody(box, { channel: ch.channelId, text: "once" });
    expect((await call(box, await signed(box, "events", body, "application/json"))).status).toBe(200);
    expect((await call(box, await signed(box, "events", body, "application/json"))).status).toBe(200);
    expect(await commandsFor(box.machineId)).toHaveLength(1);
  });

  it("a D1 failure in the inline batch is a 5xx (Slack retries) and leaves nothing behind", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const body = eventBody(box, { channel: ch.channelId, text: "boom" });
    const failing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") return () => Promise.reject(new Error("D1_ERROR: network lost"));
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as D1Database;
    await expect(
      handleSlackRequest(failing, box.env, await signed(box, "events", body, "application/json"), box.machineId, "events"),
    ).rejects.toThrow(/network lost/);
    // The retry then succeeds: the failed batch recorded no seen-event row.
    expect((await call(box, await signed(box, "events", body, "application/json"))).status).toBe(200);
    expect(await commandsFor(box.machineId)).toHaveLength(1);
  });

  it("drops bots, other users and subtypes other than none / file_share / thread_broadcast", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await sendEvent(box, { channel: ch.channelId, text: "bot", bot_id: "B1" });
    await sendEvent(box, { channel: ch.channelId, text: "stranger", user: "UOTHER" });
    await sendEvent(box, { channel: ch.channelId, text: "edit", subtype: "message_changed" });
    await sendEvent(box, { channel: ch.channelId, text: "joined", subtype: "channel_join" });
    await sendEvent(box, { channel: ch.channelId, text: "x", user: undefined });
    expect(await commandsFor(box.machineId)).toEqual([]);
    await sendEvent(box, { channel: ch.channelId, text: "broadcast", subtype: "thread_broadcast", thread_ts: "1.0" });
    expect((await commandsFor(box.machineId)).map((r) => r.command)).toEqual(["broadcast"]);
  });

  it("a thread reply to a quiet question in #alerts goes to the question's session, with its id and text", async () => {
    const box = await mkBox();
    const sessionId = await seedSession(box.machineId);
    const alerts = await seedNamedChannel(box, "_alerts");
    await seedPost(box, alerts.channelId, "1700000001.000100", "Which branch?", {
      sessionId,
      notificationId: `q:${sessionId}:req-7#c0`,
    });
    await sendEvent(box, { channel: alerts.channelId, text: "main", thread_ts: "1700000001.000100" });
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session_id: sessionId, command: "main", message_thread_id: alerts.handle });
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({
      questionRequestId: "req-7",
      senderId: OWNER,
      inReplyTo: "Which branch?",
      ...SENT,
      threadTs: "1700000001.000100",
    });
  });

  it("the thread wins over the channel: a reply to another session's post goes to that session", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const other = await seedSession(box.machineId);
    await seedPost(box, ch.channelId, "1700000002.000100", "from other", { sessionId: other });
    await sendEvent(box, { channel: ch.channelId, text: "hi", thread_ts: "1700000002.000100" });
    expect((await commandsFor(box.machineId))[0]?.session_id).toBe(other);
  });

  it("a thread reply to a digest in a bound named channel goes to the bound session with the digest as context", async () => {
    const box = await mkBox();
    const sessionId = await seedSession(box.machineId);
    const named = await seedNamedChannel(box, "stallwatch:prog");
    await env.DB.prepare("INSERT INTO named_topic_bindings (chat_id, topic_key, session_id, bound_at) VALUES (?, ?, ?, ?)")
      .bind(box.chat, "stallwatch:prog", sessionId, Date.now())
      .run();
    await seedPost(box, named.channelId, "1700000003.000100", "Digest: 3 workers idle");
    await sendEvent(box, { channel: named.channelId, text: "restart them", thread_ts: "1700000003.000100" });
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session_id: sessionId, message_thread_id: named.handle });
    expect(JSON.parse(rows[0]!.metadata_json!).inReplyTo).toBe("Digest: 3 workers idle");
  });

  it("an unrecorded parent is fetched with conversations.replies, and used only when it is our app's post", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("conversations.replies", {
      ok: true,
      messages: [{ ts: "1700000004.000100", bot_id: "B1", app_id: box.ws.appId, text: "Old &amp; gone" }],
    });
    await sendEvent(box, { channel: ch.channelId, text: "a", thread_ts: "1700000004.000100" });
    slack("conversations.replies", {
      ok: true,
      messages: [{ ts: "1700000005.000100", bot_id: "B2", app_id: "AOTHERAPP", text: "someone else's bot" }],
    });
    await sendEvent(box, { channel: ch.channelId, text: "b", thread_ts: "1700000005.000100" });
    slack("conversations.replies", { ok: true, messages: [{ ts: "1700000006.000100", user: OWNER, text: "mine" }] });
    await sendEvent(box, { channel: ch.channelId, text: "c", thread_ts: "1700000006.000100" });
    const rows = await commandsFor(box.machineId);
    expect(rows.map((r) => JSON.parse(r.metadata_json!).inReplyTo)).toEqual(["Old & gone", undefined, undefined]);
    expect(slackOf("conversations.replies")[0]!.params.get("ts")).toBe("1700000004.000100");
  });

  it("a failed parent fetch still queues the message, without inReplyTo", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("conversations.replies", { ok: false, error: "channel_not_found" });
    await sendEvent(box, { channel: ch.channelId, text: "still here", thread_ts: "1700000007.000100" });
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({ senderId: OWNER, ...SENT, threadTs: "1700000007.000100" });
  });

  it("a shared (forwarded) message is marked forwarded", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await sendEvent(box, { channel: ch.channelId, text: "look", attachments: [{ is_share: true, text: "orig" }] });
    expect(JSON.parse((await commandsFor(box.machineId))[0]!.metadata_json!).forwarded).toBe(true);
  });

  it("a message in an unbound named channel gets the rate-limited hint and queues nothing", async () => {
    const box = await mkBox();
    const named = await seedNamedChannel(box, "digest:x");
    slack("chat.postMessage", { ok: true, ts: "1700000008.000100", channel: named.channelId });
    await sendEvent(box, { channel: named.channelId, text: "hello?" });
    await sendEvent(box, { channel: named.channelId, text: "anyone?" }); // inside the hint window: silent
    expect(slackOf("chat.postMessage")).toHaveLength(1);
    expect(slackOf("chat.postMessage")[0]!.params.get("channel")).toBe(named.channelId);
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("a channel pigeon never addressed is ignored silently", async () => {
    const box = await mkBox();
    const res = await sendEvent(box, { channel: "CUNKNOWN1", text: "hi" });
    expect(res.status).toBe(200);
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("an empty message is answered in the channel, once per event", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("chat.postMessage", { ok: true, ts: "1700000009.000100", channel: ch.channelId });
    const body = eventBody(box, { channel: ch.channelId, text: "   " });
    await call(box, await signed(box, "events", body, "application/json"));
    await call(box, await signed(box, "events", body, "application/json"));
    expect(slackOf("chat.postMessage")).toHaveLength(1);
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("a file is downloaded with the bot token into R2 after the ack, then queued with its MediaRef", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    let auth: string | undefined;
    fetchMock
      .get("https://files.slack.com")
      .intercept({ method: "GET", path: "/files-pri/T1-F1/download/notes.txt" })
      .reply(200, (opts: { headers?: Record<string, string> }) => {
        const headers = opts.headers ?? {};
        auth = headers["authorization"] ?? headers["Authorization"];
        return "file bytes";
      }, { headers: { "content-type": "text/plain" } });
    const waits: Waits = [];
    const res = await sendEvent(
      box,
      {
        channel: ch.channelId,
        subtype: "file_share",
        text: "see attached",
        files: [
          {
            id: "F1",
            name: "notes.txt",
            mimetype: "text/plain",
            size: 10,
            url_private_download: "https://files.slack.com/files-pri/T1-F1/download/notes.txt",
          },
        ],
      },
      {},
      waits,
    );
    expect(res.status).toBe(200);
    expect(waits).toHaveLength(1);
    await Promise.all(waits);
    expect(auth).toBe("Bearer xoxb-bot");
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    const media = JSON.parse(rows[0]!.media_json!);
    expect(media).toMatchObject({ mime: "text/plain", filename: "notes.txt", size: 10 });
    expect(rows[0]!.command).toBe("see attached");
    const obj = await env.MEDIA.get(media.key);
    expect(await obj!.text()).toBe("file bytes");
  });

  it("a file whose URL is not files.slack.com is never fetched (the bot token would go with it)", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("chat.postMessage", { ok: true, ts: "1700000010.000100", channel: ch.channelId });
    await sendEvent(box, {
      channel: ch.channelId,
      subtype: "file_share",
      text: "x",
      files: [{ id: "F2", name: "a.txt", mimetype: "text/plain", size: 1, url_private_download: "https://evil.example/a.txt" }],
    });
    expect(slackOf("chat.postMessage")[0]!.params.get("text")).toContain("Could not download a.txt from Slack");
    // The text is not lost with the file.
    const rows = await commandsFor(box.machineId);
    expect(rows.map((r) => [r.command, r.media_json])).toEqual([["x", null]]);
  });

  it("a file over 20MB is refused in the channel", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("chat.postMessage", { ok: true, ts: "1700000011.000100", channel: ch.channelId });
    await sendEvent(box, {
      channel: ch.channelId,
      subtype: "file_share",
      files: [{ id: "F3", name: "big.bin", size: 21 * 1024 * 1024, url_private_download: "https://files.slack.com/x" }],
    });
    expect(slackOf("chat.postMessage")[0]!.params.get("text")).toContain("big.bin: file too large");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("several files queue one command each, in order, the text riding on the first; a retry fetches nothing", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    for (const n of ["a", "b"]) {
      fetchMock
        .get("https://files.slack.com")
        .intercept({ method: "GET", path: `/f/${n}.png` })
        .reply(200, `bytes-${n}`, { headers: { "content-type": "image/png" } });
    }
    const mk = (n: string) => ({
      id: `F${n}`,
      name: `${n}.png`,
      mimetype: "image/png",
      size: 7,
      original_w: 10,
      original_h: 10,
      url_private_download: `https://files.slack.com/f/${n}.png`,
    });
    const body = eventBody(box, { channel: ch.channelId, subtype: "file_share", text: "what's wrong", files: [mk("a"), mk("b")] });
    const waits: Waits = [];
    await call(box, await signed(box, "events", body, "application/json"), waits);
    await Promise.all(waits);
    // The retry: already seen, so no download is attempted (an unexpected fetch would fail the test).
    const again: Waits = [];
    await call(box, await signed(box, "events", body, "application/json"), again);
    expect(again).toEqual([]);
    const rows = await commandsFor(box.machineId);
    expect(rows.map((r) => [r.command, JSON.parse(r.media_json!).filename])).toEqual([
      ["what's wrong", "a.png"],
      ["", "b.png"],
    ]);
  });

  it("a failed download is reported in the channel", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    fetchMock.get("https://files.slack.com").intercept({ method: "GET", path: "/f/gone" }).reply(404, "no");
    slack("chat.postMessage", { ok: true, ts: "1700000012.000100", channel: ch.channelId });
    await sendEvent(box, {
      channel: ch.channelId,
      subtype: "file_share",
      text: "",
      files: [{ id: "F9", name: "gone.txt", mimetype: "text/plain", size: 3, url_private_download: "https://files.slack.com/f/gone" }],
    });
    expect(slackOf("chat.postMessage")[0]!.params.get("text")).toContain("Could not download gone.txt from Slack");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("pickSlackFile: a large photo uses the largest thumbnail within 1568px", () => {
    expect(
      pickSlackFile({
        id: "F",
        name: "p.jpg",
        mimetype: "image/jpeg",
        size: 9_000_000,
        original_w: 4000,
        original_h: 3000,
        url_private_download: "https://files.slack.com/orig",
        thumb_720: "https://files.slack.com/t720",
        thumb_1024: "https://files.slack.com/t1024",
        thumb_1024_w: 1024,
      }),
    ).toEqual({ url: "https://files.slack.com/t1024", mime: "image/jpeg", filename: "p.jpg", size: 0, original: false });
    expect(
      pickSlackFile({ id: "F", name: "s.png", mimetype: "image/png", size: 5, original_w: 100, original_h: 80, url_private_download: "https://files.slack.com/o" }),
    ).toMatchObject({ url: "https://files.slack.com/o", original: true });
  });

  it("SLACK_APP_COMMANDS is exactly the manifest's slash commands", () => {
    const manifest = JSON.parse(manifestRaw) as { features: { slash_commands: Array<{ command: string }> } };
    expect([...SLACK_APP_COMMANDS].sort()).toEqual(manifest.features.slash_commands.map((c) => c.command).sort());
  });

  it("slackTextToPlain decodes Slack markup", () => {
    expect(slackTextToPlain("a &lt; b &amp;&amp; c &gt; d")).toBe("a < b && c > d");
    expect(slackTextToPlain("<https://example.com|example.com> and <https://x.io/p>")).toBe("https://example.com and https://x.io/p");
    expect(slackTextToPlain("<https://x.io|the docs>")).toBe("the docs (https://x.io)");
    expect(slackTextToPlain("mail <mailto:a@b.c|a@b.c>, <@U123>, <#C1|general>, <!here>")).toBe("mail a@b.c, @U123, #general, @here");
    expect(slackTextToPlain("&amp;lt;")).toBe("&lt;");
  });

  it("sweepSlackSeenEvents drops rows past 48 h", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT INTO slack_seen_events (event_id, created_at) VALUES (?, ?), (?, ?)")
      .bind("EvOLD" + stamp(), now - 49 * 3600_000, "EvNEW" + stamp(), now)
      .run();
    expect(await sweepSlackSeenEvents(env.DB, now)).toBeGreaterThanOrEqual(1);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM slack_seen_events WHERE created_at < ?")
      .bind(now - 48 * 3600_000)
      .first<{ n: number }>();
    expect(left!.n).toBe(0);
  });
});

// ─── slash commands ────────────────────────────────────────────────────────

describe("slash commands", () => {
  it("/kill in a session's channel queues a kill and answers in the channel", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const res = await sendCommand(box, "/kill", "", ch.channelId);
    const body = await json(res);
    expect(body.response_type).toBe("in_channel");
    expect(body.text).toContain(`Killing session \`${ch.sessionId}\` on ${box.machineId}`);
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ command_type: "kill", session_id: ch.sessionId, chat_id: box.chat, message_thread_id: ch.handle });
  });

  it("/kill <prefix> works in #alerts, which has no session; an ambiguous prefix is refused", async () => {
    const box = await mkBox();
    const alerts = await seedNamedChannel(box, "_alerts");
    const base = `ses_zz${stamp()}`;
    const one = await seedSession(box.machineId, `${base}aaaa`);
    const res = await sendCommand(box, "/kill", base.slice(0, 12), alerts.channelId);
    expect((await json(res)).response_type).toBe("in_channel");
    expect((await commandsFor(box.machineId))[0]).toMatchObject({ command_type: "kill", session_id: one, message_thread_id: alerts.handle });

    await seedSession(box.machineId, `${base}bbbb`);
    const amb = await json(await sendCommand(box, "/kill", base, alerts.channelId));
    expect(amb.response_type).toBe("ephemeral");
    expect(amb.text).toContain("is ambiguous; nothing was done");
    expect(await commandsFor(box.machineId)).toHaveLength(1);
  });

  it("/kill with no session in the channel and no id is refused; malformed args answer with usage", async () => {
    const box = await mkBox();
    const alerts = await seedNamedChannel(box, "_alerts");
    const none = await json(await sendCommand(box, "/kill", "", alerts.channelId));
    expect(none.response_type).toBe("ephemeral");
    expect(none.text).toContain("This channel has no session");
    const usage = await json(await sendCommand(box, "/kill", "now", alerts.channelId));
    expect(usage.text).toContain("Usage (the session id is optional");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("/kill in a coordinator's bound named channel does not follow the binding: no kill is queued", async () => {
    const box = await mkBox();
    const coord = await seedSession(box.machineId);
    const named = await seedNamedChannel(box, "stallwatch:prog3");
    await env.DB.prepare("INSERT INTO named_topic_bindings (chat_id, topic_key, session_id, bound_at) VALUES (?, ?, ?, ?)")
      .bind(box.chat, "stallwatch:prog3", coord, Date.now())
      .run();
    const body = await json(await sendCommand(box, "/kill", "", named.channelId));
    expect(body.response_type).toBe("ephemeral");
    expect(body.text).toContain("This channel has no session");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("a command typed in a channel with no handle mints one, so the daemon's reply lands there", async () => {
    const box = await mkBox();
    const sessionId = await seedSession(box.machineId);
    await sendCommand(box, "/model", sessionId, "CFRESH01");
    const row = (await commandsFor(box.machineId))[0]!;
    expect(row.command_type).toBe("model_list");
    const conv = await env.DB.prepare("SELECT handle FROM slack_conversations WHERE team_id = ? AND channel_id = ?")
      .bind(box.ws.teamId, "CFRESH01")
      .first<{ handle: number }>();
    expect(row.message_thread_id).toBe(conv!.handle);
  });

  it("/mcp and /model parse their arguments like Telegram", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await sendCommand(box, "/mcp", "enable slack", ch.channelId);
    await sendCommand(box, "/model", "anthropic/claude", ch.channelId);
    expect((await commandsFor(box.machineId)).map((r) => [r.command_type, r.command])).toEqual([
      ["mcp_enable", "slack"],
      ["model_set", "anthropic/claude"],
    ]);
  });

  it("/launch queues a launch with the channel's session as tag inheritance", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const body = await json(await sendCommand(box, "/launch", `${box.machineId} pigeon say hello`, ch.channelId));
    expect(body.response_type).toBe("in_channel");
    expect(body.text).toContain(`Launching on ${box.machineId} in pigeon`);
    const row = (await commandsFor(box.machineId))[0]!;
    expect(row).toMatchObject({ command_type: "launch", command: "say hello", chat_id: box.chat, message_thread_id: ch.handle });
    expect(JSON.parse(row.metadata_json!)).toEqual({ inheritFromSessionId: ch.sessionId });
  });

  it("slash-command text is taken as typed: Slack does not escape it (should_escape false), so <, > and & survive", async () => {
    // Live check pigeon-4ogz.8: `/launch ... a<b && "q" > c` arrived raw, and decoding it as
    // message markup ate `<b && "q" >` as if it were a link.
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await sendCommand(box, "/launch", `${box.machineId} pigeon echo a<b && "q" > c &lt;kept&gt;`, ch.channelId);
    expect((await commandsFor(box.machineId))[0]).toMatchObject({ command: 'echo a<b && "q" > c &lt;kept&gt;' });
  });

  it("/launch in a coordinator's bound channel inherits from the coordinator", async () => {
    const box = await mkBox();
    const coord = await seedSession(box.machineId);
    const named = await seedNamedChannel(box, "stallwatch:prog2");
    await env.DB.prepare("INSERT INTO named_topic_bindings (chat_id, topic_key, session_id, bound_at) VALUES (?, ?, ?, ?)")
      .bind(box.chat, "stallwatch:prog2", coord, Date.now())
      .run();
    await sendCommand(box, "/launch", `${box.machineId} pigeon go`, named.channelId);
    const row = (await commandsFor(box.machineId))[0]!;
    expect(JSON.parse(row.metadata_json!)).toEqual({ inheritFromSessionId: coord });
  });

  it("a command from a DM gets no handle (its reply goes to #alerts); ssl_check is a plain 200", async () => {
    const box = await mkBox();
    const sessionId = await seedSession(box.machineId);
    await sendCommand(box, "/kill", sessionId, "D0SELFDM");
    expect((await commandsFor(box.machineId))[0]!.message_thread_id).toBeNull();
    const ssl = new URLSearchParams({ ssl_check: "1", token: "legacy" }).toString();
    const res = await call(box, await signed(box, "commands", ssl, "application/x-www-form-urlencoded"));
    expect(res.status).toBe(200);
  });

  it("/launch to a machine not recently seen is refused; a malformed one answers with usage", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const off = await json(await sendCommand(box, "/launch", "nosuchbox pigeon hi", ch.channelId));
    expect(off.text).toContain("nosuchbox is not recently seen");
    const usage = await json(await sendCommand(box, "/launch", "", ch.channelId));
    expect(usage.response_type).toBe("ephemeral");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("/retitle renames the channel and topic, keeping the directory", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("conversations.info", { ok: true, channel: { id: ch.channelId, name: "old", topic: { value: "old" } } });
    slack("conversations.rename", { ok: true, channel: { id: ch.channelId, name: "new" } });
    slack("conversations.setTopic", { ok: true });
    const body = await json(await sendCommand(box, "/retitle", "Better name", ch.channelId));
    expect(body.response_type).toBe("in_channel");
    expect(body.text).toContain('to "Better name · ~/proj"');
    expect(slackOf("conversations.rename")[0]!.params.get("name")).toMatch(/^better-name-/);
    const label = await env.DB.prepare("SELECT label FROM sessions WHERE session_id = ?").bind(ch.sessionId).first<{ label: string }>();
    expect(label!.label).toBe("Better name · ~/proj");
    const usage = await json(await sendCommand(box, "/retitle", "", ch.channelId));
    // Escaped for Slack mrkdwn: a bare <...> would be read as a link.
    expect(usage.text).toContain("Usage: /retitle &lt;new title&gt;");
  });

  it("/tag <session-id> <tag> works in #alerts; other /tag forms there are refused", async () => {
    const box = await mkBox();
    const alerts = await seedNamedChannel(box, "_alerts");
    const sessionId = await seedSession(box.machineId);
    const ok = await json(await sendCommand(box, "/tag", `${sessionId} my-program`, alerts.channelId));
    expect(ok.response_type).toBe("in_channel");
    const row = (await commandsFor(box.machineId))[0]!;
    expect(row).toMatchObject({ command_type: "tag_set", command: "my-program", session_id: sessionId });
    expect(JSON.parse(row.metadata_json!)).toEqual({ targetSessionId: sessionId });
    const top = await json(await sendCommand(box, "/tag", "", alerts.channelId));
    expect(top.response_type).toBe("ephemeral");
    expect(await commandsFor(box.machineId)).toHaveLength(1);
  });

  it("/tag in a session's channel lists that machine's backlog", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await sendCommand(box, "/tag", "list", ch.channelId);
    expect((await commandsFor(box.machineId))[0]).toMatchObject({ command_type: "tag_list", session_id: ch.sessionId });
  });

  it("a command from anyone but the owner is dropped silently", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const res = await sendCommand(box, "/kill", "", ch.channelId, "UOTHER");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("a machine not recently seen refuses a session command", async () => {
    const box = await mkBox({ online: false });
    const ch = await seedSessionChannel(box);
    const body = await json(await sendCommand(box, "/kill", "", ch.channelId));
    expect(body.text).toContain(`${box.machineId} is not recently seen`);
    expect(await commandsFor(box.machineId)).toEqual([]);
  });
});

// ─── interactivity ─────────────────────────────────────────────────────────

describe("interactivity", () => {
  it("a button's value is read as callback_data: token -> session, with the question id", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await seedPost(box, ch.channelId, "1700000020.000100", "Pick one", {
      sessionId: ch.sessionId,
      notificationId: `q:${ch.sessionId}:req-9`,
      token: "TOKQ1",
    });
    const res = await sendAction(box, ch.channelId, { value: "cmd:TOKQ1:v2:q0" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session_id: ch.sessionId, command_type: "execute", command: "v2:q0", chat_id: box.chat });
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({ questionRequestId: "req-9" });
  });

  it("a URL button and a non-owner press are acked and ignored", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await seedPost(box, ch.channelId, "1700000021.000100", "x", { sessionId: ch.sessionId, token: "TOKQ2" });
    expect((await sendAction(box, ch.channelId, { url: "https://acme.slack.com/archives/C1" })).status).toBe(200);
    expect((await sendAction(box, ch.channelId, { value: "cmd:TOKQ2:q0" }, "UOTHER")).status).toBe(200);
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("an unknown token says so ephemerally", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("chat.postEphemeral", { ok: true });
    await sendAction(box, ch.channelId, { value: "cmd:NOPE:q0" });
    expect(slackOf("chat.postEphemeral")[0]!.params.get("text")).toBe("Session expired");
    expect(slackOf("chat.postEphemeral")[0]!.params.get("user")).toBe(OWNER);
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("quote Answer button: missing quote says so ephemerally", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("chat.postEphemeral", { ok: true });
    await sendAction(box, ch.channelId, { value: "quote:qid_expired" });
    expect(slackOf("chat.postEphemeral")[0]!.params.get("text")).toBe("This quote has expired. Run /quote again.");
    expect(slackOf("chat.postEphemeral")[0]!.params.get("user")).toBe(OWNER);
  });

  it("quote Answer button: opens answer modal via views.open with trigger_id and view", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [
        {
          header: "# 11-24 13:05 (wake: mail) · ask",
          lines: ["quote line"],
          first: true,
        },
      ],
      total: 1,
    };
    await putQuote(env.DB, quoteId, stored);

    slack("views.open", { ok: true });
    const res = await sendAction(box, ch.channelId, { value: `quote:${quoteId}` }, OWNER, "trig-999");
    expect(res.status).toBe(200);

    const call = slackOf("views.open")[0]!;
    expect(call.params.get("trigger_id")).toBe("trig-999");
    const view = JSON.parse(call.params.get("view")!);
    expect(view.callback_id).toBe("quote_answer");
    expect(view.private_metadata).toBe(JSON.stringify({ quoteId, channelId: ch.channelId }));
  });

  it("quote Answer button: failure of views.open posts ephemeral with the error", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [
        {
          header: "# Header",
          lines: ["line"],
          first: true,
        },
      ],
      total: 1,
    };
    await putQuote(env.DB, quoteId, stored);

    slack("views.open", { ok: false, error: "expired_trigger_id" });
    slack("chat.postEphemeral", { ok: true });
    const res = await sendAction(box, ch.channelId, { value: `quote:${quoteId}` });
    expect(res.status).toBe(200);

    expect(slackOf("chat.postEphemeral")[0]!.params.get("text")).toBe("expired_trigger_id");
  });

  it("quote Answer button: thrown fetch in views.open logs and posts ephemeral without throwing", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [
        {
          header: "# Header",
          lines: ["line"],
          first: true,
        },
      ],
      total: 1,
    };
    await putQuote(env.DB, quoteId, stored);

    fetchMock
      .get("https://slack.com")
      .intercept({ method: "POST", path: "/api/views.open" })
      .replyWithError(new Error("network failure"));
    slack("chat.postEphemeral", { ok: true });

    const res = await sendAction(box, ch.channelId, { value: `quote:${quoteId}` });
    expect(res.status).toBe(200);

    const ephemeralCalls = slackOf("chat.postEphemeral");
    expect(ephemeralCalls).toHaveLength(1);
    expect(ephemeralCalls[0]!.params.get("text")).toBe("Could not open modal");
  });

  it("quote Answer button: non-owner press is ignored", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const res = await sendAction(box, ch.channelId, { value: `quote:${quoteId}` }, "UOTHER");
    expect(res.status).toBe(200);
    expect(slackCalls).toHaveLength(0);
  });
});

describe("interactivity: view_submission", () => {
  it("non-owner submission is ignored with 200 {}", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const res = await sendSubmission(box, {
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId: "qid", channelId: ch.channelId }),
      state: { values: { a1: { answer: { value: "ans" } } } },
    }, "UOTHER");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(await commandsFor(box.machineId)).toHaveLength(0);
  });

  it("expired quote returns errors on a1", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const res = await sendSubmission(box, {
      id: "V_EXP",
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId: "qid_missing", channelId: ch.channelId }),
      state: { values: { a1: { answer: { value: "ans" } } } },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      response_action: "errors",
      errors: { a1: "This quote has expired. Copy your answers and run /quote again." },
    });
  });

  it("blank answers returns error on a1: Type an answer under at least one passage", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [{ header: "# Header", lines: ["line"], first: true }],
      total: 1,
    };
    await putQuote(env.DB, quoteId, stored);

    const res = await sendSubmission(box, {
      id: "V_BLANK",
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: { values: { a1: { answer: { value: "   \n  " } } } },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      response_action: "errors",
      errors: { a1: "Type an answer under at least one passage." },
    });
  });

  it("composed text too long returns error on first answered block", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [
        { header: "# Header 1", lines: ["line 1"], first: true },
        { header: "# Header 2", lines: ["line 2"], first: true },
      ],
      total: 2,
    };
    await putQuote(env.DB, quoteId, stored);

    // Answer to a2 is huge (over 35,000 chars, answers dominate > 30,000)
    const res = await sendSubmission(box, {
      id: "V_TOOLONG",
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: {
        values: {
          a1: { answer: { value: "" } },
          a2: { answer: { value: "x".repeat(35_001) } },
        },
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.response_action).toBe("errors");
    expect(body.errors.a2).toBe("Your answers are too long (35001 characters); shorten them.");
  });

  it("too-long composed text where passages dominate returns 'Too long to send (<n> of 35000 characters); answer fewer passages.'", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    // 35 passages of ~900 line chars each (each <= 12 lines and <= 1500 chars so not elided)
    // plus answers totaling ~7000 chars (<= 30000 chars)
    // Total text > 35,000 chars (~38,000 chars)
    const passages = Array.from({ length: 35 }, (_, i) => ({
      header: `# Header ${i + 1}`,
      lines: [
        `line 1: ${"a".repeat(300)}`,
        `line 2: ${"b".repeat(300)}`,
        `line 3: ${"c".repeat(300)}`,
      ],
      first: true,
    }));
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages,
      total: 35,
    };
    await putQuote(env.DB, quoteId, stored);

    const values: Record<string, { answer: { value: string } }> = {};
    for (let i = 1; i <= 35; i++) {
      values[`a${i}`] = { answer: { value: "ans".repeat(67) } }; // 201 chars * 35 = 7035 chars
    }

    const res = await sendSubmission(box, {
      id: "V_TOOLONG_PASSAGES",
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: { values },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.response_action).toBe("errors");
    expect(body.errors.a1).toMatch(/^Too long to send \(\d+ of 35000 characters\); answer fewer passages\.$/);
  });

  it("queue full returns response_action errors on the first answer block", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [
        { header: "# Header 1", lines: ["line 1"], first: true },
        { header: "# Header 2", lines: ["line 2"], first: true },
      ],
      total: 2,
    };
    await putQuote(env.DB, quoteId, stored);

    const stmts = Array.from({ length: 100 }, (_, i) =>
      env.DB.prepare(
        "INSERT INTO commands (command_id, machine_id, session_id, chat_id, command, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
      ).bind(`cmd_fill_${stamp()}_${i}`, box.machineId, ch.sessionId, `slack:${box.ws.teamId}`, "noop", Date.now()),
    );
    await env.DB.batch(stmts);

    const res = await sendSubmission(box, {
      id: "V_QFULL",
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: {
        values: {
          a1: { answer: { value: "" } },
          a2: { answer: { value: "my answer" } },
        },
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      response_action: "errors",
      errors: { a2: `Queue full for ${box.machineId}; try again shortly.` },
    });
  });

  it("happy path: queues execute command with senderId, posts copy into channel, returns response_action clear", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [
        { header: "# 11-24 13:05 (wake: mail) · ask", lines: ["q1"], first: true },
        { header: "# 11-24 13:05 (wake: mail) · ask", lines: ["q2"], first: false },
      ],
      total: 2,
    };
    await putQuote(env.DB, quoteId, stored);

    slack("chat.postMessage", { ok: true, ts: "1700000000.000100" });

    const viewId = `V_${stamp()}`;
    const res = await sendSubmission(box, {
      id: viewId,
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: {
        values: {
          a1: { answer: { value: "my answer to 1" } },
          a2: { answer: { value: "" } },
        },
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ response_action: "clear" });

    // Verify command was queued
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!).toMatchObject({
      session_id: ch.sessionId,
      command_type: "execute",
      chat_id: box.chat,
      message_thread_id: ch.handle,
    });
    expect(rows[0]!.command).toBe("# 11-24 13:05 (wake: mail) · ask\n> q1\nmy answer to 1");
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({ senderId: OWNER });

    // Verify copy was posted into the channel
    const posts = slackOf("chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.params.get("text")).toBe("🧑 via /quote\n# 11-24 13:05 (wake: mail) · ask\n&gt; q1\nmy answer to 1");
  });

  it("splits the copy post into multiple posts when answer is long (> 3500 chars)", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    // 3 passages, each answered with ~2000 chars -> total composed text ~6500 chars
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [
        { header: "# Header 1", lines: ["q1"], first: true },
        { header: "# Header 2", lines: ["q2"], first: true },
        { header: "# Header 3", lines: ["q3"], first: true },
      ],
      total: 3,
    };
    await putQuote(env.DB, quoteId, stored);

    slack("chat.postMessage", { ok: true, ts: "1700000000.000100" });
    slack("chat.postMessage", { ok: true, ts: "1700000000.000101" });
    slack("chat.postMessage", { ok: true, ts: "1700000000.000102" });

    const ans1 = "1".repeat(2000);
    const ans2 = "2".repeat(2000);
    const ans3 = "3".repeat(2000);

    const res = await sendSubmission(box, {
      id: "V_LONG_SPLIT",
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: {
        values: {
          a1: { answer: { value: ans1 } },
          a2: { answer: { value: ans2 } },
          a3: { answer: { value: ans3 } },
        },
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ response_action: "clear" });

    // Verify command was queued
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);

    // Verify copy post was split into multiple posts
    const posts = slackOf("chat.postMessage");
    expect(posts.length).toBeGreaterThan(1);
    for (const post of posts) {
      expect(post.params.get("text")!.length).toBeLessThanOrEqual(3500);
    }
    // First post has prefix
    expect(posts[0]!.params.get("text")).toMatch(/^🧑 via \/quote\n/);
    // Subsequent posts do not have prefix
    for (let i = 1; i < posts.length; i++) {
      expect(posts[i]!.params.get("text")).not.toMatch(/^🧑 via \/quote\n/);
    }
  });

  it("duplicate view id is ignored (returns {})", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [{ header: "# Header", lines: ["q"], first: true }],
      total: 1,
    };
    await putQuote(env.DB, quoteId, stored);

    slack("chat.postMessage", { ok: true, ts: "1700000000.000101" });

    const viewId = `V_DUP_${stamp()}`;
    const makeReq = () =>
      sendSubmission(box, {
        id: viewId,
        callback_id: "quote_answer",
        private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
        state: { values: { a1: { answer: { value: "ans" } } } },
      });

    const res1 = await makeReq();
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ response_action: "clear" });

    const res2 = await makeReq();
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({});

    // Only 1 command queued
    expect(await commandsFor(box.machineId)).toHaveLength(1);
  });

  it("prefixes copy post when resolved session differs from quoted session", async () => {
    const box = await mkBox();
    const oldSessionId = await seedSession(box.machineId);
    const newSessionId = await seedSession(box.machineId);
    const named = await seedNamedChannel(box, "stallwatch:rotated");

    // Initially bound to oldSessionId, quote created
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: oldSessionId,
      passages: [{ header: "# Header", lines: ["q"], first: true }],
      total: 1,
    };
    await putQuote(env.DB, quoteId, stored);

    // Coordinator rotated to newSessionId
    await env.DB.prepare(
      "INSERT OR REPLACE INTO named_topic_bindings (chat_id, topic_key, session_id, bound_at) VALUES (?, ?, ?, ?)",
    )
      .bind(box.chat, "stallwatch:rotated", newSessionId, Date.now())
      .run();

    slack("chat.postMessage", { ok: true, ts: "1700000000.000102" });

    const res = await sendSubmission(box, {
      id: `V_ROT_${stamp()}`,
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: named.channelId }),
      state: { values: { a1: { answer: { value: "new answer" } } } },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ response_action: "clear" });

    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.session_id).toBe(newSessionId);

    const posts = slackOf("chat.postMessage");
    expect(posts[0]!.params.get("text")).toBe(
      "(the quoted session was replaced; sent to the current one)\n🧑 via /quote\n# Header\n&gt; q\nnew answer",
    );
  });

  it("queues /quote with notes in metadataJson and notes it in the ephemeral ack", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const res = await sendCommand(box, "/quote", "3\n- approve PR 264\n- hold deploy", ch.channelId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { text: string; response_type?: string };
    expect(body.text).toContain("last 3 (with notes)");
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.command_type).toBe("quote");
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({
      pick: { kind: "last", n: 3 },
      full: false,
      notes: "- approve PR 264\n- hold deploy",
    });
  });

  it("preserves leading newline in Slack /quote so '/quote\\n2 bugs left' is notes, not last-2", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const res = await sendCommand(box, "/quote", "\n2 bugs left, fix first", ch.channelId);
    expect(res.status).toBe(200);
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({
      pick: { kind: "since" },
      full: false,
      notes: "2 bugs left, fix first",
    });
  });

  it("refuses /quote notes over 16,000 characters ephemerally and preserves notes", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const res = await sendCommand(box, "/quote", "a".repeat(16_001), ch.channelId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { text: string };
    expect(body.text).toContain("too long");
    expect(body.text).toContain("Your notes (copy before retrying):");
    expect(await commandsFor(box.machineId)).toHaveLength(0);
  });

  it("view_submission joins multi-box general + general2 answers in order", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [{ header: "# H", lines: ["q"], first: true }],
      total: 1,
      unmatchedNotes: ["part 1", "part 2"],
    };
    await putQuote(env.DB, quoteId, stored);

    slack("chat.postMessage", { ok: true, ts: "1700000000.000104" });
    const res = await sendSubmission(box, {
      id: `V_GEN_MULTI_${stamp()}`,
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: {
        values: {
          a1: { answer: { value: "ans 1" } },
          general2: { answer: { value: "part 2" } },
          general: { answer: { value: "part 1" } },
        },
      },
    });
    expect(await res.json()).toEqual({ response_action: "clear" });
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.command).toBe("# H\n> q\nans 1\n\n# Other notes\npart 1\n\npart 2");
  });

  it("view_submission includes general (unmatched) notes and validates empty general-only modal on 'general'", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const stored: StoredQuote = {
      v: 1,
      sessionId: ch.sessionId,
      passages: [],
      total: 0,
      unmatchedNotes: ["stand-alone note"],
    };
    await putQuote(env.DB, quoteId, stored);

    // Blank submission on a general-only modal reports error on "general", not "a1"
    const blankRes = await sendSubmission(box, {
      id: `V_GEN_BLANK_${stamp()}`,
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: { values: { general: { answer: { value: "   " } } } },
    });
    expect(await blankRes.json()).toEqual({
      response_action: "errors",
      errors: { general: "Type a note to send." },
    });

    // Non-blank submission queues the note
    slack("chat.postMessage", { ok: true, ts: "1700000000.000103" });
    const okRes = await sendSubmission(box, {
      id: `V_GEN_OK_${stamp()}`,
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: { values: { general: { answer: { value: "stand-alone note" } } } },
    });
    expect(await okRes.json()).toEqual({ response_action: "clear" });
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.command).toBe("stand-alone note");
  });

  it("returns error on session ended when no session is found", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const quoteId = `qid_${stamp()}`;
    const deadSessionId = "ses_dead_and_gone";
    const stored: StoredQuote = {
      v: 1,
      sessionId: deadSessionId,
      passages: [{ header: "# Header", lines: ["q"], first: true }],
      total: 1,
    };
    await putQuote(env.DB, quoteId, stored);

    // Delete the session channel row from topics so channel has no session
    await env.DB.prepare("DELETE FROM topics WHERE session_id = ?").bind(ch.sessionId).run();

    const res = await sendSubmission(box, {
      id: `V_DEAD_${stamp()}`,
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: { values: { a1: { answer: { value: "ans" } } } },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      response_action: "errors",
      errors: { a1: "That session has ended." },
    });
  });
});

// ─── behaviour the Telegram webhook suite used to cover (pigeon-4ogz.13) ───
//
// The Telegram ingress was deleted. What its tests checked that is not Telegram's own shape (the
// route-level queueing, metadata, refusals) is kept here against the Slack ingress, which shares
// `parseChatCommand`, `resolveSessionRef` and the command queue with it.

describe("events: refusals and bound channels", () => {
  it("a plain (non-thread) message in a bound named channel goes to the bound session, with the sender", async () => {
    const box = await mkBox();
    const sessionId = await seedSession(box.machineId);
    const named = await seedNamedChannel(box, "stallwatch:plain");
    await env.DB.prepare("INSERT INTO named_topic_bindings (chat_id, topic_key, session_id, bound_at) VALUES (?, ?, ?, ?)")
      .bind(box.chat, "stallwatch:plain", sessionId, Date.now())
      .run();
    await sendEvent(box, { channel: named.channelId, text: "status?" });
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session_id: sessionId, command: "status?", command_type: "execute", message_thread_id: named.handle });
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({ senderId: OWNER, ...SENT });
  });

  it("a bound channel whose session row is gone is inert: the digest hint, not 'Session not found'", async () => {
    const box = await mkBox();
    const sessionId = await seedSession(box.machineId);
    const named = await seedNamedChannel(box, "stallwatch:gone");
    await env.DB.prepare("INSERT INTO named_topic_bindings (chat_id, topic_key, session_id, bound_at) VALUES (?, ?, ?, ?)")
      .bind(box.chat, "stallwatch:gone", sessionId, Date.now())
      .run();
    await env.DB.prepare("DELETE FROM sessions WHERE session_id = ?").bind(sessionId).run();
    slack("chat.postMessage", { ok: true, ts: "1700000030.000100", channel: named.channelId });
    await sendEvent(box, { channel: named.channelId, text: "anyone?" });
    expect(slackOf("chat.postMessage")).toHaveLength(1);
    expect(slackOf("chat.postMessage")[0]!.params.get("text")).not.toContain("Session not found");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("a session's channel whose session row is gone answers 'Session not found' and queues nothing", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await env.DB.prepare("DELETE FROM sessions WHERE session_id = ?").bind(ch.sessionId).run();
    slack("chat.postMessage", { ok: true, ts: "1700000031.000100", channel: ch.channelId });
    await sendEvent(box, { channel: ch.channelId, text: "hello" });
    expect(slackOf("chat.postMessage")[0]!.params.get("text")).toBe("Session not found");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("a command over the length limit is refused in the channel and queues nothing", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("chat.postMessage", { ok: true, ts: "1700000032.000100", channel: ch.channelId });
    await sendEvent(box, { channel: ch.channelId, text: "x".repeat(MAX_COMMAND_LENGTH + 1) });
    expect(slackOf("chat.postMessage")[0]!.params.get("text")).toContain("Command too long");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("a 30k message is accepted", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await sendEvent(box, { channel: ch.channelId, text: "x".repeat(30_000) });
    const cmds = await commandsFor(box.machineId);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.command).toBe("x".repeat(30_000));
  });

  it("a 36k message is refused with the new number", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("chat.postMessage", { ok: true, ts: "1700000032.000100", channel: ch.channelId });
    await sendEvent(box, { channel: ch.channelId, text: "x".repeat(36_000) });
    const posts = slackOf("chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.params.get("text")).toBe("Command too long (36000 chars, max 35000)");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });
});

describe("slash commands: queueing and refusals", () => {
  it("/interrupt and /compact queue for the channel's session", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const a = await json(await sendCommand(box, "/interrupt", "", ch.channelId));
    const b = await json(await sendCommand(box, "/compact", "", ch.channelId));
    expect(a.response_type).toBe("in_channel");
    expect(b.response_type).toBe("in_channel");
    expect((await commandsFor(box.machineId)).map((r) => [r.command_type, r.session_id, r.message_thread_id])).toEqual([
      ["interrupt", ch.sessionId, ch.handle],
      ["compact", ch.sessionId, ch.handle],
    ]);
  });

  it("a session command in a channel whose session row is gone says so and queues nothing", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await env.DB.prepare("DELETE FROM sessions WHERE session_id = ?").bind(ch.sessionId).run();
    const body = await json(await sendCommand(box, "/compact", "", ch.channelId));
    expect(body.response_type).toBe("ephemeral");
    expect(body.text).toContain(`Session \`${ch.sessionId}\` not found.`);
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("an unknown session id is refused, and an explicit id wins over the channel's session", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const none = await json(await sendCommand(box, "/kill", "ses_nosuchsession00", ch.channelId));
    expect(none.response_type).toBe("ephemeral");
    expect(none.text).toMatch(/No session matches/);
    expect(await commandsFor(box.machineId)).toEqual([]);

    const target = await seedSession(box.machineId);
    await sendCommand(box, "/mcp", `${target} enable slack`, ch.channelId);
    await sendCommand(box, "/model", `${target} anthropic/opus`, ch.channelId);
    expect((await commandsFor(box.machineId)).map((r) => [r.command_type, r.command, r.session_id])).toEqual([
      ["mcp_enable", "slack", target],
      ["model_set", "anthropic/opus", target],
    ]);
  });

  it("a named target on a machine not recently seen is refused", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const stale = await mkBox({ online: false });
    const target = await seedSession(stale.machineId);
    const body = await json(await sendCommand(box, "/compact", target, ch.channelId));
    expect(body.text).toBe(`${stale.machineId} is not recently seen.`);
    expect(await commandsFor(stale.machineId)).toEqual([]);
  });

  it("/mcp list, /mcp disable and /model (list) map to their command types", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await sendCommand(box, "/mcp", "list", ch.channelId);
    await sendCommand(box, "/mcp", "disable slack", ch.channelId);
    await sendCommand(box, "/model", "", ch.channelId);
    expect((await commandsFor(box.machineId)).map((r) => [r.command_type, r.command])).toEqual([
      ["mcp_list", ""],
      ["mcp_disable", "slack"],
      ["model_list", ""],
    ]);
  });

  it("/model accepts bare model ids and refuses truncated refs or extra arguments with usage", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const goose = await seedSession(box.machineId, "gse_72976d25-5e64-539f-8cba-433dcaa3aa4b");

    const shortRef = await json(await sendCommand(box, "/model", "ses_abc", ch.channelId));
    expect(shortRef.response_type).toBe("ephemeral");
    expect(shortRef.text).toContain("Usage (the session id is optional");
    expect(shortRef.text).toContain("/model [&lt;session-id&gt;] [&lt;model-id&gt;]");

    const extra = await json(await sendCommand(box, "/model", "a b", ch.channelId));
    expect(extra.response_type).toBe("ephemeral");
    expect(extra.text).toContain("Usage (the session id is optional");

    await sendCommand(box, "/model", "gemini-4-neon", ch.channelId);
    await sendCommand(box, "/model", `${goose} claude-opus-5-6`, ch.channelId);
    expect((await commandsFor(box.machineId)).map((r) => [r.command_type, r.command, r.session_id])).toEqual([
      ["model_set", "gemini-4-neon", ch.sessionId],
      ["model_set", "claude-opus-5-6", goose],
    ]);
  });

  it("/launch --tag keeps the prompt in command and the tag in metadata; no flag and no inheritance queues no metadata", async () => {
    const box = await mkBox();
    const alerts = await seedNamedChannel(box, "_alerts");
    const tagged = await json(await sendCommand(box, "/launch", `${box.machineId} pigeon --tag my-prog fix the bug`, alerts.channelId));
    expect(tagged.text).toContain(", tag my-prog");
    await sendCommand(box, "/launch", `${box.machineId} pigeon plain prompt`, alerts.channelId);
    const rows = await commandsFor(box.machineId);
    expect(rows[0]).toMatchObject({ command_type: "launch", command: "fix the bug", directory: "pigeon" });
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({ tag: "my-prog" });
    expect(rows[1]).toMatchObject({ command: "plain prompt" });
    expect(rows[1]!.metadata_json).toBeNull();
  });

  it("/launch with an invalid tag answers usage and queues nothing", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const body = await json(await sendCommand(box, "/launch", `${box.machineId} pigeon --tag auto:x go`, ch.channelId));
    expect(body.response_type).toBe("ephemeral");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("/launch --backend goose carries the backend, with --tag or with inheritance, but never inherits over --tag", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    await sendCommand(box, "/launch", `${box.machineId} pigeon --backend goose --tag prog go`, ch.channelId);
    await sendCommand(box, "/launch", `${box.machineId} pigeon --backend goose go`, ch.channelId);
    const rows = await commandsFor(box.machineId);
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({ tag: "prog", backend: "goose" });
    expect(JSON.parse(rows[1]!.metadata_json!)).toEqual({ backend: "goose", inheritFromSessionId: ch.sessionId });
  });

  it("/launch --model carries the model in metadata and names it in the ack", async () => {
    const box = await mkBox();
    const alerts = await seedSessionChannel(box);
    const body = await json(await sendCommand(box, "/launch", `${box.machineId} pigeon --model claude-opus-5-5 --tag prog go`, alerts.channelId));
    expect(body.text).toContain(", model claude-opus-5-5");
    const rows = await commandsFor(box.machineId);
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({ tag: "prog", model: "claude-opus-5-5" });
  });

  it("/launch does not inherit from a channel whose session is on another machine", async () => {
    const box = await mkBox();
    const other = await mkBox();
    const ch = await seedSessionChannel(other);
    // Same workspace team as `other`, so the channel is known; the target machine is `box`.
    box.ws.teamId = other.ws.teamId;
    await env.DB.prepare("INSERT OR REPLACE INTO machines (machine_id, last_poll_at) VALUES (?, ?)").bind(box.machineId, Date.now()).run();
    const boxEnv = { ...box.env, [slackSecretKeyForMachine(box.machineId)]: JSON.stringify(box.ws) } as unknown as Env;
    const res = await call({ ...box, env: boxEnv }, await signed({ ...box, env: boxEnv }, "commands", new URLSearchParams({
      team_id: box.ws.teamId, api_app_id: box.ws.appId, user_id: OWNER, channel_id: ch.channelId,
      command: "/launch", text: `${box.machineId} pigeon go`, response_url: "https://example.invalid/r",
    }).toString(), "application/x-www-form-urlencoded"));
    expect(res.status).toBe(200);
    const row = (await commandsFor(box.machineId))[0]!;
    expect(row.command_type).toBe("launch");
    expect(row.metadata_json).toBeNull();
  });

  it("/tag: a malformed form answers usage, an auto: tag is refused, and nothing is queued", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const usage = await json(await sendCommand(box, "/tag", "a b c", ch.channelId));
    expect(usage.response_type).toBe("ephemeral");
    const auto = await json(await sendCommand(box, "/tag", "auto:x", ch.channelId));
    expect(auto.response_type).toBe("ephemeral");
    const dir = await json(await sendCommand(box, "/tag", "dir", ch.channelId));
    expect(dir.response_type).toBe("ephemeral");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("/tag <tag> and /tag <other-session> <tag>: the channel's session routes, the target is tagged", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const other = await seedSession(box.machineId);
    await sendCommand(box, "/tag", "mine", ch.channelId);
    await sendCommand(box, "/tag", `${other} theirs`, ch.channelId);
    const rows = await commandsFor(box.machineId);
    expect(rows.map((r) => [r.command_type, r.command, r.session_id, JSON.parse(r.metadata_json!).targetSessionId])).toEqual([
      ["tag_set", "mine", ch.sessionId, ch.sessionId],
      ["tag_set", "theirs", ch.sessionId, other],
    ]);
  });

  it("/retitle: when the channel edit fails nothing is written and the refusal names the session", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    slack("conversations.info", { ok: false, error: "channel_not_found" });
    const body = await json(await sendCommand(box, "/retitle", "Never applied", ch.channelId));
    expect(body.response_type).toBe("ephemeral");
    expect(body.text).toContain(`Failed to rename the channel of session \`${ch.sessionId}\``);
    const label = await env.DB.prepare("SELECT label FROM sessions WHERE session_id = ?").bind(ch.sessionId).first<{ label: string }>();
    expect(label!.label).toBe("inbound");
  });

  it("/quote in a session's channel queues a quote and replies ephemeral", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);
    const res = await sendCommand(box, "/quote", "5", ch.channelId);
    const body = await json(res);
    expect(body.response_type).toBe("ephemeral");
    expect(body.text).toContain("⏳ Quoting last 5 for inbound. The trim can take a minute or two; the quote will be posted here.");
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      command_type: "quote",
      command: "/quote 5",
      session_id: ch.sessionId,
      chat_id: box.chat,
      message_thread_id: ch.handle,
    });
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({
      pick: { kind: "last", n: 5 },
      full: false,
    });
  });

  it("/quote in a coordinator's bound named channel queues for the bound session", async () => {
    const box = await mkBox();
    const coord = await seedSession(box.machineId);
    const named = await seedNamedChannel(box, "stallwatch:prog3");
    await env.DB.prepare("INSERT INTO named_topic_bindings (chat_id, topic_key, session_id, bound_at) VALUES (?, ?, ?, ?)")
      .bind(box.chat, "stallwatch:prog3", coord, Date.now())
      .run();
    const res = await sendCommand(box, "/quote", "prev", named.channelId);
    const body = await json(res);
    expect(body.response_type).toBe("ephemeral");
    expect(body.text).toContain("⏳ Quoting since your previous message for inbound. The trim can take a minute or two; the quote will be posted here.");
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      command_type: "quote",
      command: "/quote prev",
      session_id: coord,
      message_thread_id: named.handle,
    });
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({
      pick: { kind: "prev" },
      full: false,
    });
  });

  it("/quote with explicit session id works anywhere and overrides the channel", async () => {
    const box = await mkBox();
    const target = await seedSession(box.machineId);
    const alerts = await seedNamedChannel(box, "_alerts");
    const res = await sendCommand(box, "/quote", `${target} full 3`, alerts.channelId);
    const body = await json(res);
    expect(body.response_type).toBe("ephemeral");
    expect(body.text).toContain("⏳ Quoting last 3 (full) for inbound. The trim can take a minute or two; the quote will be posted in the session's channel.");
    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      command_type: "quote",
      command: `/quote ${target} full 3`,
      session_id: target,
      message_thread_id: alerts.handle,
    });
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({
      pick: { kind: "last", n: 3 },
      full: true,
    });
  });

  it("/quote with unknown session or no session is refused, and malformed args answer usage", async () => {
    const box = await mkBox();
    const alerts = await seedNamedChannel(box, "_alerts");
    const ch = await seedSessionChannel(box);

    const none = await json(await sendCommand(box, "/quote", "ses_nosuchsession00", alerts.channelId));
    expect(none.response_type).toBe("ephemeral");
    expect(none.text).toMatch(/No session matches/);

    const noChan = await json(await sendCommand(box, "/quote", "", alerts.channelId));
    expect(noChan.response_type).toBe("ephemeral");
    expect(noChan.text).toContain("This channel has no session");

    const usage = await json(await sendCommand(box, "/quote", "0", ch.channelId));
    expect(usage.response_type).toBe("ephemeral");
    expect(usage.text).toContain("Usage (the session id is optional");

    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("/quote since <time> queues time pick, rejects mistyped times ephemerally, and passes prose through", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box);

    const bad = await json(await sendCommand(box, "/quote", "since 25:99\nkeep my notes @channel", ch.channelId));
    expect(bad.response_type).toBe("ephemeral");
    expect(bad.text).toContain('Invalid time "25:99"');
    expect(bad.text).toContain("Your text (copy before retrying):");
    expect(bad.text).toContain("keep my notes @\u200dchannel");
    expect(bad.text).not.toContain("Usage (the session id is optional");
    expect(await commandsFor(box.machineId)).toEqual([]);

    const t1 = await json(await sendCommand(box, "/quote", "since 00:07", ch.channelId));
    expect(t1.response_type).toBe("ephemeral");
    expect(t1.text).toContain("⏳ Quoting since 00:07 for inbound. The trim can take a minute or two; the quote will be posted here.");

    const t2 = await json(await sendCommand(box, "/quote", "since 12-27 00:07", ch.channelId));
    expect(t2.response_type).toBe("ephemeral");
    expect(t2.text).toContain("⏳ Quoting since 12-27 00:07 for inbound. The trim can take a minute or two; the quote will be posted here.");

    const prose = await json(await sendCommand(box, "/quote", "since we talked", ch.channelId));
    expect(prose.response_type).toBe("ephemeral");
    expect(prose.text).toContain("⏳ Quoting since your last message (with notes) for inbound.");

    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(3);
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({
      pick: { kind: "time", from: "00:07" },
      full: false,
    });
    expect(JSON.parse(rows[1]!.metadata_json!)).toEqual({
      pick: { kind: "time", from: "12-27 00:07" },
      full: false,
    });
    expect(JSON.parse(rows[2]!.metadata_json!)).toEqual({
      pick: { kind: "since" },
      full: false,
      notes: "since we talked",
    });
  });
});

describe("/quote more & modal draft carry-forward", () => {
  async function seedGooseChannel(box: Box) {
    const sessionId = await seedSession(box.machineId, `gse_${String(++counter).padStart(4, "0")}more${Date.now().toString(36)}`);
    const ch = await seedChannel(box.ws);
    await reserve(env.DB, { sessionId, machineId: box.machineId, chatId: box.chat, name: "goose · ~/proj" });
    await finalize(env.DB, { sessionId, chatId: box.chat, messageThreadId: ch.handle, name: "goose · ~/proj", provisional: false });
    return { sessionId, ...ch };
  }

  async function sendInteractivityRaw(box: Box, payload: Record<string, unknown>) {
    const form = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
    return call(box, await signed(box, "interactivity", form, "application/x-www-form-urlencoded"));
  }

  it("refuses /quote more on opencode (ses_) sessions with preserved notes", async () => {
    const box = await mkBox();
    const ch = await seedSessionChannel(box); // ses_...
    const res = await sendCommand(box, "/quote", "more -- my note", ch.channelId);
    const body = await json(res);
    expect(body.response_type).toBe("ephemeral");
    expect(body.text).toContain("/quote more works only for goose sessions for now.");
    expect(body.text).toContain("my note");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("refuses /quote more when no previous quote exists or lastReplyId is missing", async () => {
    const box = await mkBox();
    const ch = await seedGooseChannel(box);

    const noPrev = await json(await sendCommand(box, "/quote", "more -- keep me", ch.channelId));
    expect(noPrev.response_type).toBe("ephemeral");
    expect(noPrev.text).toContain("No previous /quote found for this session");
    expect(noPrev.text).toContain("keep me");

    // Previous quote without lastReplyId (from older daemon/honkd)
    await putQuote(env.DB, `q_old_${Date.now()}`, {
      v: 1,
      sessionId: ch.sessionId,
      passages: [{ header: "# H1", lines: ["old"], first: true }],
      total: 1,
    });
    const noId = await json(await sendCommand(box, "/quote", "more -- keep me 2", ch.channelId));
    expect(noId.response_type).toBe("ephemeral");
    expect(noId.text).toContain("did not record a reply position");
    expect(noId.text).toContain("keep me 2");

    expect(await commandsFor(box.machineId)).toEqual([]);
  });

  it("queues /quote more with pick.kind=after, inclusive flag, notes, and parentQuoteId", async () => {
    const box = await mkBox();
    const ch = await seedGooseChannel(box);
    const parentId = `q_parent_${Date.now()}`;
    await putQuote(env.DB, parentId, {
      v: 1,
      sessionId: ch.sessionId,
      passages: [{ header: "# H1", lines: ["old"], first: true }],
      total: 1,
      lastReplyId: "msg_42",
      lastReplyInProgress: true,
    });

    const res = await sendCommand(box, "/quote", "more full -- check tests", ch.channelId);
    const body = await json(res);
    expect(body.response_type).toBe("ephemeral");
    expect(body.text).toContain("⏳ Quoting more since last /quote (full) (with notes)");

    const rows = await commandsFor(box.machineId);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.metadata_json!)).toEqual({
      pick: { kind: "after", id: "msg_42", inclusive: true },
      full: true,
      notes: "check tests",
      parentQuoteId: parentId,
    });
  });

  it("saves drafts on modal dispatch_action and view_closed, does not clobber on empty view_closed, and restores on reopen", async () => {
    const box = await mkBox();
    const ch = await seedGooseChannel(box);
    const quoteId = `q_live_${Date.now()}`;
    await putQuote(env.DB, quoteId, {
      v: 1,
      sessionId: ch.sessionId,
      passages: [
        { header: "# H1", lines: ["line 1"], first: true },
        { header: "# H2", lines: ["line 2"], first: true, prefill: "from notes" },
      ],
      total: 2,
      unmatchedNotes: ["unmatched 1"],
    });

    // 1. Live edit via dispatch_action (block_actions from modal) saves draft
    const editRes = await sendInteractivityRaw(box, {
      type: "block_actions",
      api_app_id: box.ws.appId,
      team: { id: box.ws.teamId },
      user: { id: OWNER },
      actions: [{ action_id: "answer", block_id: "a1", type: "plain_text_input", value: "my half-written answer" }],
      view: {
        id: "V1",
        callback_id: "quote_answer",
        private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
        state: {
          values: {
            a1: { answer: { value: "my half-written answer" } },
            a2: { answer: { value: "from notes" } },
            general: { answer: { value: "edited general" } },
          },
        },
      },
    });
    expect(editRes.status).toBe(200);

    // 2. Empty view_closed (Slack's documented behavior for input blocks) must NOT clobber the saved draft
    const closeEmptyRes = await sendInteractivityRaw(box, {
      type: "view_closed",
      api_app_id: box.ws.appId,
      team: { id: box.ws.teamId },
      user: { id: OWNER },
      is_cleared: false,
      view: {
        id: "V1",
        callback_id: "quote_answer",
        private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      },
    });
    expect(closeEmptyRes.status).toBe(200);

    const saved = await getQuoteDraft(env.DB, quoteId);
    expect(saved).toEqual({
      draft: {
        answers: { "1": "my half-written answer", "2": "from notes" },
        general: "edited general",
      },
      submittedAt: null,
      supersededBy: null,
    });

    // 3. Reopening the Answer modal restores the saved draft
    slack("views.open", { ok: true });
    const reopenRes = await sendAction(box, ch.channelId, { value: `quote:${quoteId}` });
    expect(reopenRes.status).toBe(200);
    const openCall = slackOf("views.open").at(-1)!;
    const openedView = JSON.parse(openCall.params.get("view")!) as { blocks: Array<Record<string, unknown>> };
    const a1 = openedView.blocks.find((b) => b.block_id === "a1") as {
      label: { text: string };
      element: { initial_value?: string };
    };
    expect(a1.label.text).toBe("Your answer to [1] (saved draft)");
    expect(a1.element.initial_value).toBe("my half-written answer");

    // 4. Submitting the modal marks submitted_at and clears draft_json
    slack("chat.postMessage", { ok: true, channel: ch.channelId, ts: "1.2" });
    const subRes = await sendSubmission(box, {
      id: `V_sub_${Date.now()}`,
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId, channelId: ch.channelId }),
      state: {
        values: {
          a1: { answer: { value: "final submitted answer" } },
          a2: { answer: { value: "" } },
        },
      },
    });
    expect(await json(subRes)).toEqual({ response_action: "clear" });

    const afterSubmit = await getQuoteDraft(env.DB, quoteId);
    expect(afterSubmit?.draft).toBeNull();
    expect(afterSubmit?.submittedAt).toBeTypeOf("number");
  });

  it("refuses opening or submitting a quote superseded by a newer /quote more", async () => {
    const box = await mkBox();
    const ch = await seedGooseChannel(box);
    const oldId = `q_sup_${Date.now()}`;
    await putQuote(env.DB, oldId, {
      v: 1,
      sessionId: ch.sessionId,
      passages: [{ header: "# Old", lines: ["old"], first: true }],
      total: 1,
    });
    await markQuoteSuperseded(env.DB, oldId, "q_new_child");

    // Clicking Answer on old post replies ephemerally instead of opening modal
    slack("chat.postEphemeral", { ok: true });
    const btnRes = await sendAction(box, ch.channelId, { value: `quote:${oldId}` });
    expect(btnRes.status).toBe(200);
    const eph = slackOf("chat.postEphemeral").at(-1)!;
    expect(eph.params.get("text")).toContain("continued in a newer /quote more");

    // Submitting an already-open old modal returns a modal error and queues nothing
    const subRes = await sendSubmission(box, {
      id: `V_sup_${Date.now()}`,
      callback_id: "quote_answer",
      private_metadata: JSON.stringify({ quoteId: oldId, channelId: ch.channelId }),
      state: { values: { a1: { answer: { value: "double send attempt" } } } },
    });
    const subBody = await json(subRes);
    expect(subBody.response_action).toBe("errors");
    expect(JSON.stringify(subBody.errors)).toContain("continued in a newer /quote more");
    expect(await commandsFor(box.machineId)).toEqual([]);
  });
});
