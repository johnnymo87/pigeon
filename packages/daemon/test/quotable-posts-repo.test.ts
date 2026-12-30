import { describe, it, expect, beforeEach, afterEach } from "vitest";
import BetterSqlite3 from "better-sqlite3";
import {
  initQuotablePostsSchema,
  QUOTABLE_POSTS_TTL_MS,
} from "../src/storage/quotable-posts-schema";
import { QuotablePostsRepository } from "../src/storage/quotable-posts-repo";

describe("QuotablePostsRepository", () => {
  let db: BetterSqlite3.Database;
  let repo: QuotablePostsRepository;

  beforeEach(() => {
    db = new BetterSqlite3(":memory:");
    initQuotablePostsSchema(db);
    repo = new QuotablePostsRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  it("records a post with post_<uuid> id and retrieves it by backend_session_id or session_id", () => {
    const rec = repo.record({
      topicKey: "stallwatch:demo",
      sessionId: "gse_coord_1",
      backendSessionId: "20261230_1",
      text: "Status update for demo",
      createdAt: 1_700_000_000_000,
    });

    expect(rec.id).toMatch(/^post_[0-9a-f-]{36}$/);
    expect(rec.createdAt).toBe(1_700_000_000_000);

    const expected = [
      { id: rec.id, text: "Status update for demo", created_at: 1_700_000_000_000 },
    ];
    expect(repo.listForSession("20261230_1")).toEqual(expected);
    expect(repo.listForSession("gse_coord_1")).toEqual(expected);
    expect(repo.listForSession("unknown-session")).toEqual([]);
  });

  it("selects the newest `limit` posts and returns them in ascending time order", () => {
    for (let i = 1; i <= 5; i++) {
      repo.record({
        id: `post_00${i}`,
        topicKey: "stallwatch:demo",
        sessionId: "gse_coord_1",
        backendSessionId: "20261230_1",
        text: `Post ${i}`,
        createdAt: 1000 * i,
      });
    }

    const result = repo.listForSession("20261230_1", { limit: 3 });
    expect(result.map((p) => p.id)).toEqual(["post_003", "post_004", "post_005"]);
    expect(result.map((p) => p.created_at)).toEqual([3000, 4000, 5000]);
  });

  it("orders ties on created_at deterministically by id ASC and keeps newest ids under limit", () => {
    repo.record({
      id: "post_a",
      topicKey: "stallwatch:demo",
      sessionId: "gse_coord_1",
      backendSessionId: "20261230_1",
      text: "A",
      createdAt: 5000,
    });
    repo.record({
      id: "post_b",
      topicKey: "stallwatch:demo",
      sessionId: "gse_coord_1",
      backendSessionId: "20261230_1",
      text: "B",
      createdAt: 5000,
    });
    repo.record({
      id: "post_c",
      topicKey: "stallwatch:demo",
      sessionId: "gse_coord_1",
      backendSessionId: "20261230_1",
      text: "C",
      createdAt: 5000,
    });

    expect(repo.listForSession("20261230_1").map((p) => p.id)).toEqual([
      "post_a",
      "post_b",
      "post_c",
    ]);
    expect(repo.listForSession("20261230_1", { limit: 2 }).map((p) => p.id)).toEqual([
      "post_b",
      "post_c",
    ]);
  });

  it("filters inclusively by sinceMs", () => {
    repo.record({
      id: "post_1",
      topicKey: "stallwatch:demo",
      sessionId: "gse_coord_1",
      backendSessionId: "20261230_1",
      text: "Before",
      createdAt: 1000,
    });
    repo.record({
      id: "post_2",
      topicKey: "stallwatch:demo",
      sessionId: "gse_coord_1",
      backendSessionId: "20261230_1",
      text: "At boundary",
      createdAt: 2000,
    });
    repo.record({
      id: "post_3",
      topicKey: "stallwatch:demo",
      sessionId: "gse_coord_1",
      backendSessionId: "20261230_1",
      text: "After",
      createdAt: 3000,
    });

    const res = repo.listForSession("20261230_1", { sinceMs: 2000 });
    expect(res.map((p) => p.id)).toEqual(["post_2", "post_3"]);
  });

  it("isolates posts per session across coordinator rotation on the same topic", () => {
    repo.record({
      id: "post_old",
      topicKey: "stallwatch:demo",
      sessionId: "gse_old",
      backendSessionId: "20261229_1",
      text: "From old coordinator",
      createdAt: 1000,
    });
    repo.record({
      id: "post_new",
      topicKey: "stallwatch:demo",
      sessionId: "gse_new",
      backendSessionId: "20261230_1",
      text: "From new coordinator",
      createdAt: 2000,
    });

    expect(repo.listForSession("20261229_1").map((p) => p.id)).toEqual(["post_old"]);
    expect(repo.listForSession("20261230_1").map((p) => p.id)).toEqual(["post_new"]);
  });

  it("sweeps only posts strictly older than 30-day TTL", () => {
    const now = 100_000_000_000;
    repo.record({
      id: "post_expired",
      topicKey: "stallwatch:demo",
      sessionId: "gse_coord_1",
      backendSessionId: "20261230_1",
      text: "Expired",
      createdAt: now - QUOTABLE_POSTS_TTL_MS - 1,
    });
    repo.record({
      id: "post_boundary",
      topicKey: "stallwatch:demo",
      sessionId: "gse_coord_1",
      backendSessionId: "20261230_1",
      text: "At boundary",
      createdAt: now - QUOTABLE_POSTS_TTL_MS,
    });
    repo.record({
      id: "post_fresh",
      topicKey: "stallwatch:demo",
      sessionId: "gse_coord_1",
      backendSessionId: "20261230_1",
      text: "Fresh",
      createdAt: now - 1000,
    });

    expect(repo.cleanupExpired(now)).toBe(1);
    expect(repo.listForSession("20261230_1").map((p) => p.id)).toEqual([
      "post_boundary",
      "post_fresh",
    ]);
  });
});
