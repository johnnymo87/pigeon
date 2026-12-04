/**
 * Remote goose worker turn-event relay, worker side (eng-agent-platform-ul4.30).
 */
import { env } from "cloudflare:test";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import d1Schema from "../src/d1-schema.sql?raw";
import worker from "../src/index";
import { clearCredentialCache, sha256Hex } from "../src/credentials";
import { SWARM_RELAY_HEADER } from "../src/relay";
import {
  TURN_EVENT_LEASE_MS,
  TURN_EVENT_RETENTION_MS,
  TURN_EVENT_TTL_MS,
  runTurnEventsExpiry,
} from "../src/remote-turns";

const SHARED = "test-api-key";
const KEY_A = "pgk_" + "T".repeat(43);
const KEY_B = "pgk_" + "U".repeat(43);
const KEY_C = "pgk_" + "V".repeat(43);
const A = "rt-a";
const B = "rt-b";
const C = "rt-c";
const RETIRED: Partial<Env> = { SHARED_KEY_REFUSED_MACHINES: `${A},${B},${C}` };

const GSE_ID = "gse_11111111-2222-5333-8444-555555555555";
const FROM_SESS = "gse_aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee";

async function call(
  path: string,
  key: string | null,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; envOverride?: Partial<Env> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(init.headers ?? {}) };
  if (key !== null) headers.Authorization = `Bearer ${key}`;
  const request = new Request(`https://worker${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return worker.fetch(request, { ...env, ...RETIRED, ...(init.envOverride ?? {}) } as Env);
}

async function addKey(key: string, machineId: string): Promise<void> {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO machine_credentials (key_sha256, machine_id, created_at, revoked_at, note)
     VALUES (?, ?, ?, NULL, 'remote-turns-test')`,
  )
    .bind(await sha256Hex(key), machineId, Date.now())
    .run();
}

function poll(key: string, machineId: string, header?: string): Promise<Response> {
  return call(`/machines/${machineId}/next`, key, {
    headers: header === undefined ? {} : { [SWARM_RELAY_HEADER]: header },
  });
}

function eventBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_id: "te_0001",
    to_machine: A,
    session_id: GSE_ID,
    type: "turn.ended",
    upstream_id: "hk1_1-1",
    seq: 1,
    at_ms: Date.now(),
    launch_id: "rl_test_1",
    from_session: FROM_SESS,
    tag: "security",
    directory: "/home/dev/projects/workstation",
    title: "Devbox test worker",
    cwd: "/home/dev/projects/workstation",
    native_id: "20261204_1",
    prompt_text: "hello",
    final_text: "done!",
    stop_reason: "end_turn",
    usage: { used: 1234, size: 200000 },
    ...over,
  };
}

beforeAll(async () => {
  for (const statement of d1Schema.split(";").map((s) => s.trim()).filter(Boolean)) {
    await env.DB.prepare(statement).run();
  }
});

beforeEach(async () => {
  clearCredentialCache();
  await env.DB.prepare("DELETE FROM remote_turn_events").run();
  await env.DB.prepare("DELETE FROM machine_relay_accept WHERE machine_id IN (?, ?, ?)").bind(A, B, C).run();
  await env.DB.prepare("DELETE FROM machines WHERE machine_id IN (?, ?, ?)").bind(A, B, C).run();
  await addKey(KEY_A, A);
  await addKey(KEY_B, B);
  await addKey(KEY_C, C);
  // A accepts relays from B (not C).
  expect((await poll(KEY_A, A, `accept=${B}; failures=1; turns=1`)).status).toBe(204);
});

describe("POST /turns/relay", () => {
  it("accepts a valid turn event from an accepted machine and deduplicates identical retries", async () => {
    const body = eventBody();
    const res1 = await call("/turns/relay", KEY_B, { method: "POST", body });
    expect(res1.status).toBe(202);
    expect(await res1.json()).toMatchObject({ ok: true, event_id: "te_0001", to_machine: A });

    const res2 = await call("/turns/relay", KEY_B, { method: "POST", body });
    expect(res2.status).toBe(202);
    expect(await res2.json()).toMatchObject({ ok: true, duplicate: true });

    const resConflict = await call("/turns/relay", KEY_B, {
      method: "POST",
      body: eventBody({ final_text: "tampered" }),
    });
    expect(resConflict.status).toBe(409);
  });

  it("refuses shared key, same_machine, and unaccepted sender", async () => {
    const sharedRes = await call("/turns/relay", SHARED, { method: "POST", body: eventBody() });
    expect(sharedRes.status).toBe(401);

    const selfRes = await call("/turns/relay", KEY_A, { method: "POST", body: eventBody({ to_machine: A }) });
    expect(selfRes.status).toBe(400);

    const unaccepted = await call("/turns/relay", KEY_C, { method: "POST", body: eventBody({ to_machine: A }) });
    expect(unaccepted.status).toBe(403);
    expect(await unaccepted.json()).toMatchObject({ error: "not_accepted" });
  });
});

describe("poll handout + ack + expiry", () => {
  it("hands out turn_events ONLY when polling daemon advertises turns=1, and acks settle them", async () => {
    expect((await call("/turns/relay", KEY_B, { method: "POST", body: eventBody() })).status).toBe(202);

    // Without turns=1, A gets 204 and event stays queued.
    const noTurns = await poll(KEY_A, A, `accept=${B}; failures=1`);
    expect(noTurns.status).toBe(204);

    // With turns=1, A gets the event.
    const withTurns = await poll(KEY_A, A, `accept=${B}; failures=1; turns=1`);
    expect(withTurns.status).toBe(200);
    const data = (await withTurns.json()) as { turn_events?: Array<Record<string, unknown>> };
    expect(data.turn_events).toHaveLength(1);
    expect(data.turn_events![0]).toMatchObject({
      item: "turn_event",
      from_machine: B,
      event_id: "te_0001",
      session_id: GSE_ID,
      type: "turn.ended",
      tag: "security",
      final_text: "done!",
    });

    // Immediate re-poll does not re-hand out while leased.
    expect((await poll(KEY_A, A, `accept=${B}; failures=1; turns=1`)).status).toBe(204);

    // Ack settles it.
    const ackRes = await call("/turns/relay/ack", KEY_A, {
      method: "POST",
      body: { items: [{ from_machine: B, event_id: "te_0001", outcome: "delivered" }] },
    });
    expect(ackRes.status).toBe(200);
    expect(await ackRes.json()).toMatchObject({ ok: true, acked: 1 });

    // Even after lease expiry, delivered event is not re-sent.
    const row = await env.DB.prepare("SELECT status FROM remote_turn_events WHERE from_machine = ? AND event_id = ?")
      .bind(B, "te_0001")
      .first<{ status: string }>();
    expect(row?.status).toBe("delivered");
  });

  it("runTurnEventsExpiry expires overdue rows and prunes old settled rows", async () => {
    const now = Date.now();
    expect((await call("/turns/relay", KEY_B, { method: "POST", body: eventBody({ event_id: "te_exp" }) })).status).toBe(202);

    const resExp = await runTurnEventsExpiry(env.DB, now + TURN_EVENT_TTL_MS + 1000);
    expect(resExp.expired).toBe(1);
    expect(resExp.pruned).toBe(0);

    const resPrune = await runTurnEventsExpiry(env.DB, now + TURN_EVENT_RETENTION_MS + 10_000);
    expect(resPrune.pruned).toBe(1);
  });

  it("re-leases unacked event after TURN_EVENT_LEASE_MS", async () => {
    expect((await call("/turns/relay", KEY_B, { method: "POST", body: eventBody({ event_id: "te_lease" }) })).status).toBe(202);
    const p1 = await poll(KEY_A, A, `accept=${B}; failures=1; turns=1`);
    expect(p1.status).toBe(200);

    // Backdate leased_at past lease timeout.
    await env.DB.prepare("UPDATE remote_turn_events SET leased_at = ? WHERE event_id = ?")
      .bind(Date.now() - TURN_EVENT_LEASE_MS - 1000, "te_lease")
      .run();

    const p2 = await poll(KEY_A, A, `accept=${B}; failures=1; turns=1`);
    expect(p2.status).toBe(200);
    const d2 = (await p2.json()) as { turn_events?: Array<Record<string, unknown>> };
    expect(d2.turn_events).toHaveLength(1);
    expect(d2.turn_events![0]?.event_id).toBe("te_lease");
  });
});
