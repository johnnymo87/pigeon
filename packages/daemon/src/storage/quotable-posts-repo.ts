import { randomUUID } from "node:crypto";
import type BetterSqlite3 from "better-sqlite3";
import { QUOTABLE_POSTS_TTL_MS } from "./quotable-posts-schema";

export const DEFAULT_QUOTABLE_POSTS_LIMIT = 500;
export const MAX_QUOTABLE_POSTS_LIMIT = 1000;

export interface QuotablePostRecord {
  id: string;
  topicKey: string;
  sessionId: string;
  backendSessionId: string | null;
  text: string;
  createdAt: number;
}

export interface QuotablePostWire {
  id: string;
  text: string;
  created_at: number;
}

export interface RecordQuotablePostInput {
  id?: string;
  topicKey: string;
  sessionId: string;
  backendSessionId: string | null;
  text: string;
  createdAt?: number;
}

export interface ListQuotablePostsOptions {
  sinceMs?: number;
  limit?: number;
}

export class QuotablePostsRepository {
  constructor(private readonly db: BetterSqlite3.Database) {}

  record(input: RecordQuotablePostInput): QuotablePostRecord {
    const id = input.id ?? `post_${randomUUID()}`;
    const createdAt = input.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO quotable_posts (id, topic_key, session_id, backend_session_id, text, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.topicKey, input.sessionId, input.backendSessionId, input.text, createdAt);
    return {
      id,
      topicKey: input.topicKey,
      sessionId: input.sessionId,
      backendSessionId: input.backendSessionId,
      text: input.text,
      createdAt,
    };
  }

  /**
   * Lists quotable posts for a session (matched by either goose's native
   * `backend_session_id` or pigeon's `session_id`).
   *
   * When `limit` is hit, selects the NEWEST `limit` posts and returns them in
   * ascending `(created_at, id)` order so recent posts are never silently cut off.
   */
  listForSession(
    sessionId: string,
    opts: ListQuotablePostsOptions = {},
  ): QuotablePostWire[] {
    if (!sessionId) return [];
    const rawLimit = opts.limit ?? DEFAULT_QUOTABLE_POSTS_LIMIT;
    const limit = Math.max(1, Math.min(MAX_QUOTABLE_POSTS_LIMIT, Math.trunc(rawLimit)));
    const sinceMs = opts.sinceMs ?? null;

    const rows = this.db
      .prepare(
        `SELECT id, text, created_at
         FROM (
           SELECT id, text, created_at
           FROM quotable_posts
           WHERE (backend_session_id = ? OR session_id = ?)
             AND (? IS NULL OR created_at >= ?)
           ORDER BY created_at DESC, id DESC
           LIMIT ?
         )
         ORDER BY created_at ASC, id ASC`,
      )
      .all(sessionId, sessionId, sinceMs, sinceMs, limit) as QuotablePostWire[];

    return rows;
  }

  cleanupExpired(now: number = Date.now()): number {
    const cutoff = now - QUOTABLE_POSTS_TTL_MS;
    const result = this.db
      .prepare("DELETE FROM quotable_posts WHERE created_at < ?")
      .run(cutoff);
    return result.changes;
  }
}
