import { env, fetchMock } from "cloudflare:test";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import d1Schema from "../src/d1-schema.sql?raw";
import worker from "../src/index";
import { clearCredentialCache, sha256Hex } from "../src/credentials";
import { extractDirFromTopicName, getBySession } from "../src/topics";
import * as topicManager from "../src/topic-manager";
import { resolveTopic } from "../src/topic-manager";
import { handleTopicEnsure } from "../src/topic-ensure";
import { currentDirSuffix } from "../src/topic-rename";
import { slackChatId } from "../src/chat/slack-config";
import {
  envWith,
  fakeSlack,
  mkSlackMachine,
  resetSlackCalls,
  slack,
  slackCalls,
  slackCreate,
  stamp,
  type SlackMachine,
} from "./slack-harness";

const SHARED_KEY = "test-api-key";
const MACHINE_KEY_A = "pgk_" + "E".repeat(43);
const MACHINE_KEY_B = "pgk_" + "F".repeat(43);

let machineA: SlackMachine;
let machineB: SlackMachine;
let machineNoSlack: SlackMachine;
let CHAT_A = "";
let testEnv: Env;

async function addMachineKey(key: string, machineId: string): Promise<void> {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO machine_credentials (key_sha256, machine_id, created_at, note)
     VALUES (?, ?, ?, 'test')`,
  )
    .bind(await sha256Hex(key), machineId, Date.now())
    .run();
}

async function seedSession(sessionId: string, machineId: string, label: string = "Original Label"): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO sessions (session_id, machine_id, label, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(sessionId, machineId, label, now, now)
    .run();
}

async function callEnsure(
  body: unknown,
  init: { key?: string | null; envOverride?: Partial<Env> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const key = init.key !== undefined ? init.key : SHARED_KEY;
  if (key !== null) headers.Authorization = `Bearer ${key}`;
  const request = new Request("https://worker/topics/ensure", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return worker.fetch(request, { ...testEnv, ...(init.envOverride ?? {}) } as Env);
}

async function callRename(
  body: unknown,
  init: { key?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const key = init.key !== undefined ? init.key : SHARED_KEY;
  if (key !== null) headers.Authorization = `Bearer ${key}`;
  const request = new Request("https://worker/topics/rename", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return worker.fetch(request, testEnv);
}

beforeAll(async () => {
  for (const statement of d1Schema.split(";").map((s) => s.trim()).filter(Boolean)) {
    await env.DB.prepare(statement).run();
  }
  machineA = await mkSlackMachine({ domain: "alpha-ws" });
  machineB = await mkSlackMachine({ domain: "beta-ws" });
  machineNoSlack = await mkSlackMachine({ domain: "no-secret" });
  await addMachineKey(MACHINE_KEY_A, machineA.machineId);
  await addMachineKey(MACHINE_KEY_B, machineB.machineId);
  CHAT_A = slackChatId(machineA.ws);
  // Deliberately omit machineNoSlack from envWith so it has no Slack workspace secret.
  testEnv = envWith([machineA, machineB]);
});

beforeEach(() => {
  resetSlackCalls();
  fetchMock.activate();
  fetchMock.disableNetConnect();
  clearCredentialCache();
});

afterEach(() => {
  fetchMock.get("https://slack.com").cleanMocks();
  fetchMock.deactivate();
});

describe("extractDirFromTopicName", () => {
  it("extracts dir suffix from titled and provisional names", () => {
    expect(extractDirFromTopicName("fix auth · ~/projects/pigeon", true)).toBe("~/projects/pigeon");
    expect(extractDirFromTopicName("fix auth · ~/projects/pigeon", false)).toBe("~/projects/pigeon");
    expect(extractDirFromTopicName("~/projects/pigeon", true)).toBe("~/projects/pigeon");
    expect(extractDirFromTopicName("~/projects/pigeon", false)).toBe("");
    expect(extractDirFromTopicName("session", true)).toBe("");
    expect(extractDirFromTopicName("New session - 2026-11-02T10:00:00.000Z · ~/projects/pigeon", true)).toBe("");
    expect(extractDirFromTopicName("very long title · ~/proj…", true)).toBe("");
    expect(extractDirFromTopicName(null, true)).toBe("");
    expect(extractDirFromTopicName(undefined, true)).toBe("");
    expect(extractDirFromTopicName("", true)).toBe("");
  });
});

describe("POST /topics/ensure", () => {
  it("rejects unauthenticated requests with 401", async () => {
    expect((await callEnsure({ sessionId: "s1" }, { key: null })).status).toBe(401);
    expect((await callEnsure({ sessionId: "s1" }, { key: "bad-key" })).status).toBe(401);
  });

  it("rejects invalid JSON and non-object/array bodies with 400", async () => {
    for (const bad of ["{not-json", "null", "[]", '"hello"', "42"]) {
      const res = await callEnsure(bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid JSON" });
    }
  });

  it("validates body fields and rejects invalid types with 400", async () => {
    expect((await callEnsure({})).status).toBe(400);
    expect(await (await callEnsure({ sessionId: "" })).json()).toEqual({
      error: "sessionId must be a non-empty string",
    });
    expect(await (await callEnsure({ sessionId: 123 })).json()).toEqual({
      error: "sessionId must be a non-empty string",
    });
    expect(await (await callEnsure({ sessionId: "s1", dir: 42 })).json()).toEqual({
      error: "dir must be a string",
    });
    expect(await (await callEnsure({ sessionId: "s1", title: ["x"] })).json()).toEqual({
      error: "title must be a string",
    });
    expect(await (await callEnsure({ sessionId: "s1", provisional: "yes" })).json()).toEqual({
      error: "provisional must be a boolean",
    });
  });

  it("returns 404 unknown_session when session does not exist", async () => {
    const res = await callEnsure({ sessionId: "gse_missing_" + stamp() });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown_session" });
  });

  it("returns 403 machine_mismatch when machine credential does not own the session", async () => {
    const sessionId = `gse_xmach_${stamp()}`;
    await seedSession(sessionId, machineB.machineId);

    const res = await callEnsure({ sessionId }, { key: MACHINE_KEY_A });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "machine_mismatch" });
  });

  it("returns 409 session_bound_to_named_topic when session is bound", async () => {
    const sessionId = `gse_bound_${stamp()}`;
    await seedSession(sessionId, machineA.machineId);
    await env.DB.prepare(
      `INSERT OR REPLACE INTO named_topic_bindings (chat_id, topic_key, session_id, bound_at)
       VALUES (?, ?, ?, ?)`,
    )
      .bind(CHAT_A, `sw:${stamp()}`, sessionId, Date.now())
      .run();

    const res = await callEnsure({ sessionId });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "session_bound_to_named_topic" });
  });

  it("returns 503 no_transport when session's machine has no Slack workspace secret", async () => {
    const sessionId = `gse_notrans_${stamp()}`;
    await seedSession(sessionId, machineNoSlack.machineId);

    const res = await callEnsure({ sessionId });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "no_transport" });
  });

  it("creates Slack channel with provisional title + dir and returns 200 with url and name", async () => {
    const sessionId = `gse_happy_${stamp()}`;
    const channelId = `CHAPPY${stamp()}`.toUpperCase().slice(0, 12);
    await seedSession(sessionId, machineA.machineId);
    slackCreate(channelId, "fix-auth");

    const res = await callEnsure(
      {
        sessionId,
        dir: "/home/dev/projects/pigeon",
        title: "fix auth",
        provisional: true,
      },
      { key: MACHINE_KEY_A },
    );

    expect(res.status).toBe(200);
    const data = await res.json() as {
      ok: boolean;
      chatId: string;
      messageThreadId: number;
      url: string | null;
      name: string | null;
    };
    expect(data.ok).toBe(true);
    expect(data.chatId).toBe(CHAT_A);
    expect(typeof data.messageThreadId).toBe("number");
    expect(data.url).toBe(`https://alpha-ws.slack.com/archives/${channelId}`);
    expect(data.name).toBe("fix auth · ~/projects/pigeon");

    const topic = await getBySession(env.DB, sessionId);
    expect(topic?.name).toBe("fix auth · ~/projects/pigeon");
    expect(topic?.name_provisional).toBe(1);
    expect(topic?.message_thread_id).toBe(data.messageThreadId);
    expect(slackCalls.filter((c) => c.method === "conversations.create")).toHaveLength(1);
  });

  it("is idempotent on repeat calls and keeps name_provisional = 1", async () => {
    const sessionId = `gse_idem_${stamp()}`;
    const channelId = `CIDEM${stamp()}`.toUpperCase().slice(0, 12);
    await seedSession(sessionId, machineA.machineId);
    slackCreate(channelId, "fix-auth");

    const first = await callEnsure({
      sessionId,
      dir: "/home/dev/projects/pigeon",
      title: "fix auth",
      provisional: true,
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as Record<string, unknown>;

    const second = await callEnsure({
      sessionId,
      dir: "/home/dev/projects/pigeon",
      title: "updated snippet",
      provisional: true,
    });
    expect(second.status).toBe(200);
    const secondBody = await second.json() as Record<string, unknown>;

    expect(secondBody.messageThreadId).toBe(firstBody.messageThreadId);
    expect(secondBody.url).toBe(firstBody.url);
    expect(secondBody.name).toBe("fix auth · ~/projects/pigeon");
    expect(slackCalls.filter((c) => c.method === "conversations.create")).toHaveLength(1);
    expect(slackCalls.filter((c) => c.method === "conversations.rename")).toHaveLength(0);

    const topic = await getBySession(env.DB, sessionId);
    expect(topic?.name_provisional).toBe(1);
    expect(topic?.name).toBe("fix auth · ~/projects/pigeon");
  });

  it("upgrades provisional titled channel once on first real title even when dir is empty", async () => {
    const sessionId = `gse_upgr_${stamp()}`;
    const channelId = `CUPGR${stamp()}`.toUpperCase().slice(0, 12);
    await seedSession(sessionId, machineA.machineId);
    slackCreate(channelId, "fix-auth");

    const ensured = await callEnsure({
      sessionId,
      dir: "/home/dev/projects/pigeon",
      title: "fix auth",
      provisional: true,
    });
    const ensuredBody = await ensured.json() as { messageThreadId: number };

    // First real title with empty dir
    slack("conversations.info", { ok: true, channel: { name: "fix-auth", topic: { value: "fix auth · ~/projects/pigeon" } } });
    slack("conversations.rename", { ok: true });
    slack("conversations.setTopic", { ok: true });

    const r1 = await resolveTopic(env.DB, {
      sessionId,
      machineId: machineA.machineId,
      chatId: CHAT_A,
      dir: "",
      title: "OAuth token refresh fix",
      env: testEnv,
    });
    expect(r1).toEqual({ ok: true, messageThreadId: ensuredBody.messageThreadId });

    const afterUpgrade = await getBySession(env.DB, sessionId);
    expect(afterUpgrade?.name).toBe("OAuth token refresh fix · ~/projects/pigeon");
    expect(afterUpgrade?.name_provisional).toBe(0);
    expect(slackCalls.filter((c) => c.method === "conversations.rename")).toHaveLength(1);

    // Second real title must NOT overwrite
    const r2 = await resolveTopic(env.DB, {
      sessionId,
      machineId: machineA.machineId,
      chatId: CHAT_A,
      dir: "",
      title: "Completely different title",
      env: testEnv,
    });
    expect(r2).toEqual({ ok: true, messageThreadId: ensuredBody.messageThreadId });
    expect((await getBySession(env.DB, sessionId))?.name).toBe("OAuth token refresh fix · ~/projects/pigeon");
    expect(slackCalls.filter((c) => c.method === "conversations.rename")).toHaveLength(1);
  });

  it("leaves provisional name intact when resolveTopic receives placeholder 'New Chat'", async () => {
    const sessionId = `gse_ph_${stamp()}`;
    const channelId = `CPH${stamp()}`.toUpperCase().slice(0, 12);
    await seedSession(sessionId, machineA.machineId);
    slackCreate(channelId, "fix-auth");

    const ensured = await callEnsure({
      sessionId,
      dir: "/home/dev/projects/pigeon",
      title: "fix auth",
      provisional: true,
    });
    const ensuredBody = await ensured.json() as { messageThreadId: number };

    const r = await resolveTopic(env.DB, {
      sessionId,
      machineId: machineA.machineId,
      chatId: CHAT_A,
      dir: "",
      title: "New Chat",
      env: testEnv,
    });
    expect(r).toEqual({ ok: true, messageThreadId: ensuredBody.messageThreadId });

    const topic = await getBySession(env.DB, sessionId);
    expect(topic?.name).toBe("fix auth · ~/projects/pigeon");
    expect(topic?.name_provisional).toBe(1);
    expect(slackCalls.filter((c) => c.method === "conversations.rename")).toHaveLength(0);
  });

  it("/retitle while provisional preserves only the dir suffix, clears name_provisional, and blocks later auto-upgrade", async () => {
    const sessionId = `gse_retitle_${stamp()}`;
    const channelId = `CRET${stamp()}`.toUpperCase().slice(0, 12);
    await seedSession(sessionId, machineA.machineId);
    slackCreate(channelId, "fix-auth");

    await callEnsure({
      sessionId,
      dir: "/home/dev/projects/pigeon",
      title: "fix auth",
      provisional: true,
    });

    const before = await getBySession(env.DB, sessionId);
    expect(before).not.toBeNull();
    expect(currentDirSuffix(before!)).toBe("~/projects/pigeon");

    slack("conversations.info", { ok: true, channel: { name: "fix-auth", topic: { value: "fix auth · ~/projects/pigeon" } } });
    slack("conversations.rename", { ok: true });
    slack("conversations.setTopic", { ok: true });

    const renameRes = await callRename({ sessionId, title: "Human Title", dir: "" });
    expect(renameRes.status).toBe(200);
    expect(await renameRes.json()).toEqual({ renamed: true, name: "Human Title · ~/projects/pigeon" });

    const afterRename = await getBySession(env.DB, sessionId);
    expect(afterRename?.name).toBe("Human Title · ~/projects/pigeon");
    expect(afterRename?.name_provisional).toBe(0);

    // Subsequent real goose title must NOT overwrite human title
    await resolveTopic(env.DB, {
      sessionId,
      machineId: machineA.machineId,
      chatId: CHAT_A,
      dir: "",
      title: "Auto Goose Title",
      env: testEnv,
    });
    expect((await getBySession(env.DB, sessionId))?.name).toBe("Human Title · ~/projects/pigeon");
    expect(slackCalls.filter((c) => c.method === "conversations.rename")).toHaveLength(1);
  });

  it("returns 502 topic_unavailable and 429 rate_limited and leaves no reservation row", async () => {
    const sessionId502 = `gse_502_${stamp()}`;
    await seedSession(sessionId502, machineA.machineId);
    slack("conversations.create", { ok: false, error: "internal_error" }, 500);

    const res502 = await callEnsure({ sessionId: sessionId502, dir: "~/pigeon", title: "boom", provisional: true });
    expect(res502.status).toBe(502);
    const body502 = await res502.json() as Record<string, unknown>;
    expect(body502).toMatchObject({ ok: false, error: "topic_unavailable", reason: "create_failed", transient: true });
    expect(body502.createError).toBeDefined();
    expect(await getBySession(env.DB, sessionId502)).toBeNull();

    // Retry succeeds after 502
    slackCreate(`C502R${stamp()}`.toUpperCase().slice(0, 12), "boom");
    const retry502 = await callEnsure({ sessionId: sessionId502, dir: "~/pigeon", title: "boom", provisional: true });
    expect(retry502.status).toBe(200);

    // Slack 429 on conversations.create is intentionally mapped to 503 upstream (slack.ts TRANSIENT_429_METHODS),
    // so /topics/ensure returns 502 topic_unavailable (transient: true) and leaves no reservation row.
    const sessionIdSlack429 = `gse_slack429_${stamp()}`;
    await seedSession(sessionIdSlack429, machineA.machineId);
    slack("conversations.create", { ok: false, error: "ratelimited" }, 429, { "Retry-After": "12" });

    const resSlack429 = await callEnsure({ sessionId: sessionIdSlack429, dir: "~/pigeon", title: "rl", provisional: true });
    expect(resSlack429.status).toBe(502);
    const bodySlack429 = await resSlack429.json() as Record<string, unknown>;
    expect(bodySlack429).toMatchObject({
      ok: false,
      error: "topic_unavailable",
      reason: "create_failed",
      transient: true,
    });
    expect(bodySlack429.createError).toMatchObject({ error_code: 503, errorClass: "upstream" });
    expect(await getBySession(env.DB, sessionIdSlack429)).toBeNull();

    // Retry succeeds after Slack 429
    slackCreate(`C429R${stamp()}`.toUpperCase().slice(0, 12), "rl");
    const retrySlack429 = await callEnsure({ sessionId: sessionIdSlack429, dir: "~/pigeon", title: "rl", provisional: true });
    expect(retrySlack429.status).toBe(200);

    // If resolveTopic returns kind: "rate_limited", /topics/ensure maps it to 429 rate_limited.
    const sessionId429 = `gse_429_${stamp()}`;
    await seedSession(sessionId429, machineA.machineId);
    const spy = vi.spyOn(topicManager, "resolveTopic").mockResolvedValueOnce({
      ok: false,
      kind: "rate_limited",
      retryAfter: 12,
    });
    try {
      const res429 = await callEnsure({ sessionId: sessionId429, dir: "~/pigeon", title: "rl", provisional: true });
      expect(res429.status).toBe(429);
      expect(await res429.json()).toEqual({ ok: false, error: "rate_limited", retryAfter: 12 });
    } finally {
      spy.mockRestore();
    }
    expect(await getBySession(env.DB, sessionId429)).toBeNull();
  });

  it("handles concurrent POST /topics/ensure and resolveTopic race: creates only ONE channel and returns same messageThreadId", async () => {
    const fs = fakeSlack();
    const sessionId = `gse_race_${stamp()}`;
    await seedSession(sessionId, machineA.machineId);

    const [ensureRes, resolveRes] = await Promise.all([
      callEnsure({
        sessionId,
        dir: "/home/dev/projects/pigeon",
        title: "fix auth",
        provisional: true,
      }),
      resolveTopic(env.DB, {
        sessionId,
        machineId: machineA.machineId,
        chatId: CHAT_A,
        dir: "/home/dev/projects/pigeon",
        title: "Real Title",
        env: testEnv,
      }),
    ]);

    expect(ensureRes.status).toBe(200);
    const ensureBody = await ensureRes.json() as { ok: boolean; messageThreadId: number };
    expect(ensureBody.ok).toBe(true);
    expect(resolveRes.ok).toBe(true);
    if (resolveRes.ok && resolveRes.messageThreadId !== null) {
      expect(resolveRes.messageThreadId).toBe(ensureBody.messageThreadId);
    } else {
      throw new Error(`unexpected resolveTopic result: ${JSON.stringify(resolveRes)}`);
    }
    expect(fs.created).toHaveLength(1);
  });

  it("registers resolveTopic with ctx.waitUntil so client disconnect cannot cancel mid-create", async () => {
    fakeSlack();
    const sessionId = `gse_waituntil_${stamp()}`;
    await seedSession(sessionId, machineA.machineId);

    const waited: Array<Promise<unknown>> = [];
    const req = new Request("https://worker.test/topics/ensure", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${machineA.key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId,
        dir: "/home/dev/projects/pigeon",
        title: "waituntil check",
        provisional: true,
      }),
    });
    const res = await handleTopicEnsure(env.DB, testEnv, req, {
      waitUntil: (p) => {
        waited.push(p);
      },
    });
    expect(res.status).toBe(200);
    expect(waited).toHaveLength(1);
    await expect(waited[0]).resolves.toBeUndefined();
  });
});
