import type BetterSqlite3 from "better-sqlite3";

export const QUOTABLE_POSTS_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function initQuotablePostsSchema(db: BetterSqlite3.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS quotable_posts (
      id TEXT PRIMARY KEY,
      topic_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      backend_session_id TEXT,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_quotable_posts_session_created
      ON quotable_posts(session_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_quotable_posts_backend_created
      ON quotable_posts(backend_session_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_quotable_posts_created_at
      ON quotable_posts(created_at);
  `);
}
