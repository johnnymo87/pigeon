/**
 * chat-transport phase 2, step 1 (bead pigeon-4ogz.1): the worker's ChatTransport seam, the
 * chat-scoped topic CAS, the shared slash-command parsers, and the optional leading <session-id>
 * on session commands. Spec: docs/plans/2026-11-20-slack-transport-design.md §1, §5.
 */
import { env, fetchMock } from "cloudflare:test";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import d1Schema from "../src/d1-schema.sql?raw";
import { fakeTransport, results } from "./slack-harness";
import { isSlackChatId, transportForChat, type ChatTransport } from "../src/chat";
import { failureDetails, isPermanentTopicFailure } from "../src/chat/failures";
import { parseChatCommand, quotePickLabel, SESSION_COMMAND_USAGE_TEXT, SESSION_REF_RE } from "../src/chat/commands";
import { resolveSessionRef } from "../src/chat/session-ref";
import { deleteBySession, finalize, getBySession, markOpen, renameProvisional, reserve } from "../src/topics";
import { resolveTopic } from "../src/topic-manager";

/** A numeric chat id of the Telegram days: no transport exists for it. */
const TG_CHAT = "8248645256";
const SLACK_CHAT = "slack:T0SEAM";
/** A second chat of the same transport: the CAS tests only need two distinct addresses. */
const OTHER_CHAT = "slack:T0OTHER";

beforeAll(async () => {
  for (const statement of d1Schema.split(";").map((s) => s.trim()).filter(Boolean)) {
    await env.DB.prepare(statement).run();
  }
});

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.deactivate();
});

let counter = 0;
const uniq = (p: string) => `${p}${Date.now().toString(36)}${(++counter).toString(36)}`;

// ─── ChatTransport routing ─────────────────────────────────────────────────

describe("transportForChat", () => {
  it("recognises slack addresses by prefix only", () => {
    expect(isSlackChatId("slack:T123")).toBe(true);
    expect(isSlackChatId("-1001234")).toBe(false);
    expect(isSlackChatId(8248645256)).toBe(false);
    expect(isSlackChatId("slackT123")).toBe(false);
  });

  it("never sends a slack address anywhere without a workspace, and reports a transient (non-4xx) failure", async () => {
    // disableNetConnect: any fetch would throw, so a resolved result proves nothing was called.
    const t = transportForChat(SLACK_CHAT);
    const res = await t.sendMessage({ chatId: SLACK_CHAT, text: "hi" });
    expect(res.ok).toBe(false);
    if (!res.ok && res.kind === "error") {
      expect(res.errorCode).toBeUndefined();
      expect(res.description).toMatch(/slack/i);
    } else {
      throw new Error(`unexpected result ${JSON.stringify(res)}`);
    }
    const created = await t.createConversation({ chatId: SLACK_CHAT, name: "x" });
    expect(created.ok).toBe(false);
  });

  it("answers every call to a numeric address with a distinct no_transport result, and calls nothing", async () => {
    // disableNetConnect again: a resolved result proves no fetch was attempted.
    const t = transportForChat(TG_CHAT);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blob = new Blob(["x"]);
    const results = await Promise.all([
      t.sendMessage({ chatId: TG_CHAT, text: "hi" }),
      t.sendRichMessage({ chatId: TG_CHAT, markdown: "hi" }),
      t.editMessage({ chatId: TG_CHAT, messageId: 1, text: "hi" }),
      t.sendPhoto({ chatId: TG_CHAT, photo: blob, filename: "a.png" }),
      t.sendDocument({ chatId: TG_CHAT, document: blob, filename: "a.txt" }),
      t.createConversation({ chatId: TG_CHAT, name: "x" }),
      t.renameConversation({ chatId: TG_CHAT, messageThreadId: 1, name: "x" }),
      t.archiveConversation({ chatId: TG_CHAT, messageThreadId: 1 }),
      t.unarchiveConversation({ chatId: TG_CHAT, messageThreadId: 1 }),
      t.deleteConversation({ chatId: TG_CHAT, messageThreadId: 1 }),
    ]);
    for (const res of results) expect(res).toEqual({ ok: false, kind: "no_transport" });
    expect(warn).toHaveBeenCalled();
    // The kind is permanent, and its details never read as a 4xx from a provider.
    expect(isPermanentTopicFailure(results[0]!)).toBe(true);
    expect(JSON.stringify(failureDetails(results[0]!))).not.toContain("error_code");
    // A numeric address with a Slack context is still no transport: the context is for slack: only.
    const ctx = { env: env as unknown as Env, db: env.DB };
    expect(await transportForChat(TG_CHAT, ctx).sendMessage({ chatId: TG_CHAT, text: "hi" })).toEqual({
      ok: false,
      kind: "no_transport",
    });
  });

  it("uses an injected transport for any address, a Slack one included", async () => {
    const calls: string[] = [];
    const { client } = fakeTransport({
      sendMessage: (o) => {
        calls.push(String(o.chatId));
        return { ok: true, result: { message_id: 1 } };
      },
    });
    await transportForChat(TG_CHAT, undefined, client).sendMessage({ chatId: TG_CHAT, text: "a" });
    const slackRes = await transportForChat(SLACK_CHAT, undefined, client).sendMessage({ chatId: SLACK_CHAT, text: "b" });
    expect(calls).toEqual([TG_CHAT, SLACK_CHAT]);
    expect(slackRes.ok).toBe(true);
  });
});

// ─── Chat-scoped topic CAS ─────────────────────────────────────────────────

/** What happens to the row while a create is in flight: it moves to another chat. */
async function supersede(sessionId: string, toChat: string): Promise<void> {
  await env.DB.prepare("DELETE FROM topics WHERE session_id = ?").bind(sessionId).run();
  await reserve(env.DB, { sessionId, machineId: "devbox", chatId: toChat, name: "slack row" });
}

describe("topic CAS scoped to chat_id", () => {
  it("finalize with a chatId does not write into a row in another chat", async () => {
    const sessionId = uniq("ses_cas_fin_");
    await reserve(env.DB, { sessionId, machineId: "devbox", chatId: SLACK_CHAT, name: "s" });
    expect(await finalize(env.DB, { sessionId, chatId: OTHER_CHAT, messageThreadId: 41, name: "tg" })).toBe(false);
    const row = await getBySession(env.DB, sessionId);
    expect(row?.message_thread_id).toBeNull();
    expect(row?.name).toBe("s");
    expect(await finalize(env.DB, { sessionId, chatId: SLACK_CHAT, messageThreadId: 42 })).toBe(true);
  });

  it("deleteBySession with a chatId does not delete a reservation in another chat", async () => {
    const sessionId = uniq("ses_cas_del_");
    await reserve(env.DB, { sessionId, machineId: "devbox", chatId: SLACK_CHAT, name: "s" });
    expect(await deleteBySession(env.DB, sessionId, OTHER_CHAT)).toBe(false);
    expect(await getBySession(env.DB, sessionId)).not.toBeNull();
    expect(await deleteBySession(env.DB, sessionId, SLACK_CHAT)).toBe(true);
  });

  it("markOpen and renameProvisional with a chatId leave another chat's row alone", async () => {
    const sessionId = uniq("ses_cas_open_");
    await reserve(env.DB, { sessionId, machineId: "devbox", chatId: SLACK_CHAT, name: "s" });
    await finalize(env.DB, { sessionId, chatId: SLACK_CHAT, messageThreadId: 43, name: "s", provisional: true });
    await env.DB.prepare("UPDATE topics SET state = 'closed', closed_at = 1 WHERE session_id = ?").bind(sessionId).run();
    await markOpen(env.DB, { sessionId, chatId: OTHER_CHAT });
    expect(await renameProvisional(env.DB, { sessionId, chatId: OTHER_CHAT, name: "other" })).toBe(false);
    const row = await getBySession(env.DB, sessionId);
    expect(row?.state).toBe("closed");
    expect(row?.name_provisional).toBe(1);
  });

  it("a create that finishes after the row moved to another chat does not touch the new row (late finalize)", async () => {
    const sessionId = uniq("ses_cas_late_");
    const deleted: number[] = [];
    const { client: tg } = fakeTransport({
      createConversation: async (o) => {
        // The 57 s create (pigeon-iqpd): while it is in flight the row moves to another chat.
        await supersede(sessionId, SLACK_CHAT);
        return { ok: true, result: { messageThreadId: 9001, name: o.name } };
      },
      deleteConversation: async (o) => {
        deleted.push(o.messageThreadId);
        return { ok: true, result: true };
      },
    });
    const res = await resolveTopic(env.DB, {
      sessionId,
      machineId: "devbox",
      chatId: OTHER_CHAT,
      dir: "~/p",
      title: "T",
      transport: tg,
    });
    const row = await getBySession(env.DB, sessionId);
    expect(row?.chat_id).toBe(SLACK_CHAT);
    expect(row?.message_thread_id).toBeNull();
    expect(row?.name).toBe("slack row");
    // The orphan topic is cleaned up, and this notification does not use the Slack row.
    expect(deleted).toEqual([9001]);
    expect(res).toMatchObject({ ok: true, messageThreadId: null, reason: "topic_in_other_chat" });
  });

  it("a failed create does not delete a reservation that moved to another chat (loser cleanup)", async () => {
    const sessionId = uniq("ses_cas_fail_");
    const { client: tg } = fakeTransport({
      createConversation: async () => {
        await supersede(sessionId, SLACK_CHAT);
        return results.error(500, "boom");
      },
    });
    await resolveTopic(env.DB, {
      sessionId,
      machineId: "devbox",
      chatId: OTHER_CHAT,
      dir: "~/p",
      title: "T",
      transport: tg,
    });
    const row = await getBySession(env.DB, sessionId);
    expect(row?.chat_id).toBe(SLACK_CHAT);
  });
});

// ─── Shared command parser ─────────────────────────────────────────────────

describe("parseChatCommand", () => {
  it("returns null for plain text and unknown commands", () => {
    expect(parseChatCommand("fix the test")).toBeNull();
    expect(parseChatCommand("/opencode-serve@4098 is stuck")).toBeNull();
    expect(parseChatCommand("/killall")).toBeNull();
  });

  it("parses bare session commands as before", () => {
    expect(parseChatCommand("/kill")).toEqual({ kind: "session", type: "kill", arg: "" });
    expect(parseChatCommand("/interrupt")).toEqual({ kind: "session", type: "interrupt", arg: "" });
    expect(parseChatCommand("/compact")).toEqual({ kind: "session", type: "compact", arg: "" });
    expect(parseChatCommand("/mcp list")).toEqual({ kind: "session", type: "mcp_list", arg: "" });
    expect(parseChatCommand("/mcp enable slack")).toEqual({ kind: "session", type: "mcp_enable", arg: "slack" });
    expect(parseChatCommand("/mcp disable slack")).toEqual({ kind: "session", type: "mcp_disable", arg: "slack" });
    expect(parseChatCommand("/model")).toEqual({ kind: "session", type: "model_list", arg: "" });
    expect(parseChatCommand("/model anthropic/opus")).toEqual({ kind: "session", type: "model_set", arg: "anthropic/opus" });
    expect(parseChatCommand("/model opus")).toEqual({ kind: "session", type: "model_set", arg: "opus" });
    expect(parseChatCommand("/model claude-opus-5-6")).toEqual({ kind: "session", type: "model_set", arg: "claude-opus-5-6" });
  });

  it("accepts an optional leading session id on session commands", () => {
    const id = "ses_e71285de";
    expect(parseChatCommand(`/kill ${id}`)).toEqual({ kind: "session", type: "kill", arg: "", target: id });
    expect(parseChatCommand(`/interrupt ${id}`)).toMatchObject({ type: "interrupt", target: id });
    expect(parseChatCommand(`/compact ${id}`)).toMatchObject({ type: "compact", target: id });
    expect(parseChatCommand(`/mcp ${id} list`)).toEqual({ kind: "session", type: "mcp_list", arg: "", target: id });
    expect(parseChatCommand(`/mcp ${id} enable slack`)).toEqual({ kind: "session", type: "mcp_enable", arg: "slack", target: id });
    expect(parseChatCommand(`/model ${id}`)).toEqual({ kind: "session", type: "model_list", arg: "", target: id });
    expect(parseChatCommand(`/model ${id} a/b`)).toEqual({ kind: "session", type: "model_set", arg: "a/b", target: id });
    const goose = "gse_72976d25-5e64-539f-8cba-433dcaa3aa4b";
    expect(parseChatCommand(`/kill ${goose}`)).toMatchObject({ type: "kill", target: goose });
    expect(parseChatCommand(`/model ${goose}`)).toEqual({ kind: "session", type: "model_list", arg: "", target: goose });
    expect(parseChatCommand(`/model ${goose} gemini-4-neon`)).toEqual({ kind: "session", type: "model_set", arg: "gemini-4-neon", target: goose });
  });

  it("answers a session command with unparseable arguments with usage, never as a prompt", () => {
    expect(parseChatCommand("/kill ses_abc")).toEqual({ kind: "usage", command: "kill" });
    expect(parseChatCommand("/kill now")).toEqual({ kind: "usage", command: "kill" });
    expect(parseChatCommand("/kill ses_e71285de extra")).toEqual({ kind: "usage", command: "kill" });
    expect(parseChatCommand("/interrupt Ses_e71285de")).toEqual({ kind: "usage", command: "interrupt" });
    expect(parseChatCommand("/compact please")).toEqual({ kind: "usage", command: "compact" });
    expect(parseChatCommand("/mcp")).toEqual({ kind: "usage", command: "mcp" });
    expect(parseChatCommand("/mcp ses_e71285de")).toEqual({ kind: "usage", command: "mcp" });
    expect(parseChatCommand("/model ses_abc")).toEqual({ kind: "usage", command: "model" });
    expect(parseChatCommand("/model gse_123")).toEqual({ kind: "usage", command: "model" });
    expect(parseChatCommand("/model a b")).toEqual({ kind: "usage", command: "model" });
    expect(parseChatCommand("/model ses_e71285de a b")).toEqual({ kind: "usage", command: "model" });
    expect(parseChatCommand("/killall")).toBeNull();
    expect(parseChatCommand("/mcpx list")).toBeNull();
    expect(parseChatCommand("/modelx")).toBeNull();
  });

  it("parses /rename, /tag and /launch", () => {
    expect(parseChatCommand("/rename")).toEqual({ kind: "rename", title: undefined });
    expect(parseChatCommand("/rename  New title ")).toEqual({ kind: "rename", title: "New title" });
    expect(parseChatCommand("/tag")).toMatchObject({ kind: "tag", args: { kind: "top" } });
    expect(parseChatCommand("/tag list")).toMatchObject({ kind: "tag", args: { kind: "list" } });
    expect(parseChatCommand("/launch devbox pigeon hi")).toMatchObject({
      kind: "launch",
      launch: { kind: "launch", machineId: "devbox", prompt: "hi" },
    });
  });

  it("parses valid /quote forms", () => {
    expect(parseChatCommand("/quote")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
    });
    expect(parseChatCommand("/quote 5")).toEqual({
      kind: "quote",
      pick: { kind: "last", n: 5 },
      full: false,
    });
    expect(parseChatCommand("/quote prev")).toEqual({
      kind: "quote",
      pick: { kind: "prev" },
      full: false,
    });
    expect(parseChatCommand("/quote full")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: true,
    });
    expect(parseChatCommand("/quote full 5")).toEqual({
      kind: "quote",
      pick: { kind: "last", n: 5 },
      full: true,
    });
    expect(parseChatCommand("/quote all prev")).toEqual({
      kind: "quote",
      pick: { kind: "prev" },
      full: true,
    });
    const id = "ses_xxxxxxxx";
    expect(parseChatCommand(`/quote ${id} 3`)).toEqual({
      kind: "quote",
      pick: { kind: "last", n: 3 },
      full: false,
      target: id,
    });
    expect(parseChatCommand(`/quote ${id}`)).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      target: id,
    });
    expect(parseChatCommand(`/quote ${id} full`)).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: true,
      target: id,
    });
    expect(parseChatCommand(`/quote ${id} all 10`)).toEqual({
      kind: "quote",
      pick: { kind: "last", n: 10 },
      full: true,
      target: id,
    });
    expect(parseChatCommand("/quote 1000")).toEqual({
      kind: "quote",
      pick: { kind: "last", n: 1000 },
      full: false,
    });
  });

  it("parses /quote with notes (inline, multi-line, -- and em-dash)", () => {
    expect(parseChatCommand("/quote approve PR 264, hold off on deploy")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "approve PR 264, hold off on deploy",
    });
    expect(parseChatCommand("/quote 3 approve PR 264")).toEqual({
      kind: "quote",
      pick: { kind: "last", n: 3 },
      full: false,
      notes: "approve PR 264",
    });
    expect(parseChatCommand("/quote prev yes on migration")).toEqual({
      kind: "quote",
      pick: { kind: "prev" },
      full: false,
      notes: "yes on migration",
    });
    expect(parseChatCommand("/quote\n- note 1\n- note 2")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "- note 1\n- note 2",
    });
    expect(parseChatCommand("/quote 3\n- note 1\n- note 2")).toEqual({
      kind: "quote",
      pick: { kind: "last", n: 3 },
      full: false,
      notes: "- note 1\n- note 2",
    });
    expect(parseChatCommand("/quote -- 264 looks good")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "264 looks good",
    });
    expect(parseChatCommand("/quote \u2014 264 looks good")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "264 looks good",
    });
    expect(parseChatCommand("/quote 3 -- 264 looks good")).toEqual({
      kind: "quote",
      pick: { kind: "last", n: 3 },
      full: false,
      notes: "264 looks good",
    });
    // Guard prose starting with "all" or "full" from being misparsed as full: true
    expect(parseChatCommand("/quote all good, ship it")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "all good, ship it",
    });
    expect(parseChatCommand("/quote full steam ahead")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "full steam ahead",
    });
    expect(parseChatCommand("/quote full\nmy notes")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: true,
      notes: "my notes",
    });
    expect(parseChatCommand("/quote full -- my notes")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: true,
      notes: "my notes",
    });
    expect(parseChatCommand("/quote full 3 my notes")).toEqual({
      kind: "quote",
      pick: { kind: "last", n: 3 },
      full: true,
      notes: "my notes",
    });
    const id = "gse_12345678";
    expect(parseChatCommand(`/quote ${id} approve PR 264`)).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      target: id,
      notes: "approve PR 264",
    });
    expect(parseChatCommand("/quote 2026 release notes")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "2026 release notes",
    });
  });

  it("answers malformed /quote with usage", () => {
    expect(parseChatCommand("/quote 0")).toEqual({ kind: "usage", command: "quote" });
    expect(parseChatCommand("/quote -1")).toEqual({ kind: "usage", command: "quote" });
    expect(parseChatCommand("/quote 1001")).toEqual({ kind: "usage", command: "quote" });
    expect(parseChatCommand("/quote ses_abc")).toEqual({ kind: "usage", command: "quote" });
    expect(parseChatCommand("/quote ses_e7128 approve")).toEqual({ kind: "usage", command: "quote" });
    expect(parseChatCommand("/quote full 0")).toEqual({ kind: "usage", command: "quote" });
    expect(parseChatCommand("/quote --")).toEqual({ kind: "usage", command: "quote" });
    expect(parseChatCommand("/quote more --")).toEqual({ kind: "usage", command: "quote" });
    expect(parseChatCommand("/quotex")).toBeNull();
    expect(SESSION_COMMAND_USAGE_TEXT).toContain("/model [<session-id>] [<model-id>]");
    expect(SESSION_COMMAND_USAGE_TEXT).toContain("/quote [<session-id>] [N|prev|more|since <time>|full] [<notes>]");
  });

  it("parses /quote since <time> forms, labels, escapes, and notes", () => {
    expect(parseChatCommand("/quote since 00:07")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: false,
    });
    expect(parseChatCommand("/quote since 7:05")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "07:05" },
      full: false,
    });
    expect(parseChatCommand("/quote since 12-27 00:07")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "12-27 00:07" },
      full: false,
    });
    expect(parseChatCommand("/quote since 1-5 7:05")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "01-05 07:05" },
      full: false,
    });
    expect(parseChatCommand("/quote full since 00:07")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: true,
    });
    expect(parseChatCommand("/quote all since 12-27 00:07")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "12-27 00:07" },
      full: true,
    });
    expect(parseChatCommand("/quote since 00:07 full")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: true,
    });
    expect(parseChatCommand("/quote since 12-27 00:07 all")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "12-27 00:07" },
      full: true,
    });
    expect(parseChatCommand("/quote since 00:07 full of bugs")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: false,
      notes: "full of bugs",
    });
    expect(parseChatCommand("/quote since 00:07 full\ncheck logs")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: true,
      notes: "check logs",
    });
    expect(parseChatCommand("/quote since 00:07 full -- check logs")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: true,
      notes: "check logs",
    });
    expect(parseChatCommand("/quote gse_12345678 since 00:07")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: false,
      target: "gse_12345678",
    });
    expect(parseChatCommand("/quote gse_12345678 full since 12-27 00:07 -- ship it")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "12-27 00:07" },
      full: true,
      target: "gse_12345678",
      notes: "ship it",
    });
    expect(parseChatCommand("/quote since 00:07 check logs")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: false,
      notes: "check logs",
    });
    expect(parseChatCommand("/quote since 12-27 00:07\n- note 1\n- note 2")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "12-27 00:07" },
      full: false,
      notes: "- note 1\n- note 2",
    });
    expect(parseChatCommand("/quote -- since 00:07")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "since 00:07",
    });
    expect(parseChatCommand("/quote \u2014 since 00:07")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "since 00:07",
    });
    expect(parseChatCommand("/quote since 00:07 -- notes")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: false,
      notes: "notes",
    });
    expect(parseChatCommand("/quote since 00:07 \u2014 notes")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: false,
      notes: "notes",
    });
    expect(quotePickLabel({ kind: "time", from: "00:07" }, false)).toBe("since 00:07");
    expect(quotePickLabel({ kind: "time", from: "12-27 00:07" }, true)).toBe("since 12-27 00:07 (full)");
  });

  it("treats prose starting with 'since' as notes", () => {
    expect(parseChatCommand("/quote since we talked")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "since we talked",
    });
    expect(parseChatCommand("/quote since yesterday")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "since yesterday",
    });
    expect(parseChatCommand("/quote since 3 tests failed")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "since 3 tests failed",
    });
    expect(parseChatCommand("/quote since 1-2 hours ago")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "since 1-2 hours ago",
    });
    expect(parseChatCommand("/quote full since we talked")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "full since we talked",
    });
    expect(parseChatCommand("/quote since auth.ts:88 changed the tests fail")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "since auth.ts:88 changed the tests fail",
    });
    expect(parseChatCommand("/quote since http://localhost:4731 died check logs")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "since http://localhost:4731 died check logs",
    });
    expect(parseChatCommand("/quote since #123 broke CI")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "since #123 broke CI",
    });
  });

  it("handles header copy-paste (# MM-DD HH:MM), trailing punctuation, and capitalized Since", () => {
    expect(parseChatCommand("/quote since # 12-27 00:07")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "12-27 00:07" },
      full: false,
    });
    expect(parseChatCommand("/quote since #12-27 00:07 check foo")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "12-27 00:07" },
      full: false,
      notes: "check foo",
    });
    expect(parseChatCommand("/quote since 00:07, check foo")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: false,
      notes: "check foo",
    });
    expect(parseChatCommand("/quote since 00:07: ship it")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: false,
      notes: "ship it",
    });
    expect(parseChatCommand("/quote since 12-27, 00:07")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "12-27 00:07" },
      full: false,
    });
    expect(parseChatCommand("/quote Since 00:07")).toEqual({
      kind: "quote",
      pick: { kind: "time", from: "00:07" },
      full: false,
    });
  });

  it("returns usage error for mistyped /quote since times", () => {
    const cases: Array<[string, string]> = [
      ["/quote since", 'Expected a time after "since"'],
      ["/quote since   ", 'Expected a time after "since"'],
      ["/quote since\nnotes", 'Expected a time after "since"'],
      ["/quote since 25:99", 'Invalid time "25:99"'],
      ["/quote since 24:00", 'Invalid time "24:00"'],
      ["/quote since 12:60", 'Invalid time "12:60"'],
      ["/quote since 9:5", 'Invalid time "9:5"'],
      ["/quote since 00:07:30", 'Invalid time "00:07:30"'],
      ["/quote since 12:00pm", 'Invalid time "12:00pm"'],
      ["/quote since 2026-12-27T00:07", 'Invalid time "2026-12-27T00:07"'],
      ["/quote since :07", 'Invalid time ":07"'],
      ["/quote since 12:", 'Invalid time "12:"'],
      ["/quote since 13-40 00:07", 'Invalid date/time "13-40 00:07"'],
      ["/quote since 12-27", 'Invalid time "12-27" — date needs a time'],
      ["/quote since 12-27\n00:07", 'Invalid time "12-27" — date needs a time'],
      ["/quote since 12-27 check logs", 'Invalid time "12-27" — date needs a time'],
      ["/quote since 12-27 25:99", 'Invalid time "12-27 25:99"'],
      ["/quote since 12-27 7am", 'Invalid time "12-27 7am"'],
      ["/quote since 2026-12-27 00:07", 'Invalid time "2026-12-27"'],
      ["/quote since 12/27 00:07", 'Invalid time "12/27"'],
      ["/quote since 7am", 'Invalid time "7am"'],
      ["/quote since 7 am", 'Invalid time "7 am"'],
      ["/quote full since 25:99", 'Invalid time "25:99"'],
    ];
    for (const [input, expected] of cases) {
      const res = parseChatCommand(input);
      expect(res, input).toMatchObject({ kind: "usage", command: "quote" });
      expect((res as { kind: "usage"; message?: string }).message, input).toContain(expected);
    }
    expect(parseChatCommand("/quote since 00:07 --")).toEqual({ kind: "usage", command: "quote" });
    expect(parseChatCommand("/quote since 00:07 full --")).toEqual({ kind: "usage", command: "quote" });
  });

  it("parses /quote more variants with optional full, target, and notes", () => {
    expect(parseChatCommand("/quote more")).toEqual({
      kind: "quote",
      pick: { kind: "more" },
      full: false,
    });
    expect(parseChatCommand("/quote more full")).toEqual({
      kind: "quote",
      pick: { kind: "more" },
      full: true,
    });
    expect(parseChatCommand("/quote full more")).toEqual({
      kind: "quote",
      pick: { kind: "more" },
      full: true,
    });
    expect(parseChatCommand("/quote more all")).toEqual({
      kind: "quote",
      pick: { kind: "more" },
      full: true,
    });
    expect(parseChatCommand("/quote more -- ask Sam\nfix tests")).toEqual({
      kind: "quote",
      pick: { kind: "more" },
      full: false,
      notes: "ask Sam\nfix tests",
    });
    expect(parseChatCommand("/quote more\nask Sam\nfix tests")).toEqual({
      kind: "quote",
      pick: { kind: "more" },
      full: false,
      notes: "ask Sam\nfix tests",
    });
    expect(parseChatCommand("/quote more all the things")).toEqual({
      kind: "quote",
      pick: { kind: "more" },
      full: false,
      notes: "all the things",
    });
    expect(parseChatCommand("/quote more full -- check logs")).toEqual({
      kind: "quote",
      pick: { kind: "more" },
      full: true,
      notes: "check logs",
    });
    expect(parseChatCommand("/quote gse_12345678 more -- ship it")).toEqual({
      kind: "quote",
      pick: { kind: "more" },
      full: false,
      target: "gse_12345678",
      notes: "ship it",
    });
    expect(parseChatCommand("/quote -- more")).toEqual({
      kind: "quote",
      pick: { kind: "since" },
      full: false,
      notes: "more",
    });
  });

  it("SESSION_REF_RE matches full ids and >=8-char prefixes only", () => {
    expect(SESSION_REF_RE.test("ses_e71285de")).toBe(true);
    expect(SESSION_REF_RE.test("ses_e7128")).toBe(false);
    expect(SESSION_REF_RE.test("--dir")).toBe(false);
  });
});

// ─── Session reference resolution ──────────────────────────────────────────

async function seedSession(sessionId: string, machineId: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO sessions (session_id, machine_id, label, created_at, updated_at) VALUES (?, ?, 'lbl', ?, ?)`,
  ).bind(sessionId, machineId, now, now).run();
}

describe("resolveSessionRef", () => {
  it("resolves an exact id, then a unique prefix", async () => {
    const base = uniq("ses_ref");
    await seedSession(`${base}aaaa1`, "devbox");
    await seedSession(`${base}bbbb1`, "devbox");
    expect(await resolveSessionRef(env.DB, `${base}aaaa1`)).toMatchObject({ kind: "found", sessionId: `${base}aaaa1` });
    expect(await resolveSessionRef(env.DB, `${base}bb`)).toMatchObject({ kind: "found", sessionId: `${base}bbbb1`, machineId: "devbox" });
  });

  it("prefers the exact id even when it is also a prefix of another", async () => {
    const id = uniq("ses_refx");
    await seedSession(id, "devbox");
    await seedSession(`${id}longer`, "devbox");
    expect(await resolveSessionRef(env.DB, id)).toMatchObject({ kind: "found", sessionId: id });
  });

  it("refuses an ambiguous prefix with the candidates", async () => {
    const base = uniq("ses_amb");
    await seedSession(`${base}1`, "devbox");
    await seedSession(`${base}2`, "cloudbox");
    const res = await resolveSessionRef(env.DB, base);
    expect(res.kind).toBe("ambiguous");
    if (res.kind === "ambiguous") {
      expect(res.candidates.map((c) => c.sessionId).sort()).toEqual([`${base}1`, `${base}2`]);
    }
  });

  it("treats _ literally, not as a LIKE wildcard", async () => {
    const base = uniq("ses_lit");
    await seedSession(`${base}Xtail`, "devbox");
    // `_` as a wildcard would match the X.
    expect((await resolveSessionRef(env.DB, `${base}_tail`)).kind).toBe("none");
  });

  it("reports none for an unknown id", async () => {
    expect((await resolveSessionRef(env.DB, "ses_doesnotexist0000")).kind).toBe("none");
  });
});

describe("post-provider-call topic writes are chat-scoped too", () => {
  it("markClosed and rename with a chatId leave another chat's row alone", async () => {
    const { markClosed, rename } = await import("../src/topics");
    const sessionId = uniq("ses_cas_close_");
    await reserve(env.DB, { sessionId, machineId: "devbox", chatId: SLACK_CHAT, name: "s" });
    await finalize(env.DB, { sessionId, chatId: SLACK_CHAT, messageThreadId: 44, name: "s", provisional: true });
    await markClosed(env.DB, { sessionId, chatId: TG_CHAT });
    await rename(env.DB, { sessionId, chatId: TG_CHAT, name: "renamed" });
    const row = await getBySession(env.DB, sessionId);
    expect(row?.state).toBe("open");
    expect(row?.name).toBe("s");
    await markClosed(env.DB, { sessionId, chatId: SLACK_CHAT });
    expect((await getBySession(env.DB, sessionId))?.state).toBe("closed");
  });
});
