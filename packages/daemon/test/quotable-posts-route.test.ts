import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { createAlertNotifier } from "../src/alert-notifier";
import { openStorageDb, type StorageDb } from "../src/storage/database";
import { ChatSendError, type StopNotifier } from "../src/notification-service";

describe("Quotable posts: POST /alert + GET /goose/sessions/:sessionId/posts", () => {
  let storage: StorageDb;
  let sendPlainAlert: ReturnType<typeof vi.fn>;
  let resolveNamedTopic: ReturnType<typeof vi.fn>;
  let now: number;

  function registerBoundSession(
    sessionId: string,
    backendSessionId: string,
    topicKey: string,
  ): void {
    storage.sessions.upsert(
      {
        sessionId,
        backendKind: "goose-acp",
        backendSessionId,
        backendEndpoint: "http://127.0.0.1:4280",
        notify: true,
        state: "active",
      },
      now,
    );
    storage.sessions.setBoundTopicKey(sessionId, topicKey, now);
  }

  function makeApp(opts: { authToken?: string } = {}) {
    const notifier: StopNotifier = { sendPlainAlert };
    return createApp(storage, {
      nowFn: () => now,
      notifier,
      resolveNamedTopic,
      ...(opts.authToken ? { authToken: opts.authToken } : {}),
    });
  }

  beforeEach(() => {
    storage = openStorageDb(":memory:");
    now = 1_798_656_780_000;
    sendPlainAlert = vi.fn().mockResolvedValue(undefined);
    resolveNamedTopic = vi.fn().mockResolvedValue({
      messageThreadId: 42,
      chatId: "slack:T123",
    });
  });

  afterEach(() => {
    storage.db.close();
  });

  describe("recording on POST /alert", () => {
    it("records a quotable post when delivered to a bound topic", async () => {
      registerBoundSession("gse_coord_1", "20261230_1", "stallwatch:alpha");
      const app = makeApp();

      const res = await app(
        new Request("http://localhost/alert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Weekly status for alpha",
            severity: "info",
            topic: { key: "stallwatch:alpha", name: "📋 alpha" },
            strict_topic: true,
            quotable: true,
          }),
        }),
      );

      expect(res.status).toBe(204);
      const posts = storage.quotablePosts.listForSession("20261230_1");
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({
        text: "Weekly status for alpha",
        created_at: now,
      });
      expect(posts[0]!.id).toMatch(/^post_[0-9a-f-]{36}$/);
    });

    it("does NOT record when quotable is omitted, null, or false", async () => {
      registerBoundSession("gse_coord_1", "20261230_1", "stallwatch:alpha");
      const app = makeApp();

      for (const extra of [{}, { quotable: null }, { quotable: false }]) {
        const res = await app(
          new Request("http://localhost/alert", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              text: "Automatic notice",
              topic: { key: "stallwatch:alpha", name: "📋 alpha" },
              strict_topic: true,
              ...extra,
            }),
          }),
        );
        expect(res.status).toBe(204);
      }

      expect(storage.quotablePosts.listForSession("20261230_1")).toEqual([]);
    });

    it("rejects non-boolean quotable with 400 and does not send", async () => {
      registerBoundSession("gse_coord_1", "20261230_1", "stallwatch:alpha");
      const app = makeApp();

      const res = await app(
        new Request("http://localhost/alert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Bad flag",
            topic: { key: "stallwatch:alpha", name: "📋 alpha" },
            quotable: "yes",
          }),
        }),
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_quotable" });
      expect(sendPlainAlert).not.toHaveBeenCalled();
    });

    it("does NOT record when topic has no bound session", async () => {
      const app = makeApp();
      const res = await app(
        new Request("http://localhost/alert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Unbound topic post",
            topic: { key: "stallwatch:orphan", name: "📋 orphan" },
            strict_topic: true,
            quotable: true,
          }),
        }),
      );

      expect(res.status).toBe(204);
      const count = storage.db
        .prepare("SELECT COUNT(*) AS n FROM quotable_posts")
        .get() as { n: number };
      expect(count.n).toBe(0);
    });

    it("does NOT record when delivery fails (502)", async () => {
      registerBoundSession("gse_coord_1", "20261230_1", "stallwatch:alpha");
      sendPlainAlert.mockRejectedValueOnce(new Error("slack 500"));
      const app = makeApp();

      const res = await app(
        new Request("http://localhost/alert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Failed post",
            topic: { key: "stallwatch:alpha", name: "📋 alpha" },
            strict_topic: true,
            quotable: true,
          }),
        }),
      );

      expect(res.status).toBe(502);
      expect(storage.quotablePosts.listForSession("20261230_1")).toEqual([]);
    });

    it("does NOT record when non-strict alert falls back to #alerts", async () => {
      registerBoundSession("gse_coord_1", "20261230_1", "stallwatch:alpha");
      sendPlainAlert
        .mockRejectedValueOnce(
          new ChatSendError(400, "rejected", "bad format", "rejected_format"),
        )
        .mockResolvedValueOnce(undefined);
      const app = makeApp();

      const res = await app(
        new Request("http://localhost/alert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Fell back to alerts",
            topic: { key: "stallwatch:alpha", name: "📋 alpha" },
            quotable: true,
          }),
        }),
      );

      expect(res.status).toBe(204);
      expect(sendPlainAlert).toHaveBeenCalledTimes(2);
      expect(storage.quotablePosts.listForSession("20261230_1")).toEqual([]);
    });

    it("does NOT record when AlertNotifier falls back to direct #alerts webhook on worker failure", async () => {
      registerBoundSession("gse_coord_1", "20261230_1", "stallwatch:alpha");
      const directSend = vi.fn().mockResolvedValue(undefined);
      const alertNotifier = createAlertNotifier({
        worker: {
          sendMessage: vi.fn().mockResolvedValue({
            kind: "worker_failed",
            key: "http_502",
            cause: "worker_http",
            reason: "HTTP 502",
          }),
        },
        direct: { sendPlainAlert: directSend },
        nowFn: () => now,
      });
      const app = createApp(storage, {
        nowFn: () => now,
        notifier: alertNotifier,
        resolveNamedTopic,
      });

      const res = await app(
        new Request("http://localhost/alert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Worker failed, went direct",
            topic: { key: "stallwatch:alpha", name: "📋 alpha" },
            strict_topic: true,
            quotable: true,
          }),
        }),
      );

      expect(res.status).toBe(204);
      expect(directSend).toHaveBeenCalledTimes(1);
      expect(storage.quotablePosts.listForSession("20261230_1")).toEqual([]);
    });

    it("records when conversation_gone recreates the topic and succeeds", async () => {
      registerBoundSession("gse_coord_1", "20261230_1", "stallwatch:alpha");
      sendPlainAlert
        .mockRejectedValueOnce(
          new ChatSendError(400, "gone", "channel_not_found", "conversation_gone"),
        )
        .mockResolvedValueOnce(undefined);
      resolveNamedTopic
        .mockResolvedValueOnce({ messageThreadId: 42, chatId: "slack:T123" })
        .mockResolvedValueOnce({ messageThreadId: 43, chatId: "slack:T123" });
      const app = makeApp();

      const res = await app(
        new Request("http://localhost/alert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Recreated topic post",
            topic: { key: "stallwatch:alpha", name: "📋 alpha" },
            strict_topic: true,
            quotable: true,
          }),
        }),
      );

      expect(res.status).toBe(204);
      expect(storage.quotablePosts.listForSession("20261230_1")).toHaveLength(1);
    });

    it("still returns 204 if recording into SQLite throws (best-effort)", async () => {
      registerBoundSession("gse_coord_1", "20261230_1", "stallwatch:alpha");
      vi.spyOn(storage.quotablePosts, "record").mockImplementationOnce(() => {
        throw new Error("disk full");
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const app = makeApp();

      const res = await app(
        new Request("http://localhost/alert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Delivered despite DB error",
            topic: { key: "stallwatch:alpha", name: "📋 alpha" },
            strict_topic: true,
            quotable: true,
          }),
        }),
      );

      expect(res.status).toBe(204);
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });

  describe("GET /goose/sessions/:sessionId/posts", () => {
    it("enforces Bearer auth when authToken is configured", async () => {
      const app = makeApp({ authToken: "secret-tok" });

      const unauth = await app(
        new Request("http://localhost/goose/sessions/20261230_1/posts"),
      );
      expect(unauth.status).toBe(401);

      const wrong = await app(
        new Request("http://localhost/goose/sessions/20261230_1/posts", {
          headers: { Authorization: "Bearer wrong" },
        }),
      );
      expect(wrong.status).toBe(401);

      const ok = await app(
        new Request("http://localhost/goose/sessions/20261230_1/posts", {
          headers: { Authorization: "Bearer secret-tok" },
        }),
      );
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ posts: [] });
    });

    it("returns posts by native backend_session_id or pigeon session_id, and 200 [] for unknown", async () => {
      registerBoundSession("gse_coord_1", "20261230_1", "stallwatch:alpha");
      storage.quotablePosts.record({
        id: "post_1",
        topicKey: "stallwatch:alpha",
        sessionId: "gse_coord_1",
        backendSessionId: "20261230_1",
        text: "First update",
        createdAt: 1000,
      });
      const app = makeApp();

      const byNative = await app(
        new Request("http://localhost/goose/sessions/20261230_1/posts"),
      );
      expect(byNative.status).toBe(200);
      expect(await byNative.json()).toEqual({
        posts: [{ id: "post_1", text: "First update", created_at: 1000 }],
      });

      const byPigeon = await app(
        new Request("http://localhost/goose/sessions/gse_coord_1/posts"),
      );
      expect(byPigeon.status).toBe(200);
      expect(await byPigeon.json()).toEqual({
        posts: [{ id: "post_1", text: "First update", created_at: 1000 }],
      });

      const unknown = await app(
        new Request("http://localhost/goose/sessions/nonexistent/posts"),
      );
      expect(unknown.status).toBe(200);
      expect(await unknown.json()).toEqual({ posts: [] });
    });

    it("supports since_ms (inclusive) and limit (newest N in ASC order)", async () => {
      for (let i = 1; i <= 5; i++) {
        storage.quotablePosts.record({
          id: `post_${i}`,
          topicKey: "stallwatch:alpha",
          sessionId: "gse_coord_1",
          backendSessionId: "20261230_1",
          text: `Update ${i}`,
          createdAt: i * 1000,
        });
      }
      const app = makeApp();

      const res = await app(
        new Request(
          "http://localhost/goose/sessions/20261230_1/posts?since_ms=2000&limit=2",
        ),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        posts: [
          { id: "post_4", text: "Update 4", created_at: 4000 },
          { id: "post_5", text: "Update 5", created_at: 5000 },
        ],
      });
    });

    it("rejects invalid since_ms or limit with 400", async () => {
      const app = makeApp();
      for (const qs of [
        "since_ms=-1",
        "since_ms=abc",
        "since_ms=12.5",
        "limit=0",
        "limit=-5",
        "limit=1001",
        "limit=abc",
      ]) {
        const res = await app(
          new Request(`http://localhost/goose/sessions/20261230_1/posts?${qs}`),
        );
        expect(res.status, `expected 400 for ${qs}`).toBe(400);
      }
    });

    it("is session-scoped across coordinator rotation on the same topic", async () => {
      registerBoundSession("gse_old", "20261229_1", "stallwatch:alpha");
      const app = makeApp();

      await app(
        new Request("http://localhost/alert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Before rotation",
            topic: { key: "stallwatch:alpha", name: "📋 alpha" },
            strict_topic: true,
            quotable: true,
          }),
        }),
      );

      // Rotate topic to a new coordinator session
      now += 60_000;
      registerBoundSession("gse_new", "20261230_1", "stallwatch:alpha");

      await app(
        new Request("http://localhost/alert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "After rotation",
            topic: { key: "stallwatch:alpha", name: "📋 alpha" },
            strict_topic: true,
            quotable: true,
          }),
        }),
      );

      const oldRes = await app(
        new Request("http://localhost/goose/sessions/20261229_1/posts"),
      );
      const newRes = await app(
        new Request("http://localhost/goose/sessions/20261230_1/posts"),
      );
      expect(((await oldRes.json()) as { posts: Array<{ text: string }> }).posts.map((p) => p.text)).toEqual([
        "Before rotation",
      ]);
      expect(((await newRes.json()) as { posts: Array<{ text: string }> }).posts.map((p) => p.text)).toEqual([
        "After rotation",
      ]);
    });
  });
});
