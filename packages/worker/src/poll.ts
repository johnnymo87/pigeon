import { unauthorized } from "./auth";
import { authenticate, checkActsAs } from "./credentials";
import { pollNextCommand, ackCommand, touchMachine, LEASE_TIMEOUT_MS } from "./d1-ops";
import { LONG_POLL_MAX_TIMEOUT_MS } from "./machine-liveness";
import { transportForChat } from "./chat";
import {
  handOutRelayItems,
  syncRelayAccept,
  parseRelayHeader,
  isMissingTable,
  SWARM_RELAY_HEADER,
  RELAY_LEASE_MS,
  RELAY_MAX_LEASES,
  type HandOutItem,
} from "./relay";
import {
  handOutLaunchItems,
  syncLaunchAccept,
  LAUNCH_LEASE_MS,
  LAUNCH_MAX_LEASES,
  LAUNCH_RESULT_MAX_LEASES,
  type LaunchHandOut,
} from "./remote-launch";
import {
  handOutTurnEvents,
  TURN_EVENT_LEASE_MS,
  TURN_EVENT_MAX_LEASES,
  type TurnEventHandOut,
} from "./remote-turns";

/** Maximum `?timeout=` hold in seconds (clamped server-side). */
export const LONG_POLL_MAX_TIMEOUT_S = Math.floor(LONG_POLL_MAX_TIMEOUT_MS / 1000);

/** Interval between D1 checks while holding a long poll open. */
export const LONG_POLL_CHECK_INTERVAL_MS = 5_000;

export interface PollNextOptions {
  nowFn?: () => number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * The capability header a daemon sends to say what it can launch. Spelled
 * byte-exact here and in `packages/daemon/src/worker/backends.ts`, and pinned
 * by tests on both sides: a rename on one side alone must fail a suite, because
 * a gate that never matches looks exactly like a gate that always passes.
 */
export const BACKENDS_HEADER = "X-Pigeon-Backends";

/**
 * What a launch means when nothing says otherwise. Applies to an ordinary
 * `/launch` (no `--backend`).
 */
const DEFAULT_BACKEND = "goose";

/**
 * A refusal costs one chat send, and the daemon sleeps ~5s between polls,
 * so N queued unservable launches would otherwise take N*5s to drain while any
 * ordinary command created after them waits behind (`pollNextCommand` is
 * LIMIT 1, ORDER BY created_at). Draining a few per poll keeps a burst of
 * mistakes from stalling a machine's real work. Bounded because each iteration
 * is a subrequest and an unbounded loop would be a way to hang the handler.
 */
const MAX_REFUSALS_PER_POLL = 5;

/**
 * Which backends the polling daemon says it can serve.
 *
 * An ABSENT header means a daemon that predates the gate, which could only ever
 * launch opencode -- it cannot launch goose, so it is credited with nothing
 * servable. A PRESENT header is taken literally, including when it lists nothing
 * servable: the daemon's `none` sentinel lands here as a token that matches no
 * backend, which refuses everything without this function needing to know the
 * word exists.
 */
export function parseAdvertisedBackends(header: string | null): Set<string> {
  if (header === null) return new Set();
  return new Set(
    header
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter((token) => token !== ""),
  );
}

/**
 * Whether a failed chat send is worth retrying.
 *
 * This is what decides if a refusal may be acked. Acking after a send that
 * never arrived destroys the command silently -- the precise failure the gate
 * exists to prevent -- so a transient failure must leave the row leased and let
 * the 60s lease lapse into an ordinary retry. A PERMANENT failure must ack
 * anyway: a deleted topic or a blocked bot will not start working, and holding
 * the row buys 24h of retries nobody can see.
 */
function isPermanentSendFailure(res: { ok: false; kind: string; errorCode?: number }): boolean {
  // The chat or topic is gone. Retrying cannot conjure it back. A numeric (Telegram-era) command
  // chat has no transport at all: the refusal can never be delivered, so it is only logged.
  if (res.kind === "thread_not_found" || res.kind === "topic_not_modified" || res.kind === "no_transport") return true;
  // The provider asked us to slow down; that is the definition of transient.
  if (res.kind === "rate_limited") return false;
  // A missing errorCode does NOT mean the request failed to go out: a genuine
  // network failure THROWS out of the transport, past this function
  // entirely, and is turned into a 500 by the router -- which leaves the row
  // leased and retried, the outcome we want, reached by a different road. What
  // lands here without a code is an HTTP 200 carrying a body we could not
  // parse, i.e. the provider very likely DID deliver. Treating it as retryable
  // therefore risks a duplicate refusal rather than a lost one, which is the
  // side to err on and matches how the rest of this worker treats an
  // unparseable provider response.
  if (res.errorCode === undefined) return false;
  // A 4xx is the provider refusing on the merits and will refuse identically
  // forever; a 5xx is the provider being unwell, which may pass.
  return res.errorCode >= 400 && res.errorCode < 500;
}

function parseMetadata(metadataJson: string | null | undefined): Record<string, string | undefined> {
  if (!metadataJson) return {};
  try {
    const parsed = JSON.parse(metadataJson) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string | undefined>) : {};
  } catch {
    return {};
  }
}

function parseLongPollTimeoutMs(request: Request): number {
  const raw = new URL(request.url).searchParams.get("timeout");
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(Math.floor(parsed), LONG_POLL_MAX_TIMEOUT_S) * 1000;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface PendingWorkProbe {
  hasCmd: boolean;
  hasSwarm: boolean;
  hasLaunch: boolean;
  hasTurns: boolean;
}

/**
 * Build the single-query probe across all four poll tables (`commands`, `swarm_relay`,
 * `remote_launch`, `remote_turn_events`).
 *
 * Load-bearing query-plan invariants (pigeon-xpfl):
 * - Each subquery carries `status IN (...)` so SQLite uses the `(machine_id/to_machine, status,
 *   created_at)` handout index instead of scanning every settled (`acked`/`delivered`/`launched`)
 *   row for the machine.
 * - `+expires_at` (SQLite's unary-plus index barrier) prevents SQLite from choosing
 *   `idx_*_expiry (status, expires_at)`, which would scan other machines' held/queued rows
 *   (e.g. messages queued for a sleeping Mac) on every 5s probe.
 * - `remote_launch` launch + result share one `EXISTS` subquery (4 subqueries total, ~8 rows read
 *   per idle probe).
 */
export function buildPendingWorkProbeQuery(
  machineId: string,
  isMachine: boolean,
  relayHeader: string | null,
  now: number,
): { sql: string; binds: unknown[] } {
  const selects: string[] = [];
  const binds: unknown[] = [];

  selects.push(
    `EXISTS(
       SELECT 1 FROM commands
       WHERE machine_id = ?
         AND status IN ('pending', 'leased')
         AND (status = 'pending' OR leased_at < ?)
     ) AS has_cmd`,
  );
  binds.push(machineId, now - LEASE_TIMEOUT_MS);

  const header = isMachine ? parseRelayHeader(relayHeader) : null;

  if (header && (header.accept.length > 0 || header.failures)) {
    const placeholders = header.accept.map(() => "?").join(",");
    const messageClause =
      header.accept.length > 0 ? `(item_kind = 'message' AND from_machine IN (${placeholders}))` : "0";
    const failureClause = header.failures ? "item_kind = 'failure'" : "0";
    selects.push(
      `EXISTS(
         SELECT 1 FROM swarm_relay
         WHERE to_machine = ?
           AND status IN ('queued', 'leased')
           AND (status = 'queued' OR leased_at < ?)
           AND lease_count < ?
           AND +expires_at > ?
           AND (${messageClause} OR ${failureClause})
       ) AS has_swarm`,
    );
    binds.push(machineId, now - RELAY_LEASE_MS, RELAY_MAX_LEASES, now, ...header.accept);
  } else {
    selects.push("0 AS has_swarm");
  }

  const launchClauses: string[] = [];
  const launchBinds: unknown[] = [];
  if (header && header.launch.length > 0) {
    const placeholders = header.launch.map(() => "?").join(",");
    launchClauses.push(
      `(item_kind = 'launch' AND from_machine IN (${placeholders}) AND lease_count < ? AND +expires_at >= ?)`,
    );
    launchBinds.push(...header.launch, LAUNCH_MAX_LEASES, now + LAUNCH_LEASE_MS);
  }
  if (header && header.failures) {
    launchClauses.push(`(item_kind = 'result' AND lease_count < ? AND +expires_at > ?)`);
    launchBinds.push(LAUNCH_RESULT_MAX_LEASES, now);
  }
  if (launchClauses.length > 0) {
    selects.push(
      `EXISTS(
         SELECT 1 FROM remote_launch
         WHERE to_machine = ?
           AND status IN ('queued', 'leased')
           AND (status = 'queued' OR leased_at < ?)
           AND (${launchClauses.join(" OR ")})
       ) AS has_launch`,
    );
    binds.push(machineId, now - LAUNCH_LEASE_MS, ...launchBinds);
  } else {
    selects.push("0 AS has_launch");
  }

  if (header && header.turns) {
    selects.push(
      `EXISTS(
         SELECT 1 FROM remote_turn_events
         WHERE to_machine = ?
           AND status IN ('queued', 'leased')
           AND (status = 'queued' OR leased_at < ?)
           AND lease_count < ?
           AND +expires_at > ?
       ) AS has_turns`,
    );
    binds.push(machineId, now - TURN_EVENT_LEASE_MS, TURN_EVENT_MAX_LEASES, now);
  } else {
    selects.push("0 AS has_turns");
  }

  return { sql: `SELECT ${selects.join(", ")}`, binds };
}

/**
 * Single-query probe across all four poll tables (`commands`, `swarm_relay`, `remote_launch`,
 * `remote_turn_events`) so an idle 25s long poll uses ~1 D1 query per 5s check instead of 5,
 * keeping Worker CPU time well under the Free Plan 10ms limit (pigeon-xpfl).
 *
 * Falls back to all-true if any query error occurs (e.g. minimal test schemas or a relay fault).
 */
async function probePendingWork(
  db: D1Database,
  machineId: string,
  isMachine: boolean,
  relayHeader: string | null,
  now: number,
): Promise<PendingWorkProbe> {
  const { sql, binds } = buildPendingWorkProbeQuery(machineId, isMachine, relayHeader, now);

  try {
    const row = await db
      .prepare(sql)
      .bind(...binds)
      .first<{
        has_cmd: number;
        has_swarm: number;
        has_launch: number;
        has_turns: number;
      }>();
    return {
      hasCmd: Boolean(row?.has_cmd),
      hasSwarm: Boolean(row?.has_swarm),
      hasLaunch: Boolean(row?.has_launch),
      hasTurns: Boolean(row?.has_turns),
    };
  } catch (err) {
    if (!isMissingTable(err)) {
      console.error("[poll] probe failed; falling back to per-table checks", {
        machineId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { hasCmd: true, hasSwarm: isMachine, hasLaunch: isMachine, hasTurns: isMachine };
  }
}

/**
 * GET /machines/:id/next[?timeout=25]
 *
 * Poll for next pending command for a machine.
 * Returns 204 if no commands available.
 * Returns JSON command payload if a command is available.
 * Updates machine last_poll_at for online detection.
 *
 * With `?timeout=N` (clamped to LONG_POLL_MAX_TIMEOUT_S = 25s), holds the request open and
 * probes D1 every LONG_POLL_CHECK_INTERVAL_MS (5s) with a single `SELECT EXISTS(...)` query,
 * returning as soon as work arrives or the client disconnects (`request.signal`). Without
 * `?timeout=`, behaves identically to a single immediate check (backward compatible).
 *
 * With a machine credential and `X-Pigeon-Swarm-Relay`, also hands out cross-machine relay
 * items as `swarm: [...]`, remote launch items as `launches: [...]`, and remote turn events as
 * `turn_events: [...]` on whichever response the command step returns; a 204 then becomes
 * `200 {swarm?, launches?, turn_events?}` (pigeon-k0qn.5, relay.ts; pigeon-k0qn.17,
 * remote-launch.ts). A daemon that never sends the header never sees them.
 */
export async function handlePollNext(
  db: D1Database,
  env: Env,
  request: Request,
  machineId: string,
  opts?: PollNextOptions,
): Promise<Response> {
  const principal = await authenticate(request, env);
  if (!principal) {
    return unauthorized();
  }
  // Before touchMachine, deliberately (pigeon-k0qn.8): a refused poll must not keep the
  // machine looking online, or `/launch` would queue commands for a daemon that can never
  // collect them.
  const refused = checkActsAs(principal, env, machineId);
  if (refused) return refused;

  const nowFn = opts?.nowFn ?? Date.now;
  const sleepFn = opts?.sleepFn ?? sleepWithAbort;
  const timeoutMs = parseLongPollTimeoutMs(request);
  const relayHeader = request.headers.get(SWARM_RELAY_HEADER);
  const isMachine = principal.kind === "machine";

  // Setup runs ONCE per poll request (not per long-poll check iteration).
  await touchMachine(db, machineId);
  if (isMachine) {
    await syncRelayAccept(db, machineId, relayHeader);
    await syncLaunchAccept(db, machineId, relayHeader);
  }

  const deadline = nowFn() + timeoutMs;

  while (true) {
    if (request.signal?.aborted) {
      return new Response(null, { status: 204 });
    }

    const probe = await probePendingWork(db, machineId, isMachine, relayHeader, Date.now());
    if (probe.hasCmd || probe.hasSwarm || probe.hasLaunch || probe.hasTurns) {
      // Re-check abort right before leasing so we do not lease items for a disconnected client.
      if (request.signal?.aborted) {
        return new Response(null, { status: 204 });
      }

      const swarm: HandOutItem[] =
        isMachine && probe.hasSwarm
          ? await handOutRelayItems(db, machineId, relayHeader, Date.now(), { skipSync: true })
          : [];
      const launches: LaunchHandOut[] =
        isMachine && probe.hasLaunch
          ? await handOutLaunchItems(db, machineId, relayHeader, Date.now(), { skipSync: true })
          : [];
      const turnEvents: TurnEventHandOut[] =
        isMachine && probe.hasTurns
          ? await handOutTurnEvents(db, machineId, relayHeader)
          : [];

      if (swarm.length === 0 && launches.length === 0 && turnEvents.length === 0) {
        if (probe.hasCmd) {
          return nextCommand(db, env, request, machineId);
        }
        // Raced with another poll on relay/launch/turn items; continue waiting if time remains.
      } else {
        let response: Response;
        if (probe.hasCmd) {
          try {
            response = await nextCommand(db, env, request, machineId);
          } catch (err) {
            // The command stays leased and is retried after its lease, exactly as with the 500 this
            // would otherwise be; the relay and launch items must not ride that 500 into a 60s re-lease.
            console.error("[poll] command step failed; returning relay and launch items only", {
              machineId,
              error: err instanceof Error ? err.message : String(err),
            });
            response = new Response(null, { status: 204 });
          }
        } else {
          response = new Response(null, { status: 204 });
        }

        const extra: Record<string, unknown> = {};
        if (swarm.length > 0) extra.swarm = swarm;
        if (launches.length > 0) extra.launches = launches;
        if (turnEvents.length > 0) extra.turn_events = turnEvents;

        if (response.status === 204) return Response.json(extra);
        const body = (await response.json()) as Record<string, unknown>;
        return Response.json({ ...body, ...extra }, { status: response.status });
      }
    }

    const remaining = deadline - nowFn();
    if (remaining <= 0) {
      return new Response(null, { status: 204 });
    }
    await sleepFn(Math.min(LONG_POLL_CHECK_INTERVAL_MS, remaining), request.signal);
  }
}

/** The command half of the poll: today's behaviour, unchanged. */
async function nextCommand(
  db: D1Database,
  env: Env,
  request: Request,
  machineId: string,
): Promise<Response> {
  const rawHeader = request.headers.get(BACKENDS_HEADER);
  const advertised = parseAdvertisedBackends(rawHeader);

  // Refuse up to a few unservable commands per poll rather than one, so a burst
  // of them cannot hold up the ordinary commands queued behind.
  for (let attempt = 0; attempt < MAX_REFUSALS_PER_POLL; attempt++) {
    const result = await pollNextCommand(db, machineId);
    if (!result) {
      return new Response(null, { status: 204 });
    }

    // Only a launch chooses a backend; everything else targets a session that
    // already exists and is routed by the backend recorded on that session.
    if (result.commandType !== "launch") {
      return Response.json(buildCommandBody(result));
    }

    // Corrupt metadata_json parses to {} and therefore lands here as the
    // default, i.e. a corrupt row launches goose rather than being refused.
    // Accepted knowingly: the column is only writable by a holder of the API
    // key, and the alternative -- refusing on unparseable metadata -- would
    // turn a storage glitch into a dead command.
    // Lowercased to match how the advertised set is normalised. Without this a
    // writer storing `Goose` would be refused by a daemon advertising `goose`,
    // and the two sides would disagree over nothing but case.
    const required = (parseMetadata(result.metadataJson).backend ?? DEFAULT_BACKEND).trim().toLowerCase();
    if (advertised.has(required)) {
      const body = buildCommandBody(result);
      // Always tell the daemon which backend passed the gate (every daemon that
      // passes sent X-Pigeon-Backends and therefore understands `body.backend`,
      // since pre-gate daemons advertise nothing). Otherwise a daemon whose
      // local default is still opencode would pass a goose gate and launch
      // opencode.
      body.backend = required;
      return Response.json(body);
    }

    const acked = await refuseUnservableLaunch(db, env, {
      commandId: result.commandId,
      chatId: result.chatId,
      messageThreadId: result.messageThreadId,
      machineId,
      required,
      advertised,
      headerPresent: rawHeader !== null,
    });

    // The refusal could not be delivered for a reason that may pass. Leave the
    // row leased and stop: the lease lapses in 60s and the whole refusal is
    // retried.
    //
    // Stopping rather than continuing is a weak preference, not a guarantee of
    // ordering -- the next poll 5s later will skip this still-leased row and
    // refuse the ones behind it anyway. It buys only that we do not pile up
    // further sends in the same poll while the provider is visibly unhappy.
    if (!acked) {
      return new Response(null, { status: 204 });
    }
  }

  return new Response(null, { status: 204 });
}

/**
 * Tells the human their launch cannot be served here, and reports whether the
 * command may now be acked.
 *
 * Returns false when the send failed in a way that might succeed later, which
 * the caller must treat as "leave it leased" -- acking an undelivered refusal
 * destroys the command silently, and silent destruction is the whole reason
 * this gate exists.
 */
async function refuseUnservableLaunch(
  db: D1Database,
  env: Env,
  info: {
    commandId: string;
    chatId: string;
    messageThreadId?: number | null;
    machineId: string;
    required: string;
    advertised: Set<string>;
    headerPresent: boolean;
  },
): Promise<boolean> {
  // The two causes need different instructions, and guessing wrong sends the
  // human to edit a config file on a daemon that is simply too old, or to
  // upgrade a daemon whose config is merely missing a variable.
  const diagnosis = info.headerPresent
    ? `${info.machineId} does not have the ${info.required} backend configured.`
    : `${info.machineId} is running a daemon that predates backend selection, so it cannot launch ${info.required}. Update it.`;

  const text = [
    `Cannot launch ${info.required} on ${info.machineId}.`,
    "",
    diagnosis,
    `That daemon offers: ${[...info.advertised].join(", ") || "nothing"}.`,
    "",
    "The command was dropped; nothing was started. Re-send it once the machine can serve that backend.",
  ].join("\n");

  const chat = transportForChat(info.chatId, { env, db });
  const res = await chat.sendMessage({
    chatId: info.chatId,
    text,
    messageThreadId: info.messageThreadId ?? undefined,
  });

  if (!res.ok && !isPermanentSendFailure(res)) {
    console.error("[poll] refusal send failed, leaving command leased for retry", {
      commandId: info.commandId,
      machineId: info.machineId,
      required: info.required,
      kind: res.kind,
      ...(res.kind === "rate_limited" ? { retryAfter: res.retryAfter } : {}),
    });
    return false;
  }

  // A refused row and a served row both end up `acked`, so without this line
  // the gate is invisible in production: there is no way to tell a machine
  // refusing every goose launch from one nobody is asking.
  console.error("[poll] refused launch: daemon cannot serve backend", {
    commandId: info.commandId,
    machineId: info.machineId,
    required: info.required,
    advertised: [...info.advertised],
    headerPresent: info.headerPresent,
    delivered: res.ok,
  });

  await ackCommand(db, info.commandId);
  return true;
}

function buildCommandBody(result: Awaited<ReturnType<typeof pollNextCommand>> & object): Record<string, unknown> {
  // Shape the response based on command type
  const body: Record<string, unknown> = {
    commandId: result.commandId,
    commandType: result.commandType,
    chatId: result.chatId,
    messageThreadId: result.messageThreadId,
  };

  if (result.commandType === "launch") {
    body.directory = result.directory;
    body.prompt = result.command;
    // The optional /launch --tag travels in metadata_json; the command column is
    // the prompt. Left undefined when absent (the ordinary untagged launch, and
    // also corrupt metadata, which parseMetadata turns into {}) — an empty
    // string would fail the daemon's tag validator and put a spurious
    // "Tag not applied" line on every launch.
    const meta = parseMetadata(result.metadataJson);
    const tag = meta.tag;
    if (tag) body.tag = tag;
    // Tag inheritance candidate (the /launch's topic or swipe-reply session).
    // Omitted when absent so an ordinary launch's wire shape is unchanged; an
    // old daemon ignores it and the new session simply stays on auto:.
    if (meta.inheritFromSessionId) body.inheritFromSessionId = meta.inheritFromSessionId;
    // `/launch --model`. Omitted when absent, like the fields above. An old
    // daemon ignores it and launches on its default model, which is why
    // daemons deploy before the worker for this field.
    if (meta.model) body.model = meta.model;
  } else if (result.commandType === "kill") {
    body.sessionId = result.sessionId;
  } else if (result.commandType === "interrupt") {
    body.sessionId = result.sessionId;
  } else if (result.commandType === "compact") {
    body.sessionId = result.sessionId;
  } else if (result.commandType === "mcp_list" || result.commandType === "model_list") {
    body.sessionId = result.sessionId;
  } else if (result.commandType === "mcp_enable" || result.commandType === "mcp_disable") {
    body.sessionId = result.sessionId;
    body.serverName = result.command; // server name stored in command column
  } else if (result.commandType === "model_set") {
    body.sessionId = result.sessionId;
    body.model = result.command; // model code stored in command column
  } else if (result.commandType === "tag_top" || result.commandType === "tag_list") {
    body.sessionId = result.sessionId;
  } else if (result.commandType === "tag_set" || result.commandType === "tag_set_dir") {
    // sessionId is the CONTEXT session (routing + unread badge). What is being
    // tagged travels in metadata_json, because for tag_set it may be a different
    // session entirely -- that is the whole point of the backlog view.
    body.sessionId = result.sessionId;
    body.tag = result.command; // tag stored in command column
    const meta = parseMetadata(result.metadataJson);
    if (result.commandType === "tag_set") {
      // No fallback to result.sessionId. Absent metadata means we do not know
      // what to tag, and defaulting to the context session would silently tag
      // the WRONG session; leaving it undefined makes the daemon's validator
      // reject it out loud.
      body.targetSessionId = meta.targetSessionId;
    } else {
      body.pattern = meta.pattern;
    }
  } else if (result.commandType === "quote") {
    body.sessionId = result.sessionId;
    body.command = result.command;
    if (result.metadataJson) {
      try {
        body.metadata = JSON.parse(result.metadataJson);
      } catch {
        // Ignore malformed metadata JSON
      }
    }
  } else {
    // "execute" -- regular command
    body.sessionId = result.sessionId;
    body.command = result.command;
    if (result.mediaJson) {
      try {
        body.media = JSON.parse(result.mediaJson);
      } catch {
        // Ignore malformed media JSON
      }
    }
    if (result.metadataJson) {
      try {
        body.metadata = JSON.parse(result.metadataJson);
      } catch {
        // Ignore malformed metadata JSON
      }
    }
  }

  return body;
}

/**
 * POST /commands/:id/ack
 *
 * Acknowledge a command (mark as done).
 * Returns 404 if command not found.
 */
export async function handleAckCommand(
  db: D1Database,
  env: Env,
  request: Request,
  commandId: string,
): Promise<Response> {
  const principal = await authenticate(request, env);
  if (!principal) {
    return unauthorized();
  }

  if (principal.kind === "shared") {
    // Only consult the owner when the shared key has been retired for some machine, so the
    // common path stays one statement.
    if ((env.SHARED_KEY_REFUSED_MACHINES ?? "").trim()) {
      const row = await db
        .prepare("SELECT machine_id FROM commands WHERE command_id = ?")
        .bind(commandId)
        .first<{ machine_id: string }>();
      const refused = row ? checkActsAs(principal, env, row.machine_id) : null;
      if (refused) return refused;
    }
  } else {
    // Ownership is checked in the UPDATE itself, so there is no read-then-write window.
    const found = await ackCommand(db, commandId, Date.now(), principal.machineId);
    if (found) return Response.json({ ok: true });
    const row = await db
      .prepare("SELECT machine_id FROM commands WHERE command_id = ?")
      .bind(commandId)
      .first<{ machine_id: string }>();
    if (row && row.machine_id !== principal.machineId) {
      return checkActsAs(principal, env, row.machine_id)!;
    }
    return Response.json({ error: "Command not found" }, { status: 404 });
  }

  const found = await ackCommand(db, commandId);
  if (!found) {
    return Response.json({ error: "Command not found" }, { status: 404 });
  }

  return Response.json({ ok: true });
}
