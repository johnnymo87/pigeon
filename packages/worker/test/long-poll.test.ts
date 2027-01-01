import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import d1Schema from "../src/d1-schema.sql?raw";
import {
  handlePollNext,
  buildPendingWorkProbeQuery,
  LONG_POLL_CHECK_INTERVAL_MS,
  LONG_POLL_MAX_TIMEOUT_S,
} from "../src/poll";
import { queueCommand, LEASE_TIMEOUT_MS } from "../src/d1-ops";
import { SWARM_RELAY_HEADER } from "../src/relay";
import { clearCredentialCache, sha256Hex } from "../src/credentials";

const MACHINE_ID = "devbox";
const MACHINE_KEY = "pgk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

async function seedMachineCredential(machineId: string, rawKey: string) {
  const hash = await sha256Hex(rawKey);
  await env.DB.prepare(
    `INSERT OR REPLACE INTO machine_credentials (machine_id, key_sha256, created_at)
     VALUES (?, ?, ?)`,
  )
    .bind(machineId, hash, Date.now())
    .run();
}

function makePollRequest(opts?: {
  timeout?: string;
  signal?: AbortSignal;
  relayHeader?: string;
}): Request {
  const qs = opts?.timeout !== undefined ? `?timeout=${encodeURIComponent(opts.timeout)}` : "";
  const headers: Record<string, string> = {
    Authorization: `Bearer ${MACHINE_KEY}`,
    "X-Pigeon-Backends": "goose",
  };
  if (opts?.relayHeader !== undefined) {
    headers[SWARM_RELAY_HEADER] = opts.relayHeader;
  }
  return new Request(`http://localhost/machines/${MACHINE_ID}/next${qs}`, {
    method: "GET",
    headers,
    signal: opts?.signal,
  });
}

describe("GET /machines/:id/next long polling (pigeon-xpfl)", () => {
  beforeAll(async () => {
    for (const statement of d1Schema.split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
  });

  beforeEach(async () => {
    clearCredentialCache();
    await env.DB.prepare("DELETE FROM commands").run();
    await env.DB.prepare("DELETE FROM machines").run();
    await env.DB.prepare("DELETE FROM machine_credentials").run();
    await env.DB.prepare("DELETE FROM machine_relay_accept").run();
    await env.DB.prepare("DELETE FROM machine_launch_accept").run();
    await env.DB.prepare("DELETE FROM swarm_relay").run();
    await env.DB.prepare("DELETE FROM remote_launch").run();
    await env.DB.prepare("DELETE FROM remote_turn_events").run();
    await seedMachineCredential(MACHINE_ID, MACHINE_KEY);
  });

  it("without ?timeout= returns 204 immediately with zero sleeps (backward compatible)", async () => {
    const sleeps: number[] = [];
    let now = 1_000_000;
    const res = await handlePollNext(env.DB, env, makePollRequest(), MACHINE_ID, {
      nowFn: () => now,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(res.status).toBe(204);
    expect(sleeps).toEqual([]);
  });

  it("with ?timeout=0 or invalid values returns 204 immediately with zero sleeps", async () => {
    for (const val of ["0", "-5", "abc", ""]) {
      const sleeps: number[] = [];
      let now = 1_000_000;
      const res = await handlePollNext(env.DB, env, makePollRequest({ timeout: val }), MACHINE_ID, {
        nowFn: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
      });
      expect(res.status).toBe(204);
      expect(sleeps).toEqual([]);
    }
  });

  it("with ?timeout=25 sleeps in 5s steps until 25s elapses and returns 204 when idle", async () => {
    const sleeps: number[] = [];
    let now = 1_000_000;
    const res = await handlePollNext(
      env.DB,
      env,
      makePollRequest({
        timeout: "25",
        relayHeader: "accept=cloudbox; launch=cloudbox; failures=1; turns=1",
      }),
      MACHINE_ID,
      {
        nowFn: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
      },
    );
    expect(res.status).toBe(204);
    expect(sleeps).toEqual([
      LONG_POLL_CHECK_INTERVAL_MS,
      LONG_POLL_CHECK_INTERVAL_MS,
      LONG_POLL_CHECK_INTERVAL_MS,
      LONG_POLL_CHECK_INTERVAL_MS,
      LONG_POLL_CHECK_INTERVAL_MS,
    ]);
    expect(now - 1_000_000).toBe(25_000);
  });

  it("clamps ?timeout= above LONG_POLL_MAX_TIMEOUT_S to 25s", async () => {
    const sleeps: number[] = [];
    let now = 1_000_000;
    const res = await handlePollNext(env.DB, env, makePollRequest({ timeout: "999" }), MACHINE_ID, {
      nowFn: () => now,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(res.status).toBe(204);
    expect(now - 1_000_000).toBe(LONG_POLL_MAX_TIMEOUT_S * 1000);
  });

  it("returns a command as soon as it arrives during the long-poll window", async () => {
    const sleeps: number[] = [];
    let now = 1_000_000;
    const res = await handlePollNext(
      env.DB,
      env,
      makePollRequest({
        timeout: "25",
        relayHeader: "accept=cloudbox; launch=cloudbox; failures=1; turns=1",
      }),
      MACHINE_ID,
      {
        nowFn: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
          if (sleeps.length === 2) {
            await queueCommand(env.DB, {
              machineId: MACHINE_ID,
              sessionId: "ses_abc12345",
              command: "hello from slack",
              chatId: "slack:T1",
            });
          }
        },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { commandType: string; command: string };
    expect(body.commandType).toBe("execute");
    expect(body.command).toBe("hello from slack");
    expect(sleeps).toHaveLength(2);
  });

  it("returns a swarm relay item as soon as it arrives during the long-poll window", async () => {
    const sleeps: number[] = [];
    let now = Date.now();
    const res = await handlePollNext(
      env.DB,
      env,
      makePollRequest({
        timeout: "25",
        relayHeader: "accept=cloudbox; launch=cloudbox; failures=1; turns=1",
      }),
      MACHINE_ID,
      {
        nowFn: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
          if (sleeps.length === 1) {
            await env.DB.prepare(
              `INSERT INTO swarm_relay
                 (from_machine, msg_id, item_kind, to_machine, to_session, from_session,
                  body_json, payload_sha256, status, created_at, expires_at)
               VALUES ('cloudbox', 'm1', 'message', ?, 'ses_target', 'ses_src', ?, 'hash', 'queued', ?, ?)`,
            )
              .bind(
                MACHINE_ID,
                JSON.stringify({ msg_id: "m1", from: "ses_src", to: "ses_target", kind: "chat", payload: "ping" }),
                now,
                now + 60_000,
              )
              .run();
          }
        },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { swarm: Array<{ msg_id: string }> };
    expect(body.swarm).toHaveLength(1);
    expect(body.swarm[0]!.msg_id).toBe("m1");
    expect(sleeps).toHaveLength(1);
  });

  it("returns a remote launch item as soon as it arrives during the long-poll window", async () => {
    const sleeps: number[] = [];
    let now = Date.now();
    const res = await handlePollNext(
      env.DB,
      env,
      makePollRequest({
        timeout: "25",
        relayHeader: "accept=cloudbox; launch=cloudbox; failures=1; turns=1",
      }),
      MACHINE_ID,
      {
        nowFn: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
          if (sleeps.length === 1) {
            await env.DB.prepare(
              `INSERT INTO remote_launch
                 (from_machine, launch_id, item_kind, to_machine, from_session, body_json, body_sha256, status, created_at, expires_at)
               VALUES ('cloudbox', 'l1', 'launch', ?, 'gse_src', ?, 'hash', 'queued', ?, ?)`,
            )
              .bind(
                MACHINE_ID,
                JSON.stringify({ from: "gse_src", directory: "pigeon", prompt: "hi", tag: null }),
                now,
                now + 15 * 60_000,
              )
              .run();
          }
        },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { launches: Array<{ launch_id: string }> };
    expect(body.launches).toHaveLength(1);
    expect(body.launches[0]!.launch_id).toBe("l1");
    expect(sleeps).toHaveLength(1);
  });

  it("returns a remote turn event as soon as it arrives during the long-poll window", async () => {
    const sleeps: number[] = [];
    let now = Date.now();
    const res = await handlePollNext(
      env.DB,
      env,
      makePollRequest({
        timeout: "25",
        relayHeader: "accept=cloudbox; launch=cloudbox; failures=1; turns=1",
      }),
      MACHINE_ID,
      {
        nowFn: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
          if (sleeps.length === 1) {
            await env.DB.prepare(
              `INSERT INTO remote_turn_events
                 (from_machine, event_id, to_machine, session_id, body_json, body_sha256, status, created_at, expires_at)
               VALUES ('cloudbox', 'e1', ?, 'gse_1', ?, 'hash', 'queued', ?, ?)`,
            )
              .bind(
                MACHINE_ID,
                JSON.stringify({ type: "turn.ended", session_id: "gse_1" }),
                now,
                now + 10 * 60_000,
              )
              .run();
          }
        },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { turn_events: Array<{ event_id: string }> };
    expect(body.turn_events).toHaveLength(1);
    expect(body.turn_events[0]!.event_id).toBe("e1");
    expect(sleeps).toHaveLength(1);
  });

  it("stops immediately without leasing when request.signal aborts during sleep", async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    let now = 1_000_000;
    const res = await handlePollNext(
      env.DB,
      env,
      makePollRequest({ timeout: "25", signal: controller.signal }),
      MACHINE_ID,
      {
        nowFn: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
          // Insert a command AND abort the client right before the next check
          await queueCommand(env.DB, {
            machineId: MACHINE_ID,
            sessionId: "ses_abc12345",
            command: "must not be leased to dead client",
            chatId: "slack:T1",
          });
          controller.abort();
        },
      },
    );
    expect(res.status).toBe(204);
    expect(sleeps).toHaveLength(1);

    // Command must still be 'pending' (not leased to the disconnected client)
    const row = await env.DB.prepare("SELECT status FROM commands WHERE machine_id = ?")
      .bind(MACHINE_ID)
      .first<{ status: string }>();
    expect(row?.status).toBe("pending");
  });

  it("redelivers a command after lease expiry if a client disconnected post-lease", async () => {
    await queueCommand(env.DB, {
      machineId: MACHINE_ID,
      sessionId: "ses_abc12345",
      command: "lost in transit",
      chatId: "slack:T1",
    });

    // Poll 1 leases it (client disconnects before ack)
    const res1 = await handlePollNext(env.DB, env, makePollRequest({ timeout: "25" }), MACHINE_ID);
    expect(res1.status).toBe(200);

    // Simulate lease expiry by backdating leased_at
    await env.DB.prepare("UPDATE commands SET leased_at = ? WHERE machine_id = ?")
      .bind(Date.now() - LEASE_TIMEOUT_MS - 1_000, MACHINE_ID)
      .run();

    // Poll 2 gets it again
    const res2 = await handlePollNext(env.DB, env, makePollRequest({ timeout: "25" }), MACHINE_ID);
    expect(res2.status).toBe(200);
    const body = (await res2.json()) as { command: string };
    expect(body.command).toBe("lost in transit");
  });

  it("uses machine+status handout indexes and stays O(1) rows_read despite settled history", async () => {
    const now = 1_000_000;
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 40; i++) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO commands (command_id, session_id, machine_id, command, chat_id, status, created_at, acked_at)
           VALUES (?, 'ses_1', ?, 'done', 'slack:T1', 'acked', ?, ?)`,
        ).bind(`cmd_hist_${i}`, MACHINE_ID, now - 1000 - i, now - i),
      );
      stmts.push(
        env.DB.prepare(
          `INSERT INTO swarm_relay
             (from_machine, msg_id, to_machine, to_session, from_session, item_kind, body_json, payload_sha256, status, created_at, expires_at)
           VALUES ('cloudbox', ?, ?, 'ses_1', 'ses_0', 'message', '{}', 'h', 'delivered', ?, ?)`,
        ).bind(`msg_hist_${i}`, MACHINE_ID, now - 1000 - i, now + 60_000),
      );
      stmts.push(
        env.DB.prepare(
          `INSERT INTO remote_launch
             (from_machine, launch_id, to_machine, from_session, item_kind, body_json, body_sha256, status, created_at, expires_at)
           VALUES ('cloudbox', ?, ?, 'ses_1', 'launch', '{}', 'h', 'delivered', ?, ?)`,
        ).bind(`lnch_hist_${i}`, MACHINE_ID, now - 1000 - i, now + 60_000),
      );
      stmts.push(
        env.DB.prepare(
          `INSERT INTO remote_turn_events
             (from_machine, event_id, to_machine, session_id, body_json, body_sha256, status, created_at, expires_at)
           VALUES ('cloudbox', ?, ?, 'gse_1', '{}', 'h', 'delivered', ?, ?)`,
        ).bind(`turn_hist_${i}`, MACHINE_ID, now - 1000 - i, now + 60_000),
      );
    }
    // Also seed queued messages held for a sleeping peer (macbook) — must not be scanned by devbox's probe
    for (let i = 0; i < 20; i++) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO swarm_relay
             (from_machine, msg_id, to_machine, to_session, from_session, item_kind, body_json, payload_sha256, status, created_at, expires_at)
           VALUES ('cloudbox', ?, 'macbook', 'ses_mac', 'ses_0', 'message', '{}', 'h', 'queued', ?, ?)`,
        ).bind(`msg_mac_${i}`, now - i, now + 86_400_000),
      );
    }
    await env.DB.batch(stmts);

    const { sql, binds } = buildPendingWorkProbeQuery(
      MACHINE_ID,
      true,
      "accept=cloudbox,macbook,gamebox; launch=cloudbox,macbook,gamebox; failures=1; turns=1",
      now,
    );

    const eqp = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...binds)
      .all<{ detail: string }>();
    const details = eqp.results.map((r) => r.detail);
    expect(details).toContain("SEARCH commands USING INDEX idx_commands_poll (machine_id=? AND status=?)");
    expect(details).toContain("SEARCH swarm_relay USING INDEX idx_swarm_relay_handout (to_machine=? AND status=?)");
    expect(details).toContain("SEARCH remote_launch USING INDEX idx_remote_launch_handout (to_machine=? AND status=?)");
    expect(details).toContain("SEARCH remote_turn_events USING INDEX idx_remote_turn_events_handout (to_machine=? AND status=?)");
    // No expiry-index scan that would walk other machines' held rows
    expect(details.some((d) => d.includes("_expiry"))).toBe(false);

    const run = await env.DB.prepare(sql).bind(...binds).all();
    expect(run.meta.rows_read).toBeLessThanOrEqual(10);
  });

  it("wakes up for remote_launch result when only failures=1 is advertised", async () => {
    const sleeps: number[] = [];
    let now = Date.now();
    const res = await handlePollNext(
      env.DB,
      env,
      makePollRequest({ timeout: "25", relayHeader: "failures=1" }),
      MACHINE_ID,
      {
        nowFn: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
          if (sleeps.length === 1) {
            await env.DB.prepare(
              `INSERT INTO remote_launch
                 (from_machine, launch_id, to_machine, from_session, item_kind, body_json, body_sha256, status, created_at, expires_at)
               VALUES ('cloudbox', 'lres_1', ?, 'ses_req', 'result', ?, 'hash', 'queued', ?, ?)`,
            )
              .bind(
                MACHINE_ID,
                JSON.stringify({
                  launch_id: "lres_1",
                  machine: "cloudbox",
                  outcome: "launched",
                  session_id: "gse_new",
                  reason: null,
                }),
                now,
                now + 15 * 60_000,
              )
              .run();
          }
        },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { launches: Array<{ item: string; launch_id: string }> };
    expect(body.launches).toHaveLength(1);
    expect(body.launches[0]!.item).toBe("launch_result");
    expect(body.launches[0]!.launch_id).toBe("lres_1");
    expect(sleeps).toHaveLength(1);
  });
});
