/**
 * Remote goose worker turn-event relay, worker side (eng-agent-platform-ul4.30).
 *
 * When machine A launches a Goose worker on machine B via `swarm_launch`, B relays
 * self-describing `turn.started` / `turn.ended` events back to A through this table:
 *   - `POST /turns/relay`: B queues one turn event for `to_machine` (A).
 *   - `GET /machines/:id/next`: A collects leased `turn_events` when it advertises `turns=1`.
 *   - `POST /turns/relay/ack`: A marks collected events `delivered` or `refused`.
 *   - `runTurnEventsExpiry`: hourly cron expires overdue/over-leased rows and prunes settled rows.
 *
 * Every route requires a per-machine credential. `to_machine` must accept `from_machine`
 * in `machine_relay_accept` (reusing the existing cross-machine trust matrix).
 */

import {
  requireMachinePrincipal,
  sha256Hex,
  MACHINE_ID_PATTERN,
} from "./credentials";
import { isMissingTable, readJson, parseRelayHeader, RELAY_SENDER_ID } from "./relay";
import { isValidTag } from "./tag-command";

export const TURN_EVENT_TTL_MS = 24 * 3600_000;
export const TURN_EVENT_LEASE_MS = 60_000;
export const TURN_EVENT_MAX_LEASES = 5;
export const TURN_EVENT_HANDOUT_LIMIT = 20;
export const TURN_EVENT_QUEUE_CAP = 500;
export const TURN_EVENT_RETENTION_MS = 7 * 24 * 3600_000;
export const TURN_EVENT_MAX_BODY_BYTES = 48 * 1024;
export const TURN_EVENT_MAX_ACK_ITEMS = 50;

const EVENT_ID_PATTERN = /^[^:\s]{1,128}$/;
const GSE_SESSION_ID_PATTERN = /^gse_[A-Za-z0-9_-]{8,128}$/;
const LAUNCH_ID_PATTERN = /^[^:\s]{1,128}$/;

export interface TurnEventPayload {
  event_id: string;
  to_machine: string;
  session_id: string;
  type: "turn.started" | "turn.ended";
  upstream_id: string;
  seq: number;
  at_ms: number;
  launch_id?: string | null;
  from_session?: string | null;
  tag?: string | null;
  directory?: string | null;
  title?: string | null;
  cwd?: string | null;
  native_id?: string | null;
  prompt_text?: string | null;
  final_text?: string | null;
  stop_reason?: string | null;
  honk_reason?: string | null;
  error?: string | null;
  usage?: Record<string, unknown> | null;
}

export interface TurnEventHandOut extends TurnEventPayload {
  item: "turn_event";
  from_machine: string;
  relayed_at: number;
}

function unavailable(): Response {
  return Response.json({ error: "turns_unavailable" }, { status: 503 });
}

function bad(detail: string): Response {
  return Response.json({ error: "invalid", detail }, { status: 400 });
}

async function tolerant(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (isMissingTable(err)) return unavailable();
    throw err;
  }
}

function optString(val: unknown, name: string, maxLen: number): string | null | Response {
  if (val === undefined || val === null) return null;
  if (typeof val !== "string") return bad(`${name} must be a string or null`);
  if (val.length > maxLen) return bad(`${name} exceeds ${maxLen} characters`);
  return val;
}

export function validateTurnEventBody(body: Record<string, unknown>): TurnEventPayload | Response {
  const { event_id, to_machine, session_id, type, upstream_id, seq, at_ms } = body;

  if (typeof event_id !== "string" || !EVENT_ID_PATTERN.test(event_id)) {
    return bad("event_id must be 1-128 characters with no ':' or whitespace");
  }
  if (typeof to_machine !== "string" || !MACHINE_ID_PATTERN.test(to_machine)) {
    return bad("to_machine must be a valid machine id");
  }
  if (typeof session_id !== "string" || !GSE_SESSION_ID_PATTERN.test(session_id)) {
    return bad("session_id must be a gse_ session id");
  }
  if (type !== "turn.started" && type !== "turn.ended") {
    return bad("type must be 'turn.started' or 'turn.ended'");
  }
  if (typeof upstream_id !== "string" || upstream_id.length === 0 || upstream_id.length > 128) {
    return bad("upstream_id must be 1-128 characters");
  }
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
    return bad("seq must be a non-negative integer");
  }
  if (typeof at_ms !== "number" || !Number.isFinite(at_ms) || at_ms <= 0) {
    return bad("at_ms must be a positive finite number");
  }

  const launch_id = optString(body.launch_id, "launch_id", 128);
  if (launch_id instanceof Response) return launch_id;
  if (launch_id !== null && !LAUNCH_ID_PATTERN.test(launch_id)) {
    return bad("launch_id must have no ':' or whitespace");
  }

  const from_session = optString(body.from_session, "from_session", 128);
  if (from_session instanceof Response) return from_session;
  if (from_session !== null && !RELAY_SENDER_ID.test(from_session)) {
    return bad("from_session must be a ses_ or gse_ session id");
  }

  const tag = optString(body.tag, "tag", 128);
  if (tag instanceof Response) return tag;
  if (tag !== null && !isValidTag(tag)) {
    return bad("tag must be a valid tag");
  }

  const directory = optString(body.directory, "directory", 512);
  if (directory instanceof Response) return directory;
  const title = optString(body.title, "title", 512);
  if (title instanceof Response) return title;
  const cwd = optString(body.cwd, "cwd", 512);
  if (cwd instanceof Response) return cwd;
  const native_id = optString(body.native_id, "native_id", 128);
  if (native_id instanceof Response) return native_id;
  const prompt_text = optString(body.prompt_text, "prompt_text", 20_000);
  if (prompt_text instanceof Response) return prompt_text;
  const final_text = optString(body.final_text, "final_text", 20_000);
  if (final_text instanceof Response) return final_text;
  const stop_reason = optString(body.stop_reason, "stop_reason", 128);
  if (stop_reason instanceof Response) return stop_reason;
  const honk_reason = optString(body.honk_reason, "honk_reason", 128);
  if (honk_reason instanceof Response) return honk_reason;
  const error = optString(body.error, "error", 4096);
  if (error instanceof Response) return error;

  let usage: Record<string, unknown> | null = null;
  if (body.usage !== undefined && body.usage !== null) {
    if (typeof body.usage !== "object" || Array.isArray(body.usage)) {
      return bad("usage must be an object or null");
    }
    usage = body.usage as Record<string, unknown>;
  }

  return {
    event_id,
    to_machine,
    session_id,
    type,
    upstream_id,
    seq,
    at_ms: Math.floor(at_ms),
    ...(launch_id !== null ? { launch_id } : {}),
    ...(from_session !== null ? { from_session } : {}),
    ...(tag !== null ? { tag } : {}),
    ...(directory !== null ? { directory } : {}),
    ...(title !== null ? { title } : {}),
    ...(cwd !== null ? { cwd } : {}),
    ...(native_id !== null ? { native_id } : {}),
    ...(prompt_text !== null ? { prompt_text } : {}),
    ...(final_text !== null ? { final_text } : {}),
    ...(stop_reason !== null ? { stop_reason } : {}),
    ...(honk_reason !== null ? { honk_reason } : {}),
    ...(error !== null ? { error } : {}),
    ...(usage !== null ? { usage } : {}),
  };
}

/** `POST /turns/relay` */
export async function handleTurnRelay(
  db: D1Database,
  env: Env,
  request: Request,
  now: number = Date.now(),
): Promise<Response> {
  const principal = await requireMachinePrincipal(request, env);
  if (principal instanceof Response) return principal;
  const caller = principal.machineId;

  const rawBody = await readJson(request);
  if (rawBody instanceof Response) return rawBody;
  if (rawBody === null) return bad("request body must be a JSON object");

  const parsed = validateTurnEventBody(rawBody);
  if (parsed instanceof Response) return parsed;

  if (parsed.to_machine === caller) {
    return Response.json({ error: "same_machine", detail: "cannot relay turn event to self" }, { status: 400 });
  }

  const bodyJson = JSON.stringify(parsed);
  const bodyBytes = new TextEncoder().encode(bodyJson).byteLength;
  if (bodyBytes > TURN_EVENT_MAX_BODY_BYTES) {
    return bad(`body exceeds ${TURN_EVENT_MAX_BODY_BYTES} bytes`);
  }
  const bodySha = await sha256Hex(bodyJson);

  return tolerant(async () => {
    const existing = await db
      .prepare("SELECT body_sha256, to_machine FROM remote_turn_events WHERE from_machine = ? AND event_id = ?")
      .bind(caller, parsed.event_id)
      .first<{ body_sha256: string; to_machine: string }>();
    if (existing) {
      if (existing.body_sha256 === bodySha && existing.to_machine === parsed.to_machine) {
        return Response.json({ ok: true, event_id: parsed.event_id, to_machine: parsed.to_machine, duplicate: true }, { status: 202 });
      }
      return Response.json({ error: "event_id_conflict" }, { status: 409 });
    }

    // Reuse machine_relay_accept as the cross-machine trust gate.
    const acceptRow = await db
      .prepare("SELECT accept_csv FROM machine_relay_accept WHERE machine_id = ?")
      .bind(parsed.to_machine)
      .first<{ accept_csv: string }>();
    const accepted = acceptRow ? acceptRow.accept_csv.split(",").filter(Boolean) : [];
    if (!accepted.includes(caller)) {
      return Response.json(
        { error: "not_accepted", detail: `${parsed.to_machine} does not accept relays from ${caller}` },
        { status: 403 },
      );
    }

    const queued = await db
      .prepare("SELECT COUNT(*) AS n FROM remote_turn_events WHERE to_machine = ? AND status IN ('queued', 'leased')")
      .bind(parsed.to_machine)
      .first<{ n: number }>();
    if ((queued?.n ?? 0) >= TURN_EVENT_QUEUE_CAP) {
      return Response.json({ error: "queue_full", detail: `turn event queue full for ${parsed.to_machine}` }, { status: 429 });
    }

    const expiresAt = now + TURN_EVENT_TTL_MS;
    await db
      .prepare(
        `INSERT INTO remote_turn_events (
           from_machine, event_id, to_machine, session_id,
           body_json, body_sha256, status, lease_count, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
      )
      .bind(caller, parsed.event_id, parsed.to_machine, parsed.session_id, bodyJson, bodySha, now, expiresAt)
      .run();

    return Response.json({ ok: true, event_id: parsed.event_id, to_machine: parsed.to_machine }, { status: 202 });
  });
}

/**
 * Leases up to TURN_EVENT_HANDOUT_LIMIT turn events for the polling machine when it
 * advertises `turns=1` in `X-Pigeon-Swarm-Relay`. Never throws.
 */
export async function handOutTurnEvents(
  db: D1Database,
  machineId: string,
  headerValue: string | null,
  now: number = Date.now(),
): Promise<TurnEventHandOut[]> {
  const header = parseRelayHeader(headerValue);
  if (!header || !header.turns) return [];

  try {
    const leaseCutoff = now - TURN_EVENT_LEASE_MS;
    const { results } = await db
      .prepare(
        `UPDATE remote_turn_events
         SET status = 'leased', leased_at = ?, lease_count = lease_count + 1
         WHERE rowid IN (
           SELECT rowid FROM remote_turn_events
           WHERE to_machine = ?
             AND status IN ('queued', 'leased')
             AND (status = 'queued' OR leased_at < ?)
             AND lease_count < ?
             AND expires_at > ?
           ORDER BY created_at ASC
           LIMIT ?
         )
         AND status IN ('queued', 'leased')
         AND (status = 'queued' OR leased_at < ?)
         RETURNING from_machine, event_id, body_json, created_at`,
      )
      .bind(
        now,
        machineId,
        leaseCutoff,
        TURN_EVENT_MAX_LEASES,
        now,
        TURN_EVENT_HANDOUT_LIMIT,
        leaseCutoff,
      )
      .all<{ from_machine: string; event_id: string; body_json: string; created_at: number }>();

    const out: TurnEventHandOut[] = [];
    for (const row of results) {
      try {
        const parsed = JSON.parse(row.body_json) as TurnEventPayload;
        out.push({
          ...parsed,
          item: "turn_event",
          from_machine: row.from_machine,
          event_id: row.event_id,
          relayed_at: row.created_at,
        });
      } catch {
        // Skip corrupt row
      }
    }
    return out;
  } catch (err) {
    if (!isMissingTable(err)) {
      console.error("[remote-turns] handout failed", {
        machineId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return [];
  }
}

/** `POST /turns/relay/ack` */
export async function handleTurnRelayAck(
  db: D1Database,
  env: Env,
  request: Request,
  now: number = Date.now(),
): Promise<Response> {
  const principal = await requireMachinePrincipal(request, env);
  if (principal instanceof Response) return principal;
  const caller = principal.machineId;

  const rawBody = await readJson(request);
  if (rawBody instanceof Response) return rawBody;
  if (rawBody === null) return bad("request body must be a JSON object");

  const items = rawBody.items;
  if (!Array.isArray(items) || items.length > TURN_EVENT_MAX_ACK_ITEMS) {
    return bad(`items must be an array of at most ${TURN_EVENT_MAX_ACK_ITEMS} entries`);
  }

  const valid: Array<{ fromMachine: string; eventId: string; status: "delivered" | "refused" }> = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) return bad("each ack item must be an object");
    const rec = item as Record<string, unknown>;
    if (typeof rec.from_machine !== "string" || !MACHINE_ID_PATTERN.test(rec.from_machine)) {
      return bad("ack item from_machine invalid");
    }
    if (typeof rec.event_id !== "string" || !EVENT_ID_PATTERN.test(rec.event_id)) {
      return bad("ack item event_id invalid");
    }
    if (rec.outcome !== "delivered" && rec.outcome !== "refused") {
      return bad("ack item outcome must be 'delivered' or 'refused'");
    }
    valid.push({ fromMachine: rec.from_machine, eventId: rec.event_id, status: rec.outcome });
  }

  return tolerant(async () => {
    let acked = 0;
    for (const v of valid) {
      const res = await db
        .prepare(
          `UPDATE remote_turn_events
           SET status = ?, settled_at = ?
           WHERE from_machine = ? AND event_id = ? AND to_machine = ? AND status IN ('queued', 'leased')`,
        )
        .bind(v.status, now, v.fromMachine, v.eventId, caller)
        .run();
      acked += res.meta?.changes ?? 0;
    }
    return Response.json({ ok: true, acked });
  });
}

/** Hourly cron: expire overdue or exhausted turn events and prune old settled rows. */
export async function runTurnEventsExpiry(
  db: D1Database,
  now: number = Date.now(),
): Promise<{ expired: number; pruned: number }> {
  try {
    const exp = await db
      .prepare(
        `UPDATE remote_turn_events
         SET status = 'expired', settled_at = ?
         WHERE status IN ('queued', 'leased')
           AND (expires_at <= ? OR (status = 'leased' AND lease_count >= ? AND leased_at < ?))`,
      )
      .bind(now, now, TURN_EVENT_MAX_LEASES, now - TURN_EVENT_LEASE_MS)
      .run();
    const pruned = await db
      .prepare(
        `DELETE FROM remote_turn_events
         WHERE status IN ('delivered', 'refused', 'expired') AND created_at < ?`,
      )
      .bind(now - TURN_EVENT_RETENTION_MS)
      .run();
    return { expired: exp.meta?.changes ?? 0, pruned: pruned.meta?.changes ?? 0 };
  } catch (err) {
    if (isMissingTable(err)) return { expired: 0, pruned: 0 };
    throw err;
  }
}
