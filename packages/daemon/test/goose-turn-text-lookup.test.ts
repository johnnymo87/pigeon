import { afterEach, describe, expect, it } from "vitest";
import BetterSqlite3 from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lookupGooseSessionTurnText } from "../src/goose/turn-text-lookup.js";

const tmpDirs: string[] = [];

function makeGooseDb(): { db: BetterSqlite3.Database; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pigeon-goose-turn-text-"));
  tmpDirs.push(dir);
  const dbPath = path.join(dir, "sessions.db");
  const db = new BetterSqlite3(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content_json TEXT NOT NULL,
      created_timestamp INTEGER NOT NULL,
      metadata_json TEXT
    );
    CREATE INDEX idx_messages_session ON messages(session_id);
  `);
  return { db, dbPath };
}

function addMsg(
  db: BetterSqlite3.Database,
  sessionId: string,
  role: "user" | "assistant",
  content: unknown[],
  metadata?: Record<string, unknown>,
  ts = 1_798_000_000,
): void {
  db.prepare(
    "INSERT INTO messages (session_id, role, content_json, created_timestamp, metadata_json) VALUES (?, ?, ?, ?, ?)",
  ).run(
    sessionId,
    role,
    JSON.stringify(content),
    ts,
    metadata ? JSON.stringify(metadata) : null,
  );
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("lookupGooseSessionTurnText", () => {
  it("recovers multi-step assistant text for the matching prompt and ignores turnContext/tool rows", () => {
    const { db, dbPath } = makeGooseDb();
    try {
      const sid = "20261104_3";
      addMsg(db, sid, "user", [{ type: "text", text: "[sw wake run=r_1] check PRs" }], {
        userVisible: true,
        agentVisible: true,
      });
      addMsg(db, sid, "user", [{ type: "text", text: "<turn-context>...</turn-context>" }], {
        userVisible: false,
        agentVisible: true,
        turnContext: true,
      });
      addMsg(
        db,
        sid,
        "assistant",
        [
          { type: "thinking", thinking: "checking..." },
          { type: "text", text: "Checking the PRs now." },
          { type: "toolRequest", id: "t1", toolCall: { value: { name: "shell" } } },
        ],
        { userVisible: true },
      );
      addMsg(db, sid, "user", [], { userVisible: false, agentVisible: false });
      addMsg(
        db,
        sid,
        "user",
        [{ type: "toolResponse", id: "t1", toolResult: { value: { content: [] } } }],
        { userVisible: true },
      );
      addMsg(
        db,
        sid,
        "assistant",
        [
          { type: "thinking", thinking: "done" },
          { type: "text", text: "The trim #3260 merged at 13:32Z." },
        ],
        { userVisible: true },
      );

      expect(lookupGooseSessionTurnText(sid, "[sw wake run=r_1] check PRs", dbPath)).toBe(
        "Checking the PRs now.\n\nThe trim #3260 merged at 13:32Z.",
      );
    } finally {
      db.close();
    }
  });

  it("stops at the next non-steer client prompt and does not bleed into the next turn", () => {
    const { db, dbPath } = makeGooseDb();
    try {
      const sid = "s_next";
      addMsg(db, sid, "user", [{ type: "text", text: "turn 1 prompt" }], { userVisible: true });
      addMsg(db, sid, "assistant", [{ type: "text", text: "turn 1 answer" }], { userVisible: true });
      addMsg(db, sid, "user", [{ type: "text", text: "turn 2 prompt" }], { userVisible: true });
      addMsg(db, sid, "assistant", [{ type: "text", text: "turn 2 answer" }], { userVisible: true });

      expect(lookupGooseSessionTurnText(sid, "turn 1 prompt", dbPath)).toBe("turn 1 answer");
    } finally {
      db.close();
    }
  });

  it("continues across steered user messages within the same turn", () => {
    const { db, dbPath } = makeGooseDb();
    try {
      const sid = "s_steer";
      addMsg(db, sid, "user", [{ type: "text", text: "initial prompt" }], { userVisible: true });
      addMsg(db, sid, "assistant", [{ type: "text", text: "working on it" }], { userVisible: true });
      addMsg(db, sid, "user", [{ type: "text", text: "also check X" }], {
        userVisible: true,
        steer: true,
      });
      addMsg(db, sid, "assistant", [{ type: "text", text: "done with both" }], { userVisible: true });

      expect(lookupGooseSessionTurnText(sid, "initial prompt", dbPath)).toBe(
        "working on it\n\ndone with both",
      );
    } finally {
      db.close();
    }
  });

  it("picks the last matching client prompt when identical prompts occurred earlier", () => {
    const { db, dbPath } = makeGooseDb();
    try {
      const sid = "s_dup";
      addMsg(db, sid, "user", [{ type: "text", text: "status?" }], { userVisible: true });
      addMsg(db, sid, "assistant", [{ type: "text", text: "old answer" }], { userVisible: true });
      addMsg(db, sid, "user", [{ type: "text", text: "status?" }], { userVisible: true });
      addMsg(db, sid, "assistant", [{ type: "text", text: "new answer" }], { userVisible: true });

      expect(lookupGooseSessionTurnText(sid, "status?", dbPath)).toBe("new answer");
    } finally {
      db.close();
    }
  });

  it("matches prompts capped at honkd's 256 KiB limit via prefix match", () => {
    const { db, dbPath } = makeGooseDb();
    try {
      const sid = "s_big";
      const fullPrompt = "x".repeat(256 * 1024 + 500);
      const cappedPrompt = fullPrompt.slice(0, 256 * 1024);
      addMsg(db, sid, "user", [{ type: "text", text: fullPrompt }], { userVisible: true });
      addMsg(db, sid, "assistant", [{ type: "text", text: "handled big prompt" }], {
        userVisible: true,
      });

      expect(lookupGooseSessionTurnText(sid, cappedPrompt, dbPath)).toBe("handled big prompt");
    } finally {
      db.close();
    }
  });

  it("returns empty string when assistant message exists after prompt with no user-visible text", () => {
    const { db, dbPath } = makeGooseDb();
    try {
      const sid = "s_empty";
      addMsg(db, sid, "user", [{ type: "text", text: "ack quietly" }], { userVisible: true });
      addMsg(db, sid, "assistant", [], { userVisible: true });

      expect(lookupGooseSessionTurnText(sid, "ack quietly", dbPath)).toBe("");
    } finally {
      db.close();
    }
  });

  it("ignores content blocks whose annotations.audience excludes user", () => {
    const { db, dbPath } = makeGooseDb();
    try {
      const sid = "s_aud";
      addMsg(db, sid, "user", [{ type: "text", text: "do thing" }], { userVisible: true });
      addMsg(
        db,
        sid,
        "assistant",
        [
          { type: "text", text: "hidden", annotations: { audience: ["assistant"] } },
          { type: "text", text: "visible", annotations: { audience: ["user", "assistant"] } },
        ],
        { userVisible: true },
      );

      expect(lookupGooseSessionTurnText(sid, "do thing", dbPath)).toBe("visible");
    } finally {
      db.close();
    }
  });

  it("returns undefined when prompt is not found, no assistant message follows, or DB is missing", () => {
    const { db, dbPath } = makeGooseDb();
    try {
      const sid = "s_missing";
      addMsg(db, sid, "user", [{ type: "text", text: "unanswered prompt" }], { userVisible: true });

      expect(lookupGooseSessionTurnText(sid, "unanswered prompt", dbPath)).toBeUndefined();
      expect(lookupGooseSessionTurnText(sid, "other prompt", dbPath)).toBeUndefined();
      expect(lookupGooseSessionTurnText("no_such_session", "unanswered prompt", dbPath)).toBeUndefined();
      expect(lookupGooseSessionTurnText("", "unanswered prompt", dbPath)).toBeUndefined();
      expect(lookupGooseSessionTurnText(sid, "", dbPath)).toBeUndefined();
    } finally {
      db.close();
    }

    expect(
      lookupGooseSessionTurnText("s_missing", "prompt", "/nonexistent/path/sessions.db"),
    ).toBeUndefined();
  });
});
