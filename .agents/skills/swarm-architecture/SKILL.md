---
name: swarm-architecture
description: Use when you need to understand the swarm IPC subsystem — tables, routes, the per-target arbiter, locality, the cross-machine relay through the worker, the session→directory registry, and the wire envelope — before changing it
---

# Swarm IPC Architecture

## When To Use

Use this before changing the swarm tables, routes, arbiter scheduling, envelope shape, or session-directory resolution.

## Why It Exists

OpenCode serve's `POST /session/<id>/prompt_async` has a race: concurrent requests targeting the same session from **different** `x-opencode-directory` headers bypass the per-session busy guard, producing parallel LLM turns and 400 "does not support assistant message prefill" from Anthropic. This bit us when a swarm of 5 sessions tried to message each other directly.

The swarm subsystem fixes the race **architecturally** by making the daemon the single writer to opencode serve for cross-session messages: every `swarm_send` call POSTs to the daemon, the daemon persists durably, and a per-target arbiter ensures at most one `prompt_async` is in flight per target session at any time.

It also gives us durable delivery, retry with backoff, replay via inbox, and an in-transcript `<swarm_message>` envelope that lets receiving agents distinguish swarm traffic from user prompts.

## Where The Code Lives

| File | Role |
|---|---|
| `packages/daemon/src/storage/swarm-schema.ts` | `initSwarmSchema(db)` — `swarm_messages` table + 3 indexes |
| `packages/daemon/src/storage/swarm-repo.ts` | `SwarmRepository` — typed accessor; constructed inside `openStorageDb()` and exposed as `storage.swarm` |
| `packages/daemon/src/swarm/envelope.ts` | `renderEnvelope({fields}, payload)` — produces the `<swarm_message>` XML the LLM sees |
| `packages/daemon/src/swarm/registry.ts` | `SessionDirectoryRegistry` — caches `sessionId → directory` (5min TTL) |
| `packages/daemon/src/swarm/arbiter.ts` | `SwarmArbiter` — per-target queue with at-most-one in-flight delivery and retry/backoff |
| `packages/daemon/src/swarm/chat-notice.ts` | `enqueueSwarmChatNotice()` — helper enqueuing a best-effort chat (Slack channel) outbox notice |
| `packages/daemon/src/swarm/bank-or-insert.ts` | `bankOrInsertSwarmMessage()` — routes swarm inserts to either `pull_inbox` (for opted-in pull sessions) or `swarm_messages` (arbiter delivery) |
| `packages/daemon/src/app.ts` | `POST /swarm/send`, `POST /swarm/schedule`, `GET /swarm/inbox` route blocks (flat `if`-style, mirrors existing routes) |
| `packages/daemon/src/index.ts` | Boots arbiter conditionally on `opencodeClient && config.opencodeUrl` |
| `packages/opencode-plugin/src/swarm-tool.ts` | `swarmRead()` helper + `createSwarmReadTool()` factory |
| `packages/daemon/src/routing/locality.ts` | `makeLocalityResolver` — tri-state local / remote / unknown, read-only (see Arbiter → Locality) |
| `packages/daemon/src/worker/relay-client.ts` | `RelayClient` — `POST /swarm/relay`, `/ack`, `/fail` to the worker; classifies answers by code; `relayPollHeader()` |
| `packages/daemon/src/swarm/relay-receiver.ts` | `processRelayItems()` — validates, inserts and acks relay items from a poll; accepts failure items for rows this machine relayed |
| `packages/daemon/src/swarm/relay-notice.ts` | `formatRelayFailureNotice()` / `formatRelayRefusalReason()` — sender-facing text rendered from a reason code only |
| `packages/daemon/src/swarm/relay-fail-sender.ts` | `RelayFailSender` — reports late failures of relayed-in rows to the worker's `/swarm/relay/fail` (5s loop, backoff) |
| `packages/daemon/src/storage/relay-inbound-repo.ts` | `swarm_relay_inbound` — "this `msg_id` arrived by relay" (hop rule, late-failure diversion, envelope `from_machine`) |
| `packages/daemon/src/storage/remote-launch-repo.ts` | `initRemoteLaunchSchema`, `RemoteLaunchRepository` — typed accessors for `remote_launch_inbound`, `remote_launch_outbound`, `remote_launch_results_seen` |
| `packages/daemon/src/worker/remote-launch-client.ts` | `RemoteLaunchClient` — `POST /launch/relay` and `POST /launch/relay/ack` to the worker |
| `packages/daemon/src/swarm/remote-launch-receiver.ts` | `processLaunchItems`, `retryLaunchAcks` — executes remote launches on B, acks outcome |
| `packages/daemon/src/swarm/remote-launch-requester.ts` | `RemoteLaunchRequester` — handles `POST /swarm/launch`, retries, deadlines, formats results |
| `packages/daemon/src/swarm/remote-launch-poll.ts` | `handleLaunchItems` — dispatches `launch_result` and `launch` poll items |
| `packages/opencode-plugin/src/swarm-launch-tool.ts` | `swarm_launch` tool — launches a fresh session on another machine |
| `packages/worker/src/remote-launch.ts` | Worker side: `remote_launch` / `machine_launch_accept` tables, `/launch/relay` and `/ack` routes, poll hand-out, expiry |
| `packages/worker/src/relay.ts` | Worker side: `swarm_relay` / `machine_relay_accept` tables, relay/ack/fail routes, poll hand-out, hourly expiry. **Source of truth for the wire shapes** |
| `packages/worker/src/remote-sessions.ts` | `GET /sessions/remote` for `swarm_list remote: true` |
| `packages/opencode-plugin/src/swarm-list-tool.ts` | `swarm_list`, including `remote: true` (daemon `GET /swarm/remote-sessions`) |

## Storage Schema

`swarm_messages` (in pigeon-daemon SQLite, same DB as outbox/sessions):

| Column | Type | Notes |
|---|---|---|
| `msg_id` | TEXT PRIMARY KEY | `msg_<base36-ts>_<uuid8>` from `makeMsgId()` in `app.ts`, or caller-supplied via `--msg-id` for idempotency |
| `from_session` | TEXT NOT NULL | sender's opencode session id |
| `to_session` | TEXT | direct-target id (mutually exclusive with `channel`) |
| `channel` | TEXT | broadcast channel name (mutually exclusive with `to_session`) |
| `kind` | TEXT NOT NULL | `chat`, `task.assign`, `status.update`, `clarification.{request,reply}`, `artifact.handoff` |
| `priority` | TEXT NOT NULL DEFAULT `'normal'` | `urgent` / `normal` / `low` |
| `reply_to` | TEXT | quotes a previous `msg_id` for threading |
| `payload` | TEXT NOT NULL | the actual message body |
| `state` | TEXT NOT NULL DEFAULT `'queued'` | `queued` → `handed_off` (terminal) or `failed` (terminal after MAX_ATTEMPTS) |
| `attempts` | INTEGER NOT NULL DEFAULT 0 | incremented on each retry |
| `next_retry_at` | INTEGER | unix-ms; `NULL` once terminal |
| `created_at` | INTEGER NOT NULL | first POST time |
| `updated_at` | INTEGER NOT NULL | bumped on every state transition |
| `handed_off_at` | INTEGER | unix-ms when `prompt_async` returned 2xx |

Indexes:
- `idx_swarm_target_state` on `(to_session, state, next_retry_at, created_at)` — what the arbiter scans
- `idx_swarm_inbox` on `(to_session, state, msg_id)` — what `GET /swarm/inbox` scans
- `idx_swarm_channel` on `(channel, state, created_at)` — for broadcast (v0.5)

`channel` is reserved for broadcast and **not used by MVP** (`POST /swarm/send` accepts it but no fanout is implemented yet).

## Wire Envelope

`renderEnvelope` produces this exact shape, which the LLM reads in the next user turn of the target session:

```xml
<swarm_message v="1" kind="task.assign"
               from="ses_abc..." to="ses_def..."
               msg_id="msg_..." priority="normal"
               reply_to="msg_xyz...">
The actual payload here.
</swarm_message>
```

Attributes:
- `v="1"` — schema version. Bump on breaking changes; receivers should fail loudly on unknown versions.
- `kind`, `from`, `to`, `msg_id`, `priority` — always present.
- `channel` — present instead of `to` when message originated as a broadcast (v0.5).
- `reply_to` — only present when set.
- `scheduled_for` / `delivered_late_ms` / `ref` — scheduled rows only.
- `from_machine` — only on a row that arrived by cross-machine relay (from `swarm_relay_inbound`). `from` is then a session on that machine. A reply to it is itself a cross-machine send, so it works only if *this* machine relays (`PIGEON_SWARM_RELAY_SEND=1`) and the sender's machine accepts from this one.

The payload is XML-escaped for `&`, `<`, `>` (see `envelope.ts` for the exact encoder).

### Message-economy footer

Every message whose `to` is **not** the sender gets `ECONOMY_FOOTER` appended
*after* the close tag, separated by a blank line:

```
</swarm_message>

[pigeon] Message economy — the unit of cost is the message, not the word. ...
```

Two invariants, both load-bearing:

- **Outside the envelope, never inside.** The body between the tags stays
  exactly the sender's payload, so a receiver reading "everything between the
  tags" never attributes daemon prose to the sender.
- **Self-addressed messages are exempt** (`to === from`, i.e. the scheduled
  self-wake). There is no back-and-forth to deter, and the tokens would be
  spent on every wake forever. Note a *scheduled* message aimed at **another**
  session still gets the footer — scheduling does not make a peer message free.

## Routes

### `POST /swarm/send`

Request body (JSON):

```json
{
  "from": "ses_abc...",
  "to": "ses_def...",
  "kind": "chat",
  "priority": "normal",
  "payload": "the actual message",
  "reply_to": "msg_xyz...",
  "msg_id": "caller-supplied-id"
}
```

- Either `to` OR `channel` is required, not both.
- `from` and `payload` are required.
- `kind` defaults to `chat`, `priority` defaults to `normal`.
- `msg_id` is the idempotency key; if omitted the daemon generates one.

Response: HTTP 202 `{ "accepted": true, "msg_id": "msg_..." }` immediately. The daemon writes the row in `state='queued'`; the arbiter dispatches asynchronously.

Validation errors return 400 with `{ "error": "..." }`.

#### Swarm Banking for Pull Sessions

When `to` is a registered pull session (`backend_kind === "goose-pull"`) whose `pull_sources` includes `"swarm"`:

- The message is banked into `pull_inbox` (`source: "swarm"`, `sender_id = from`, along with `kind` and `reply_to`) rather than inserted into `swarm_messages`.
- The background `SwarmArbiter` is bypassed entirely — no `prompt_async` attempts, no delivery race.
- Response: HTTP 202 `{ "accepted": true, "msg_id": "msg_...", "banked": true }`. (Non-banked sends omit `banked`).
- Payload limit: payloads exceeding 4000 Unicode code points (`[...payload].length > 4000`) are refused with HTTP 413 `{ "error": "payload exceeds maximum length of 4000 characters (...)" }` at send time. Pull clients cannot take larger prompts; refusing at send time alerts the sender immediately.
- Non-opted-in pull sessions: sends to pull sessions that have not opted into `"swarm"` still enter `swarm_messages`, fail arbiter delivery (~10 attempts with `TargetUnavailableError`), and result in a loud `delivery.failed` message back to the sender. This keeps behavior intact for pull clients that only accept human-reply (`chat-reply`, formerly `telegram-reply`) rows.
- Banking failed delivery notices: when delivery to any target fails and the original sender was itself an opted-in pull session, its `delivery.failed` notice is also banked in `pull_inbox`.

### `POST /swarm/schedule`

Request body (JSON):

```json
{
  "from": "ses_abc...",
  "to": "ses_def...",
  "payload": "wake message",
  "at": "2026-10-07T12:00:00Z",
  "after": "1h",
  "kind": "chat",
  "priority": "normal",
  "reply_to": "msg_xyz...",
  "msg_id": "caller-supplied-id",
  "expires_in": "6h",
  "ref": "task-pointer"
}
```

- Exactly one of `at` or `after` is required (`at` requires full RFC3339 timestamp with UTC offset or 'Z').
- Refused for pull sessions: returns HTTP 409 `{ "error": "scheduled messages cannot be banked for a pull session" }` if `to` is an opted-in pull session. A pull session has no delivery clock to honour `deliver_at`, and moving scheduling onto the recipient was rejected.
- Response: HTTP 202 `{ "accepted": true, "msg_id": "msg_...", "deliver_at": ... }`.

### `POST /swarm/launch`

Request body (JSON):

```json
{
  "launch_id": "rl_...",
  "from": "ses_...",
  "machine": "devbox",
  "directory": "~/projects/pigeon",
  "prompt": "run the upgrade",
  "tag": "launch-tag"
}
```

- Handled by `RemoteLaunchRequester` (daemon A). Gated on `PIGEON_REMOTE_LAUNCH_SEND=1` (returns 403 `launch_send_disabled` if unset; 503 `no_worker` if worker client is not configured).
- `launch_id`, `from`, `machine`, `directory`, `prompt` are required (`from` is `ses_` or `gse_`; a `gse_` requester must have a local goose row, is registered with the worker before request and granted remote reachability on accept, and tag inheritance maps via `goose:<native>` or coordinator program). `tag` is optional (explicit tag overrides).
- Validates parameters, inserts an outbound record into SQLite `remote_launch_outbound` with state `sending` before calling the worker, and relays to worker `POST /launch/relay`.
- Response: HTTP 202 `{ "launch_id": "rl_...", "status": "accepted", "to_machine": "..." }` or `{ "launch_id": "rl_...", "status": "pending" }` (if worker returned a transient error or timed out). Known refusals return the worker's status and error code inline.

### `GET /swarm/inbox?session=<id>[&since=<msg_id>]`

Returns only messages with `state='handed_off'` (i.e. successfully delivered to the target's transcript). Use `since` as a cursor — only messages with `msg_id > since` are returned. Ordered by `msg_id` (which is monotonically time-sortable because of the base36 timestamp prefix).

Response shape:

```json
{
  "messages": [
    {
      "msg_id": "msg_...",
      "from": "ses_...",
      "to": "ses_...",
      "channel": null,
      "kind": "chat",
      "priority": "normal",
      "reply_to": null,
      "payload": "...",
      "created_at": 1776825743119,
      "handed_off_at": 1776825743596
    }
  ]
}
```

The inbox does **not** return `queued` or `failed` messages — it's an inbox, not a queue inspector. To see queued/failed messages, query the `swarm_messages` table directly via `sqlite3` (see `swarm-operations` skill).

## Arbiter

`SwarmArbiter` (`packages/daemon/src/swarm/arbiter.ts`):

- **Tick interval**: 500ms (configured in `index.ts`: `swarmArbiter.start(500)`).
- **Per-tick algorithm** (`processOnce`):
  1. `storage.swarm.listTargetsWithReady(now)` — find every distinct target with at least one `queued` message whose `next_retry_at <= now`.
  2. For each target in parallel: `drainTarget(target)`.
- **`drainTarget`** uses an in-process `Map<target, Promise>` to ensure at most one in-flight `prompt_async` per target. Concurrent calls collapse onto the same promise.
- **`drainTargetInner`** loops: pull one ready msg, **decide locality** (below), resolve directory via the registry, render envelope, `opencodeClient.sendPrompt(target, directory, prompt)`. On success: `markHandedOff`. On failure: `markRetry` with backoff (or `markFailed` after `MAX_ATTEMPTS=10`). Failure stops the inner loop for this target until the next tick (so a stuck target doesn't burn CPU).

**Locality (`pigeon-k0qn.2`)** — `routing/locality.ts`, injected as `localityOf`, runs before `clientForSession`:

| Target | Verdict |
|---|---|
| has a local `sessions` row | local |
| `gse_…` with no row | remote (never probed: an opencode serve answers 500 for `gse_`) |
| serve `GET /session/<id>` → 200 (any base: route, `OPENCODE_URL`, `PIGEON_SERVE_ENDPOINTS`) | local (subagents, not-yet-registered sessions) |
| no 200 anywhere, at least one 404 | remote (all serves on a machine read one `opencode.db`, pinned by `OPENCODE_DB` + `OPENCODE_DISABLE_CHANNEL_DB`; requiring every base keeps one stray serve from failing a local session) |
| anything else on every base | unknown |

- **remote, relay on** (`PIGEON_SWARM_RELAY_SEND=1`, a `ses_` or `gse_` sender, a target the worker's validator accepts, and the row did not itself arrive by relay) → relayed through the worker; see "Cross-Machine Relay" below.
- **remote, otherwise** → `RemoteTargetError` (a `PermanentDeliveryError`): failed on the first attempt, `delivery.failed` to the sender (`formatRemoteFailureNotice`: NOT received, do not resend via swarm), `wake-permanent` alert for wakes. The reason names the owning machine from the worker's `GET /sessions/:id/owner` when it answers within `OWNER_LOOKUP_TIMEOUT_MS` (2s); otherwise it just says "not on this machine". If the worker names *this* machine, the text says "not found here, probably deleted" instead of claiming a remote owner.
- **unknown** → `TargetUnavailableError` (outage class: retried; never a remote verdict).
- Must precede `clientForSession`: for an id with no local row that path reaches `ensureRouted`, which writes a `session_assignment` + lease (the general unknown-id case is `pigeon-8dhq`).
- Not cached; re-evaluated every attempt.

## Cross-Machine Relay (pigeon-k0qn Phase 2)

The machines cannot reach each other (every daemon binds loopback; there is no network link between all pairs), but every daemon already polls the worker. So the worker is the rendezvous. Contract: `docs/plans/2026-10-20-cross-machine-swarm-design.md` §3. Decisions it left open: `2026-10-22-worker-relay.md` (worker) and `2026-10-24-daemon-relay.md` (daemon). Wire shapes: `packages/worker/src/relay.ts`.

**Both halves are off by default, independently, per machine:**

| Env var (pigeon-daemon service) | Effect | Default |
|---|---|---|
| `PIGEON_SWARM_RELAY_SEND=1` | A remote target is relayed instead of failed | unset: the relay-off failure above |
| `PIGEON_SWARM_RELAY_ACCEPT_FROM=<machine,…>` | Accept relayed messages from these machines (this machine's own id is dropped) | empty: receive nothing |

The daemon logs `[relay] accept_from=<list|(none)> send=<on|off>` at boot only when at least one flag is set. Since `pigeon-k0qn.11` (2026-10-29) cloudbox, devbox and macbook, and since 2026-12-30 gamebox, each set both, accepting from the other three. Prerequisites for any pair, including a machine added later (enable receive side first):

- Both machines poll with a **per-machine worker key** (`pgk_…`). The relay routes answer the shared `CCR_API_KEY` with 401, and the poll hand-out and accept-set write run only for a machine principal.
- The receiver is listed in the worker's `SHARED_KEY_REFUSED_MACHINES`. Until it is, a shared-key holder could re-register its sessions and collect their relays, so the worker answers `403 receiver_not_retired`.
- The worker's D1 has the `swarm_relay` and `machine_relay_accept` tables. Without them, the routes answer `503 relay_unavailable` and the poll omits `swarm`.

### Ownership routes it

The worker sends a relay to the machine in D1 `sessions.machine_id` for the target. Every main session registers at `/session-start`, quiet ones included. The daemon reaper re-registers each live, unpinned session once the reaper's own record of its last refresh is 20h old: at most 100 per hourly cycle. That record is in memory, so every daemon restart refreshes everything again. If that refresh hears `409 owned_by_other_machine`, the reaper raises a plain alert, once per session per daemon lifetime. Subagents never register, so a relay to one answers `404 unknown_session`.

### Send side (arbiter)

On a `remote` verdict with relay on, `relayRow` POSTs `{msg_id, from, to, kind, priority, reply_to, payload, deliver_at, expires_at, ref, from_label}` to `POST /swarm/relay`. A scheduled row is relayed at its `deliver_at`, because the arbiter only picks it up then. When the sender is a `gse_` session, the arbiter registers it with the worker before relaying (so `notify: false` mailbox-only sessions become routable by the worker) and records `swarm` + legacy `swarm-remote` once the relay is accepted. The answer is classified **by error code, never by status alone**: 403 and 409 each carry both kinds, and an unknown code from a newer worker is safer retried than made permanent.

| Worker answer | Treatment |
|---|---|
| `202` (incl. `duplicate: true`) | `markRelayed`: `handed_off` + `verified_at` + `verify_family='relayed'` in one statement. The watchdog never examines it |
| `404 unknown_session` | permanent. An id shaped like a truncation gets the incomplete-id notice instead |
| `409 same_machine`, `403 sender_not_yours`, `400 invalid` | permanent, plus a loud `[swarm-arbiter] relay refused (<code>)` line: two of our own views disagree |
| `403 receiver_not_retired`, `403 not_accepted`, `409 msg_id_conflict`, `410 expired` | permanent |
| `503 target_offline` (owner silent > 7 days), `429 queue_full`, `503 relay_unavailable`, other 5xx, transport, `401` | `TargetUnavailableError`: the normal retry and attempt budget apply |

Permanent answers become a `RelayRefusedError` and a `delivery.failed` worded by `formatRelayRefusalReason`. A wake or scheduled row also raises a `wake-permanent` alert. A cancel that lands during the POST loses: the row is stamped relayed from `cancelled`.

**What `handed_off` means on the sender changes.** For a relayed row it means *the worker stored it*, not that the target saw it. It is verified at handoff, so a rolled-back daemon never examines it, and a transcript check against a remote id, which would 404 and wrongly say "safe to resend", never runs. The sender learns of a later failure only through a failure item.

**Never relayed:** a row with a `swarm_relay_inbound` record (the **hop rule**: it fails with the Phase 1 remote failure, which is routed back to its original sender as below). Nor a `pigeon` sender (daemon notices), nor a target the worker's validator would reject (`ses_`/`gse_` plus at least 8 id characters). All of these keep the Phase 1 failure. Goose senders (`gse_`) relay like `ses_` senders (design `2026-11-04-goose-cross-machine-design.md`).

### Worker

- `swarm_relay`: primary key `(from_machine, msg_id)`, so two machines' reused caller-supplied ids cannot swallow each other. A same-key retry with the same `payload_sha256` (over `from`, `to`, `kind`, `reply_to`, `payload`) answers `202 duplicate`; a different hash answers `409 msg_id_conflict`.
- `/swarm/relay` checks, in order: validate (`400 invalid`; includes a 64 KiB UTF-8 payload cap, which the sender is told as "will fail the same way" though a shorter payload would go); `expires_at` already past (`410 expired`); duplicate or conflict; `sender_not_yours`; owner (`unknown_session`); `same_machine`; `receiver_not_retired`; accept set (`not_accepted`), then the owner's last poll within 7 days (`RELAY_GONE_MS`; older is `target_offline`, while a poll older than 90s (`MACHINE_ONLINE_MS`) but within 7 days is a sleeping machine and is held like an online one, `pigeon-k0qn.22`); 50 queued for that machine (`queue_full`).
- Expiry: the worker's deadline is the sender's `expires_at` capped at 24h, or 24h when null. An expired item becomes a failure item: `never_collected` if still queued, `unconfirmed` if leased. Leases last 60s, at most 5 leases per item; an item never acked within them expires as `unconfirmed`. Settled rows are deleted 7 days after creation.
- Failure items (`msg_id` `f:<original>`) go to the original `from_machine` recorded on the row, never re-resolved through D1. They live 24h and are never answered: one that expires or is refused is logged and dropped.

### Receive side (`processRelayItems`, inside `Poller.tick`)

Every poll with a machine identity sends `X-Pigeon-Swarm-Relay: accept=<csv>; failures=1`. `failures=1` is sent always, so that turning sending off does not strand failure items already owed. Items are processed and acked **before** the same poll's command is dispatched, because a launch can block for longer than the 60s lease. A poll with items and no command is `200 {swarm: [...]}` with no `commandId`.

Per message item, first refusal wins and is acked `refused` with the code. The worker then mints a failure item for the sender.

1. `from_machine` not in `PIGEON_SWARM_RELAY_ACCEPT_FROM` → `not_accepted`. The worker checks this too; the daemon re-checks as defence in depth.
2. Shape (`parseSwarmSendBody`, which rejects `from='pigeon'`, reserved kinds and the close tag; plus a `ses_` or `gse_` sender) → `invalid`.
3. `msg_id` already known here: a re-handout after a lost ack (an inbound record with the same machine, sender, target and payload) is acked `delivered`. Anything else → `msg_id_conflict`.
4. `from` is a session on this machine (a `sessions` row, or locality `local`, which covers subagents and reaped sessions) → `from_is_local`. Locality `unknown` passes, so a sick serve cannot hold relays hostage.
5. Any registered session that is locally swarm-reachable accepts relayed mail from machines in `PIGEON_SWARM_RELAY_ACCEPT_FROM` (`pigeon-nlfe`): a pushable `goose-acp` row (endpoint present), an endpoint-less `goose-acp` row with `"swarm"` in `pull_sources`, or a `goose-pull` row with `"swarm"` in `pull_sources`. A `goose-acp` row without an endpoint or a `goose-pull` row lacking `"swarm"` in `pull_sources` is refused with `no_mailbox`. (`"swarm-remote"` remains an accepted legacy value in `pull_sources`, no longer required.)
6. Insert through `bankOrInsertSwarmMessage` with the original fields, plus the `swarm_relay_inbound` record, in one transaction. A `refused` result (`scheduled`, `payload_too_large`, `no_mailbox`, `no_session`) is acked with that code. A relayed message banked in a pull inbox gets a 5-day TTL (`RELAYED_PULL_TTL_MS`), not 7, so its expiry is still reportable while the worker remembers the row.

An item whose processing throws is left unacked, so the worker offers it again (up to its 5 leases); a transient fault must not become permanent. A relayed row bypasses `Poller.dispatch`, so it never calls `markAllRead`. Its chat notice names the sender `<from_label> (<from_machine>)` and lands in the **receiver's** chat.

**Late failures go back through the worker.** `notifySenderOfFailure` is the one funnel for arbiter expiry, the attempt budget, permanent errors, watchdog terminals and pull-inbox expiry. For a `msg_id` with an inbound record, it does not insert a local `from='pigeon'` row, which would address a remote session. It stamps `fail_reason` on the record instead, once only. `RelayFailSender` then POSTs `/swarm/relay/fail` with backoff. Codes:

- `unconfirmed_on_receiver`: the payload may have reached the target (`payloadLanded`: the transcript shows it, or with no transcript evidence the row was handed off; for a banked pull row, it was claimed).
- `not_delivered_on_receiver`: it did not.
- `not_on_receiver`: the hop rule.

A `noop` (the worker has forgotten the row) or a 400/403 is final, and is logged as "its sender will not be told". Any other failure, 401 and 404 included, keeps retrying with backoff. Inbound records are pruned at 8 days, once their message is gone from both tables.

### Failure items on the sender

A failure item is accepted only if three things hold:

- its `from_machine` is this machine;
- the original row's `from` and `to` match the item's;
- that row is `relayed` + `handed_off`, still `queued` (a 202 that was lost in transit), or already `failed` (a no-op).

Anything else is acked `refused` (`no_matching_relay`), and the worker drops it. An accepted item fails the row, raises `wake-relay-failed` for a wake or scheduled row, and inserts the `delivery.failed`. Its text comes from `formatRelayFailureNotice`, rendered from the **reason code only**, never from text that crossed the wire:

| Code | Sender is told |
|---|---|
| `never_collected`, `not_delivered_on_receiver` | NOT received; safe to resend |
| `unconfirmed` | UNCONFIRMED; resend only if a duplicate is harmless |
| `unconfirmed_on_receiver` | UNCONFIRMED; resend only if a duplicate is harmless |
| `not_accepted`, `not_on_receiver`, `from_is_local`, `remote_not_accepted`, `msg_id_conflict`, `invalid`, `scheduled`, `payload_too_large`, `no_mailbox`, `no_session` | NOT received; do not resend via swarm, it will fail the same way |
| anything else | named as a code, with the "will fail the same way" verb |

### Discovery (`swarm_list remote: true`)

- **Worker `GET /sessions/remote?limit=`**, machine credential only. "Other machines" means other than the caller's principal. It lists rows with a `ses_` id, `updated_at` within 7 days, and a machine id that passes validation, newest first. `limit` defaults to 100, capped at 500. Labels are untrusted text: control characters are replaced, the label is cut to 120 code points, and the plugin JSON-quotes it.
- **Per machine,** `relay` is what `/swarm/relay` would answer for this caller now: `not_retired`, `not_accepted`, `offline`, or `available`. A missing `machine_relay_accept` table gives `unknown`. Both routes share `relayReachability`, but `/swarm/relay` reads its `offline` as "hold" unless the machine has been silent over 7 days, so for a send `offline` means held. Remote launch's return-path check reads the same answer literally.
- **Daemon `GET /swarm/remote-sessions`** proxies the worker route (5s) and adds `relay_send`, this machine's own flag. Its errors: `503 no_worker`, `502 worker_error`, `502 worker_unreachable`.
- **The plugin** renders a `SEEN` column. `updated_at` is bumped by the daily re-registration, so it means "still held", not "recently active".

`available` is per machine. A pull session (or endpoint-less goose session) on an available machine that has not opted into `"swarm"` in `pull_sources` still refuses with `no_mailbox`.

### Known limits (spec §7)

- Latency is one poll interval (≤5s) plus round trips, and up to 60s after a receiver crash. Ordering across machines is best-effort.
- `reply_to` is carried verbatim, but each side's `swarm_read` shows only its own half of a thread.
- A session idle for more than 7 days is unregistered from D1, so relays to it fail with `unknown_session` while local sends still work. Another machine's credential can then claim it.
- A sleeping (or down) machine's messages are held up to 24h and delivered when it polls again (`pigeon-k0qn.22`); the receiver's envelope carries `held_ms`. Past 24h the sender gets `never_collected`. A machine silent over 7 days refuses with `target_offline`. Remote launches never hold.
- Fixed pull-lane ids stay with the first machine that registered them. A second machine gets `409 owned_by_other_machine`.
- A relayed-in row stuck in one of the watchdog's non-terminal states reports nothing to its sender: blocked behind a turn, silent in flight, no healthy serve, or a 404 with no second opinion. The sender's row was already verified at handoff.
- A failure more than 7 days after the relay is not reported, because the worker has forgotten the row.
- An ambiguous relay can mislead. Suppose the worker stored a relay whose 202 was lost, every retry then hits a transient error, and the receiver never answers. The attempt budget then reports "NOT received, safe to resend" while the worker still holds the message.
- Channels are not relayed. Any locally swarm-reachable session registered with the worker (including honk-launched goose workers, coordinators, `honk chat` mailbox sessions, and `"swarm"`-opted pull sessions) accepts cross-machine mail from machines in `PIGEON_SWARM_RELAY_ACCEPT_FROM` (`pigeon-nlfe`). `notify: false` goose sessions created via `/goose/swarm-mailbox` register with the worker best-effort and non-blockingly at mailbox creation (`markGooseRemoteReachable.register`, `pigeon-whix`), so they are reachable from other machines immediately without prior outbound contact. Remote discovery (`swarm_list remote: true`) lists `ses_` sessions plus, in a separate `coordinators` array outside `limit`, other machines' coordinators; other `gse_` sessions are not listed. Local `swarm_list` lists this machine's swarm-reachable goose sessions from daemon `GET /swarm/goose-sessions`, coordinators marked.

## Remote Launch (pigeon-k0qn.17)

Remote launch allows an agent session on machine A (opencode, or goose via honk's swarm MCP) to start a fresh headless opencode session on machine B with an initial prompt via the `swarm_launch` tool (`{machine, directory, prompt, tag?}`). It copies the cross-machine relay's trust and wire model (per-machine keys, D1 queue, poll hand-out, receipts) instead of using the chat `commands` queue.

### Storage Schema

**Worker (Cloudflare D1):**

- `remote_launch`: PK `(from_machine, launch_id)`. Tracks launch lifecycle and result delivery.
  - Columns: `from_machine`, `launch_id`, `item_kind` (`'launch'` or `'result'`), `to_machine`, `from_session`, `body_json`, `body_sha256`, `status` (`'queued'`, `'leased'`, `'launched'`, `'refused'`, `'expired'`), `session_id`, `reason`, `lease_count`, `created_at`, `leased_at`, `expires_at`, `settled_at`.
- `machine_launch_accept`: PK `machine_id`. Tracks which machines each target accepts launches from.
  - Columns: `machine_id`, `accept_csv`, `updated_at`.

**Daemon (Local SQLite):**

- `remote_launch_inbound` (Receiver / B side): PK `(from_machine, launch_id)`.
  - Columns: `from_machine`, `launch_id`, `from_session`, `state` (`'received'`, `'created'`, `'settled'`), `session_id`, `outcome` (`'launched'`, `'refused'`, `'unconfirmed'`), `reason`, `ack_done`, `ack_attempts`, `next_ack_at`, `received_at`, `updated_at`.
- `remote_launch_outbound` (Requester / A side): PK `launch_id`.
  - Columns: `launch_id`, `from_session`, `to_machine`, `directory`, `request_json`, `state` (`'sending'`, `'accepted'`, `'refused'`, `'resolved'`, `'deadline'`), `resolved_outcome` (`'launched'`, `'refused'`, `'unconfirmed'`), `refusal_code`, `refusal_status`, `refusal_detail`, `attempts`, `next_attempt_at`, `created_at`, `request_expires_at`, `deadline_at`, `settled_at`.
- `remote_launch_results_seen` (Requester / A side): PK `result_id`.
  - Columns: `result_id`, `launch_id`, `received_at`. Used to dedup incoming result poll items by result row id so duplicate deliveries do not duplicate swarm messages.

### Routes

- **Daemon A (`POST /swarm/launch`):** Authenticated with daemon token. Handled by `RemoteLaunchRequester`. Validates body (`from` is `ses_` or `gse_`), records `sending` in `remote_launch_outbound`, and POSTs to worker `/launch/relay`. For a `gse_` requester, requires a local goose row, registers it before requesting, grants remote reachability on accept, and resolves tag inheritance.
- **Worker (`POST /launch/relay`):** Requires machine principal key (`requireMachinePrincipal`). Performs validation (`from` is `ses_` or `gse_`), duplicate check, sender check, target retired check, accept check, online check, return path check, queue cap, and rate limit. Writes to `remote_launch`.
- **Worker (`POST /launch/relay/ack`):** Called by machine B to ack a launch outcome. Requires machine key matching `to_machine`. Settle status: `launched` -> status `launched`, `session_id` (must be `ses_`); `refused` -> status `refused`, `reason`; `unconfirmed` -> status `expired`, reason `unconfirmed`. Mints result row `r:<launch_id>` (or `r:<launch_id>:<outcome>` on corrections) addressed to `from_machine`.
- **Worker (`POST /launch/relay/ack` kind='result'):** Called by machine A to ack delivery of a `launch_result` item (`outcome='delivered'`).

### Poll Header Token

The daemon includes launch acceptance in `X-Pigeon-Swarm-Relay`:

```
X-Pigeon-Swarm-Relay: accept=<relay_csv>; launch=<launch_csv>; failures=1
```

- Advertised only if B is **launch-capable** (`config.remoteLaunchFrom.length > 0`, `opencodeClient` and a remote-launch client available, and `PIGEON_SLACK_ALARM_WEBHOOK_URL` set; no chat id is needed).
- If `remoteLaunchFrom` is set but B lacks any capability, the daemon logs a warning naming what is missing and leaves the `launch=` token out of its poll header, so it is handed no launches (results for its own requests still arrive on `failures=1`).
- Hand-out: worker checks target's live poll header and hands out at most 1 launch item per poll in `body.launches`. Result items (`item: "launch_result"`) are handed out to the requester under `failures=1` (up to 20 per poll).

### Lifecycle and State Transitions

1. **Request:** Agent calls `swarm_launch` tool in opencode or goose. Tool resolves root session id, mints `launch_id = rl_<base36 now>_<8 hex>`, and POSTs to daemon A's `POST /swarm/launch`.
2. **Outbound Record & Worker Relay:** Daemon A validates the request, resolves the requester's oc-tags tag if not provided, inserts `remote_launch_outbound` with state `sending` and `request_expires_at = now + 15m`, `deadline_at = request_expires_at + 180s`. It then POSTs to worker `/launch/relay`.
   - On 202 `accepted` -> marks state `accepted`.
   - On transient failure -> marks `next_attempt_at = now + 5s`, returns 202 `pending`. Background `tick()` retries with backoff up to `request_expires_at`.
   - On known refusal -> marks `refused`, returns worker's error inline.
3. **Queueing in Worker:** Worker stores in D1 `remote_launch` (`status='queued'`).
4. **Poll Hand-out to Target B:** Worker hands out launch to B in `launches` array. Leased for 60s (up to 3 leases).
5. **Receiver Execution on B (`remote-launch-receiver.ts`):**
   - Refusal checks: validate shape (`from` is `ses_` or `gse_`), check against B's `launchFrom` list, verify B's `relaySendEnabled` is true (`no_return_path` if false), check `opencodeClient` (`serve_unavailable` if missing), verify `expires_at > now`.
   - Dedup: if `(from_machine, launch_id)` already exists in `remote_launch_inbound`, re-acks per existing state without re-running launch.
   - Insert `remote_launch_inbound` with state `received`.
   - Resolve directory via `resolveHome(expandShorthand(dir))`; checks character code points ≤ 0xff (refuses `invalid_directory` if violated) and filesystem existence (refuses `no_such_directory` if missing or not a directory).
   - Framed prompt: `[Remote launch requested by <from> on <fromMachine>; report back with swarm_send to <from>.]\n\n<prompt>`.
   - `startSession` executes with step budgets: health 5s, create 15s, prompt 20s. Hooks `onCreated` -> updates inbound row state to `created(sessionId)`.
   - Settle inbound row state to `settled` with outcome (`launched`, `refused`, or `unconfirmed`).
   - Acks outcome to worker `POST /launch/relay/ack` (sent one item per HTTP call; launched session id must be `ses_`).
   - Side effects (run detached in background): `autoAttach`, chat info alert to `#alerts` (`🚀 Remote launch from ...`), and `applyTag` if tag present.
6. **Result Row Minting on Worker:** On B's ack, worker marks launch row settled and inserts a result row `r:<launch_id>` with status `queued`, addressed to `from_machine`. If an `unconfirmed` launch is later acked as `launched`, a corrective result row `r:<launch_id>:launched` is minted.
7. **Result Delivery to Requester A:** Worker hands out `launch_result` on A's poll (under `failures=1`).
   - Requester checks `from_machine === self`, matches against `remote_launch_outbound`, and records `result_id` in `remote_launch_results_seen`.
   - **Never-downgrade rule:** If outbound is already `resolved` to `launched` or `refused`, an incoming `unconfirmed` item is dropped. Duplicate `unconfirmed` without session ID is also dropped if already `unconfirmed`.
   - Formats payload using `formatLaunchResult` and inserts local swarm message (`fromSession='pigeon'`, `kind='launch.result'`) to `from_session`. If the local insert is refused, it is logged loudly and stays acked.
   - Updates outbound record to `resolved`.
   - Acks `delivered` to worker.
8. **Deadlines & Expiry:**
   - Worker expiry runs from the requester's poll (and hourly cron backstop). At 15 min TTL: queued launch -> `expired`/`never_collected`; leased launch -> `unconfirmed`.
   - Local deadline on A: if `deadline_at` (15m + 180s) arrives while outbound is `sending` or `accepted`, A mints a local `unconfirmed` (no session id) `launch.result` swarm message and marks state `deadline`. A late result can still upgrade this.

Backoff schedule (in `arbiter.ts`): `[1s, 2s, 5s, 15s, 60s]`. Attempt N uses `BACKOFF_SCHEDULE[min(N, 4)]` — i.e. attempt ≥5 stays at 60s. Total wall time before `failed`: ~6.5min (2+5+15+6×60s between the 10 attempts). Outage-class failures (`TargetUnavailableError`, transport) on a row with `expires_at` are instead retried every 30s, uncounted, until expiry.

**The race-fix property**: at most one `prompt_async` to the same target at any time. Proven both by integration test (`test/swarm-routes.integration.test.ts` — fires 4 concurrent POSTs and asserts no overlap via timestamps) and by live smoke (10 concurrent → arbiter events strictly 500ms apart, see `2026-04-21-swarm-ipc-plan.md` Task 12 results).

**Why a single in-flight per target is enough**: opencode serve's race occurs when two `prompt_async` calls land on the same session id from different `x-opencode-directory` headers. Since the daemon is the single writer and uses the registry to canonicalize the directory, all daemon-routed traffic always uses the same directory header. The race is gone for daemon-routed traffic. (Anything that calls `prompt_async` directly, bypassing the daemon, re-introduces the race.)

## Watchdog Transcript Window and Watch Horizon (pigeon-hfsj)

The watchdog never reads a whole transcript. It pages `GET /session/:id/message?limit=50`
newest first (following `X-Next-Cursor` via `before=`) until every row of that session is
**settled**, up to 20 pages. A row with its anchor found is settled once the newest assistant
message *before* the anchor is in the window (that is the only pre-anchor message the
blocking-turn check reads). A row without one is settled once the window reaches 10 minutes before
the earliest moment its envelope could have been written (`deliver_at`, else `created_at`; never
`handed_off_at`, which an earlier timed-out attempt can predate). A window that cannot be
completed (page cap, a failing later page, or a cursor-less last page of exactly `limit`, which is
what an opencode older than 1.2.20 answers on every page) leaves those rows unsettled: they are
skipped without state change, because an anchor missing from a truncated window is not evidence,
while the session's settled rows are judged normally. Two in-memory bounds keep steady-state cost
near one page: a row the page cap could not settle is not read deep again for an hour
(`DEEP_READ_BACKOFF_MS`), and once a complete window proves a row's anchor absent, later reads go
back only to that window's newest message (`absentThrough`). A restart costs one deep read. `OpencodeClient` has no unbounded read at
all, and every `cycle complete` log line carries `transcriptPages` / `transcriptMessages`.

Why: a scheduled self-wake that never verified was re-examined every 60 s for 23 days, each time
reading a 6.8k-message (~300 MB) transcript, ~16 s of serve work per minute that phase-locked
with the serve canary and restarted that serve 42 times in a day; later, rows queued behind a
27k-message session's open turn did the same. `?limit` is a real SQL bound on our opencode.

**Watch horizon.** A row still unverified 24 h after `handed_off_at` (`DEFAULT_MAX_WATCH_MS`) is
retired: `failed`, the sender told `DELIVERY UNCONFIRMED` (envelope present, or transcript
unreadable) or `NOT received` (absent from a complete window), a wake/scheduled row's payload
alerted durably (`wake-watch-expired`, ref = msg_id), a nudge row just marked failed. Verification
still wins past the horizon. A row retired without any readable transcript (`unobserved`) gets
a further hour (`UNOBSERVED_RETIRE_GRACE_MS`) so a brief outage at the horizon does not end it
unlooked-at. Rows older than 24 h at first deploy retire on the first cycle, each with an alert
and (cross-session) a sender notice: count them before deploying. This bounds the branches that otherwise never end (suppressed
lost-wake, silent in flight, waiting behind a turn). It stops *watching*; it aborts and injects
nothing, so it is consistent with the never-preempt policy below.

**Blocking turn = the newest pre-anchor assistant message, if still in flight.** An in-flight
message older than a completed one is an orphan (serve killed mid-step), so it no longer makes a
row wait forever; that row is nudged.

## Turn-Preemption Policy (pigeon-0gxy)

**Delivery never preempts a running turn.** If a message is queued behind the
target's in-flight turn, the `DeliveryWatchdog` **waits** (until the 24 h watch horizon above,
when it stops watching without touching the turn). It
raises a one-shot advisory alert once `stuckAlertMs` passes (labelling the
blocker `ACTIVE` or `SILENT` per `STUCK_ABORT_SILENCE_MS`), and when the turn
ends the row is picked up on a later cycle and **nudged** — never re-injected,
per the "one payload injection per `msg_id`, forever" invariant.

**The rule, scoped.** Aborting a turn requires either (a) an explicit **human**
command targeting one named session, or (b) **lifecycle** termination of the
session itself (serve drain, `/kill`). *Delivery latency is never sufficient
cause* — no priority, no `urgent` kind, no operator-configurable bypass. And a
lifecycle cause must originate in the session's **own lifecycle state**, never
in any message's delivery state: "this delivery is stuck, so presume the
session wedged, so lifecycle-terminate it" is the banned move wearing a hat.

(The session reaper is *not* an example of (b): `reapStaleSessions` deletes
local routing rows and unregisters from the worker after a week idle. It never
terminates a session or its turn — its optional `deleteSession` dep is never
called and `index.ts` does not even pass it.)

**Why no automated exception, including for urgent mail.** opencode's
`runLoop()` re-reads the full transcript on every step, so a turn already
running **sees** a message injected after it started and can act on it
mid-turn. The turn blocking our message may be *the very turn processing it* —
and from outside, that case is byte-identical to an unrelated turn. Urgency
makes this worse, not better: the worst outcome for an urgent message is
killing the turn already handling it. Priority cannot buy information the
daemon does not have. Waiting costs latency; aborting destroys a peer's tool
calls, reasoning and partial answer irreversibly.

**The authorized override already exists**: the chat `/interrupt` command (typed in the session's Slack channel or as `/interrupt <session-id>`)
(`worker/interrupt-ingest.ts` → `OpencodeClient.abortSession`). A human with
context decides, targets one session, and owns the consequence.

**No deadlock risk from waiting.** An agent awaiting a reply does so by *ending
its turn* (going idle), so "both busy" means both are working, not circularly
waiting; work terminates and mail then delivers. A mid-turn poller is covered
too, since `swarm_read` hits `GET /swarm/inbox` directly and bypasses the
prompt queue entirely — though `getInbox` filters on `handed_off`, so a poller
sees a row only once the arbiter has handed it off (~one 500ms tick). During a
serve outage neither path delivers, which is an availability problem, not a
deadlock.

**Enforcement, and exactly what it covers.** There are two automated paths that
could preempt, and each is guarded differently:

- **The watchdog** — a mutation-tested assertion fence: test 15 in
  `test/delivery-watchdog.test.ts` ("INVARIANT: abortSession is never called,
  for any row shape, ever") plus ~24 sibling assertions. Reintroducing
  `for (const c of clients.all) await c.abortSession(sessionId)` at the wait
  site fails 11 tests. `WatchdogClient.abortSession` is retained *deliberately*
  so that fence stays expressible — read its docblock before "cleaning up" the
  unused member.
- **The arbiter** — a structural fence: `ArbiterClient` (`arbiter.ts`) exposes
  only `sendPrompt`, so an abort in the delivery loop is a **compile error**.
  It has no "never called" assertions, which is precisely why the capability is
  withheld here instead.

Neither fence constrains code that builds its own HTTP call to
`POST /session/:id/abort` rather than going through a client. That residue is
covered by policy and review, not by a test.

## Session Directory Registry

`SessionDirectoryRegistry` (`packages/daemon/src/swarm/registry.ts`):

- Constructed in `index.ts` with `baseUrl: config.opencodeUrl` and `ttlMs: 5 * 60 * 1000` (5min).
- `resolve(sessionId)`: returns cached directory if not expired; else `GET <baseUrl>/session/<id>`, parses `body.directory`, caches with TTL.
- `invalidate(sessionId)`: drops cache entry. Not currently called by the arbiter (a stale entry will be invalidated by the next 404 from `prompt_async` indirectly, since the next `getReadyForTarget` will likely re-resolve after retry backoff).

The registry is what makes the daemon "the canonical source of `directory` for a session" — `swarm_send` callers don't pass a directory; the daemon looks it up. This is the core of the protocol simplification (no more "remember to pass `--cwd <target's-own-dir>`").

### Two hazards before you build any pre-flight gate

Both measured live on cloudbox. Both fail in the direction that *looks* like success, which is why they are here and not only in a code comment.

**1. `GET /session/status` is INSTANCE-SCOPED, and absent means idle (pigeon-unlw).**

Measured 2026-08-03, same serve, same moment, same session:

```
curl :4096/session/status
  -> {}
curl :4096/session/status -H 'x-opencode-directory: /home/dev/projects/pigeon'
  -> {"ses_035c43657ffexoUZgTYsjMgDES":{"type":"busy"}}
```

The status map lives in `InstanceState` and opencode partitions instances by working directory, so the header selects *which map you read*. Worse, `status.set()` **deletes** the key when a session goes idle — so an empty map is indistinguishable from "all sessions idle" **by design**. The failure mode is: correct endpoint, correct serve, wrong instance, answer looks healthy. Nothing in the response tells you that you asked the wrong map.

A busy-gate built without the header is therefore **a silent no-op that reports "idle", passes, and drops the prompt exactly as before.** Rules for any consumer:

- send the session's directory header, the *same* directory the delivery will use (`directoryForSession`);
- assert the serve you asked actually **owns** the session — a non-owning serve also answers `{}` rather than erroring;
- treat **absent as UNKNOWN, not IDLE**, unless both hold.

There is currently **no consumer of this endpoint in the daemon** — the only mention is a REFUSED DESIGN OPTION comment in `delivery-watchdog.ts`. If you adopt it, note that an unknown may only *delay or suppress* an alert (failing open into alerting is the safe direction); it may never justify a terminal.

**2. `prompt_async` does NOT validate the working directory (pigeon-0ay7).**

Measured 2026-08-10: against a session whose directory had been deleted, `prompt_async` returned **HTTP 204**. The turn then failed internally with `PlatformError: NotFound: FileSystem.realPath(<dir>)`, visible only on the plugin's event stream — never as an HTTP error.

Be precise about the harm, because the obvious framing is wrong: this is **not** a false success. `handed_off` truthfully records a handoff, and `pigeon-s9d` already stopped such a row being stamped verified. The harm is that the row **can never reach an end** — the prompt is burned into a turn that can never run, the deleted-directory turn leaves an assistant row at `parts=0 / completed=null` forever (which is the silent-in-flight branch, the one branch that may never gain a terminal), and the sender is told nothing.

The arbiter therefore stats the directory before sending (`swarm/directory-check.ts`) and throws `TargetUnavailableError` when it is provably absent, so the row stays `queued` — bounded and retryable — rather than parked in the branch with no exit. Two limits worth knowing:

- A row with **no** `expires_at` still ends at the attempt budget, and that terminal *does* name the missing directory. A row **with** `expires_at` (every scheduled wake) takes uncounted outage retries, so expiry is its only terminal and it says just "expired before delivery" — the cause is currently lost to the daemon log.
- The predicate is `statSync().isDirectory()` treating only `ENOENT`/`ENOTDIR` as missing, deliberately under-inclusive. Never `existsSync`: it accepts a plain file and collapses `EACCES`/`EIO` into "missing", which is fail-closed on ambiguity.

**The rule that governs both, and the one to carry forward:** a filesystem check may **refuse a future send**; it may never **re-interpret a turn already dispatched**. The same `stat` is sanctioned in the arbiter preflight and forbidden in the watchdog's silent-in-flight branch for exactly that reason.

## Chat Mirroring (Slack channel)

Every swarm IPC message is mirrored to the **receiver's** chat conversation (its Slack session channel; the daemon just enqueues the outbox row and the worker resolves the conversation) so operators can see why a session started working. The helper is `enqueueSwarmChatNotice` in `swarm/chat-notice.ts` (renamed from the Telegram-era name, `pigeon-4ogz.13`).

### Hook Sites & Guarantees
- **Hooked at insert, not delivery**: Swarm rows route through `bankOrInsertSwarmMessage()` and enqueue an outbox notice at creation time across four insertion sites (`POST /swarm/send`, `POST /swarm/schedule`, `notifySenderOfFailure`, and `delivery-watchdog` nudges). For banked pull messages, notices are enqueued on fresh inserts only when registered with `notify: true` (default is quiet), but arbiter delivery is skipped. Cancellations (`POST /swarm/scheduled/:msgId/cancel`) post a `🚫 cancelled <msg_id>` retraction notice.
- **Why insert-time**: Chosen to survive the on-hold quiet-swarm design under which agent-to-agent rows would never reach `handed_off`. Consequence: a chat post indicates **sent/enqueued**, NOT that the message reached the target session's transcript.
- **Fault isolation**: The `enqueueSwarmChatNotice` helper (`packages/daemon/src/swarm/chat-notice.ts`) is wrapped in an internal `try/catch`. A chat/outbox failure MUST NEVER regress or fail swarm IPC, even when called inside `db.transaction`.
- **Channel broadcasts**: Skipped (`to_session IS NULL` has no topic).
- **No local session row** (`pigeon-qioa`): enqueued as usual, but the outbox (`gateSwarmOnLocalSession`) holds a `kind='swarm'` entry while its session has no local `sessions` row, re-checking every 15s, and drops it (`no_local_session`) after `SWARM_LOCAL_SESSION_GRACE_MS` (60s). A foreign session never gains a row, so its notice, which would land in the wrong chat, is never posted; a reaped session revived by the message normally re-registers within the grace and still gets its notice (if its serve has not restarted since the reap, the plugin re-registers only at end of turn and the notice may be dropped).

### Notification Outbox & Rate Governance
- **Outbox Kind & IDs**: Outbox `kind='swarm'` (24h expiry; `mirror` reserved for Phase 2). IDs are `w:<msg_id>` for posts and `wc:<msg_id>` for retractions. Multi-chunk posts suffix earlier chunks via `chunkNotificationId` (`w:<msg_id>:c0`, etc.).
- **Sub-Budget Ceiling**: `SWARM_SUB_BUDGET = 6` of the governor's 12 sends/60s ceiling for `swarm`+`mirror` kinds. Prevents swarm bursts from starving questions/stops or provoking topic- or channel-creation 429 rate limits. An entry larger than the budget is allowed through an empty window. Deferring one entry also defers subsequent entries for that session to preserve per-session order.
- **Outbox Ordering Invariant**: `getReady` sorts by session rank → per-row tier (conversational: question/stop/card vs record: everything else) → `created_at` within tier (pigeon-81p invariant). Because conversational rows preempt backlogged swarm posts within a session, a swarm post may land **below** the stop notification it caused. Every post carries its event time.

### Production Baseline (7d Measured)
- Volume: 2,609 messages (~373/day, peak hour 133).
- Payload: mean 2,840 chars; 28% multi-chunk.
- Cancellations: ~6% of production rows.

## Boot Conditional

In `index.ts`:

```ts
const swarmArbiter = opencodeClient && config.opencodeUrl
  ? new SwarmArbiter({ ... })
  : undefined;

if (swarmArbiter) {
  swarmArbiter.start(500);
  console.log("[pigeon-daemon] swarm arbiter started (interval=500ms)");
} else {
  console.log("[pigeon-daemon] swarm arbiter NOT started (no opencodeUrl in config)");
}
```

The arbiter is opt-in: a daemon configured without `opencodeUrl` (e.g. a worker-only deployment) skips arbiter startup entirely. The routes (`POST /swarm/send`, `GET /swarm/inbox`) still work — messages will accumulate in `state='queued'` until an arbiter eventually drains them.

## OpenCode Plugin Tools

The plugin registers tools on behalf of sessions:
- `swarm_read`: calls `GET /swarm/inbox` to read received swarm messages (`packages/opencode-plugin/src/swarm-tool.ts`).
- `swarm_send`: POSTs to `/swarm/send` with the calling session as `from` (`packages/opencode-plugin/src/`).
- `swarm_launch`: starts a fresh session on another machine via daemon `/swarm/launch` (`packages/opencode-plugin/src/swarm-launch-tool.ts`). Resolves the calling root session id as `from`, mints a stable `launch_id`, handles transient retries, and surfaces `pending` or `accepted`.
- `swarm_list`: lists local and remote sessions (`packages/opencode-plugin/src/swarm-list-tool.ts`).
- `swarm_schedule` / `swarm_scheduled`: schedules future self-wakes and manages pending wakes (`packages/opencode-plugin/src/swarm-schedule-tool.ts`).

## Senders

Agents send with the plugin's `swarm_send` and `swarm_launch` tools. The old `pigeon-send` / `opencode-send` CLIs no longer exist (removed in workstation `91d1a91`). User-facing guidance is the workstation `assets/opencode/skills/swarm-messaging/` skill.

## Verify

```bash
npm run --workspace @pigeon/daemon typecheck
npm run --workspace @pigeon/daemon test
```

Expected:

- typecheck passes
- swarm tests pass (`swarm-repo`, `swarm-envelope`, `swarm-registry`, `swarm-arbiter`, `swarm-routes`, `swarm-routes.integration`, `swarm-arbiter-locality`, `swarm-relay`, `swarm-relay-e2e`, `swarm-remote-sessions-route`)
- `swarm-relay-e2e` runs two daemons against the worker's real relay and poll handlers over a better-sqlite3 shim of D1 with the production `d1-schema.sql`; extend it rather than mocking the wire when changing the relay contract
