---
name: daemon-architecture
description: Use when you need to understand daemon route flow, storage model, worker connectivity, and command injection architecture before making changes
---

# Pigeon Daemon Architecture

## When To Use

Use this skill before changing daemon routes, storage schema, worker integration, or injection behavior.

## Overview

`@pigeon/daemon` is the local control plane.

- API routes live in `packages/daemon/src/app.ts`
- Storage is SQLite-first in `packages/daemon/src/storage/*`
- Worker integration is in `packages/daemon/src/worker/*`

## Route Surface

- `GET /health`
- `POST /session-start` -- register a session. Accepts optional `pull_sources: string[]` (`"chat-reply"` (the human-reply source; the legacy `"telegram-reply"` is accepted and stored as `"chat-reply"`), `"swarm"`, `"swarm-remote"`) for pull sessions (`goose-pull`). Defaults to `["chat-reply"]` when omitted on a fresh session, and RESETS to default when omitted on re-registration. Gates only swarm banking; invalid values return 400. Accepts optional `always_on: boolean` (`pigeon-9dnz`): true means the client reads its bank continuously, so a banked chat reply gets no "Banked for" notice; it resets when omitted, like `pull_sources`.
- `POST /session-origin` -- declared provenance write (insert-or-upgrade, `source` hardcoded `declared`; precedence `inferred < declared`).
- `GET /session-origin?session_id=` -- ops read: "why is this session silent?". A 404 means no row: the deliver-default applies.
- `DELETE /session-origin?session_id=` -- ops hard reset, idempotent. Clears provenance so the session returns to default delivery policy. Afterwards declared writers may re-quiet the session later, but with no title layer, DELETE now makes a session louder, full stop.
- `GET /sessions`, `GET /sessions/:id`, `DELETE /sessions/:id`
- `POST /goose/turn-event` -- receive `turn.started` and `turn.ended` events from honkd turn hooks for goose sessions. Mirrors prompts to the chat (`kind='mirror'`) and posts completion receipts (`kind='stop'`). Skips own turns via in-flight/outbox records; idempotent on `h-<upstream_id>`.
- `POST /stop`
- `POST /question-asked` -- plugin reports AI asked a question; daemon stores pending question in outbox, returns 202 immediately; background OutboxSender delivers the chat notification with option buttons
- `POST /question-answered` -- plugin reports question was answered locally; daemon clears the pending question
- `POST /swarm/send` -- enqueue a cross-session swarm message. Banking and the 413 payload limit apply only to an opted-in pull target (`pull_sources` contains `"swarm"`): banks in `pull_inbox` (refusing with 413 if payload > 4000 code points), bypasses arbiter, and returns 202 with `banked: true`. Otherwise writes to `swarm_messages` and returns 202 with `msg_id` for background `SwarmArbiter` delivery. See `swarm-architecture` skill.
- `POST /swarm/schedule` -- schedule a swarm message for future delivery. Refuses with 409 if target is an opted-in pull session (pull sessions have no delivery clock).
- `POST /pull/drain` -- claim and drain unread messages for a pull session. Messages returned ordered `chat-reply` before `swarm`, then `created_at`, `msg_id`. Each message includes `kind`, `reply_to` (`null` for `chat-reply` rows), and `from_machine` (the relaying machine name for relayed swarm messages, `null` for local rows or when the relay record does not match this message).
- `POST /pull/ack` -- acknowledge claimed message IDs from `pull_inbox`.
- `GET /pull/pending?session=<id>` -- check unread message count for a pull session; returns `pending` total, `by_source` breakdown (`{"chat-reply": n, "swarm": m}`), plus additive `swarm_pending` metadata list and `swarm_pending_truncated` flag (consumer: stall-watch's coordinator-mail wake, eng-agent-platform bead g3y2).
- `GET /swarm/inbox?session=<id>[&since=<msg_id>]` -- read messages already delivered (`state='handed_off'`) to a target session, optionally cursor-paginated.
- `POST /cleanup`

## Storage Domains

- `sessions`: active session registry + transport metadata
- `session_tokens`: reply/command token validation state
- `reply_tokens`: message reply-key to token mapping
- `inbox`: durable local command ingest queue
- `pull_inbox`: durable message queue for pull sessions (`goose-pull`) that cannot receive pushed prompts. Banks `chat-reply` rows (replies in bound topics or channels; `telegram-reply` until `pigeon-4ogz.14`, and legacy rows are rewritten at start) and `swarm` rows (messages to sessions opted into `"swarm"` via `pull_sources`). Drained via `POST /pull/drain`, confirmed via `POST /pull/ack`. Expired unread swarm rows notify `ses_` senders (without human alert); unacked rows alert after 30 minutes.
- `pending_questions`: one pending question per session (PRIMARY KEY on `session_id`, 4h TTL). Stores the question's `request_id`, `options[]`, and `token` so the daemon can translate button presses (e.g. `q0`) back to option labels and route the answer to the correct plugin endpoint. Wizard columns: `current_step`, `answers_json_v2`, `version` for multi-question flows.
- `outbox`: durable notification delivery queue for stop, question, and swarm mirror notifications. Keyed by `notification_id`, `kind` field (`"question"`, `"stop"`, `"swarm"`, `"quote"` for `/quote` `qt:` body and `qa:` answer posts (pigeon-14uk), or reserved `"mirror"`), state machine: queued → sending → sent (or failed). Background sender processes every 5s. Terminal entries cleaned after 1 hour (24h TTL for `"swarm"` kind). Outbox `getReady` sorts by session rank → per-row tier (conversational vs record) → `created_at`, with `SWARM_SUB_BUDGET = 6`/60s rate governance.
- `model_override`: nullable TEXT column on `sessions` table. Stores `provider/model` string (e.g. `anthropic/claude-sonnet-4-20250514`). Read by `command-ingest.ts` and passed through the adapter to the plugin.
- `swarm_messages`: durable cross-session message queue. Keyed by `msg_id` (idempotency key), state machine `queued → handed_off | failed`. Per-target serialized delivery via `SwarmArbiter`. Schema and column-level details in the `swarm-architecture` skill.

## Worker Integration: HTTP Polling

The daemon connects to the worker via HTTP short polling (no WebSocket, no long-lived connections).

- `Poller` class in `packages/daemon/src/worker/poller.ts`
- Polls `GET /machines/:machineId/next` every 5 seconds with Bearer auth
- On command received: dispatches to the appropriate callback, then acks via `POST /commands/:commandId/ack`
- On dispatch failure: does not ack -- the lease expires (60s) and the command becomes available again
- Also handles outbound HTTP: `registerSession`, `unregisterSession`, `sendNotification`, `editNotification`, `uploadMedia`

## Command Delivery Adapters

Command injection is routed through `packages/daemon/src/adapters/`:

- `CommandDeliveryAdapter` -- interface: `deliver(session, command) => Promise<Result>`
- `DirectChannelAdapter` -- HTTP POST to OpenCode plugin backend endpoint (uses `backend_endpoint` + `backend_auth_token` from session)
- `NvimRpcAdapter` -- shells out to `nvim --server <socket> --remote-expr` to call `pigeon.dispatch()` via RPC (uses `nvim_socket` + `pty_path` from session; payload/response are base64-encoded JSON)

**Routing priority:** direct-channel (if `backend_endpoint` set) > nvim (if `nvim_socket` set) > error.

Adapters also support `deliverQuestionReply(session, input)` for routing question answers back to the plugin. Only `DirectChannelAdapter` implements this (POSTs to `/pigeon/direct/question-reply`).

## Notification Service

`FallbackNotifier` (in `notification-service.ts`) implements both `StopNotifier` and `QuestionNotifier`:

- **Stop notifications**: plain text with inline "reply" button. May include outbound media (see Media Relay below). Routed through the durable outbox (same as questions).
- **Question notifications (single)**: formatted with the question text + inline keyboard buttons. Each option becomes a button with `callback_data: "cmd:TOKEN:q0"`, `"cmd:TOKEN:q1"`, etc.
- **Question notifications (multi/wizard)**: when multiple questions exist, rendered one at a time in a single chat message (the worker maps the buttons to a Slack `actions` block). Buttons use versioned callback data (`cmd:TOKEN:v{version}:q{index}`). As the user answers each step, the message is edited in-place via `POST /notifications/edit` to show the next question. On completion, the message is edited to "All answers submitted".
- **Message splitting**: when a notification body exceeds 4096 characters (the chunk size, kept from Telegram's limit; Slack accepts it), `splitChatMessage()` splits it into multiple messages at natural boundaries (paragraph, line, sentence). Reply markup is attached only to the last chunk.
- **Rich tables**: the daemon writes standard GFM (`dialect: "slack"` is always set; `rich-markdown.ts`) and the worker sends it as a Slack markdown block; with no `dialect` (a row queued by an older daemon) the worker never sends `rich`. A stop whose body has a GFM pipe table, or any goose-acp stop, also gets `rich: {markdown, dialect}` (`buildRichMarkdown`) in its outbox payload. The outbox sends it on chunk 0; on the worker's `rich: "sent"` the remaining chunks are skipped, otherwise they go out as before (pigeon-p909, see AGENTS.md "Tables and goose markdown render natively").

Both notification types display a session ID on its own line for easy copy-paste in the chat.

### The daemon and the chat (pigeon-4ogz.5, .13)

Slack is the only chat, and the worker decides where everything is posted. The daemon keeps no transport state: `GET /whoami` reports `transport: "slack"` only informationally (it is read once at startup for the `[worker-identity]` line, nothing branches on it; `chat-transport-state.ts` and its persisted `whoami.transport` were deleted with Telegram). It logs `[chat] Slack only (Telegram removed, pigeon-4ogz.13)` at startup, and ignores leftover `TELEGRAM_*` env with a `[chat] ignoring ...` line. It needs no chat id. Slack channels and posts are opaque integer handles (>= 2^40) in every `messageThreadId`/`messageId` field the daemon stores. The daemon's own env for Slack: `PIGEON_SLACK_ALARM_WEBHOOK_URL` (the `#alerts` incoming webhook for the direct alarm), `PIGEON_SLACK_OWNER_USER_ID` and `PIGEON_SLACK_NOTIFY_OWNER=1` (direct alarm mentions the owner on error alerts; off by default), and `PIGEON_PULL_ALLOWED_USER_IDS`, which is compared with the inbound `senderId` and so must hold the owner's Slack user id.

### Chat egress (chat-transport phase 1, pigeon-lenr; Slack phase 2, pigeon-4ogz)

The worker is the only normal caller of Slack's API. Design:
`docs/plans/2026-11-20-telegram-single-egress-design.md`.

- **Session notifications** (stop, question, swarm, mirror) go through the durable outbox to the worker's `/notifications/send`, as before.
- **Slash-command replies** (`worker/command-reply.ts`) go to the worker's session-free `POST /messages/send` through `WorkerMessageClient`, with a 30s worker-side abort and no fallback. A worker 404 (worker older than the daemon) is logged as an **error**.
- **Operational alerts** (`sendPlainAlert`: `/alert`, the alert drainer, the reconciler, flap detector, watchdog) go through `createAlertNotifier` (`alert-notifier.ts`): worker first (capped at 5s), and when the *worker* fails (not when the provider says 400/429) they are re-sent through the direct alarm (`DirectSlackAlarm`, posting to the `#alerts` incoming webhook) with a `· sent direct; worker: <reason>` suffix, and one `worker-health-fallback` alert per failure kind per hour is recorded. Under 2s of budget a host with a direct path goes direct only.
- `direct-slack-alarm.ts` is the only `daemon/src` file allowed to contain the incoming-webhook host (`hooks.slack.com`). The Slack alarm can post to that one channel only (a thread is ignored, link buttons become `<url|label>` lines). Startup also logs `[alert] direct path: slack=set|unset|INVALID (ignored)`.
- Startup line `[pigeon-daemon] alert delivery: worker+direct-fallback | worker-only | direct-only | UNAVAILABLE`.
- Rollout rule: once a daemon runs this code, the worker must not be rolled back below the `/messages/send` version, or every command reply is lost.

## Media Relay

The daemon mediates bidirectional media relay between the worker's R2 bucket and OpenCode sessions.

### Inbound (Slack -> OpenCode)

When a worker command includes a `media: { key, mime, filename, size }` field:

1. `ingestWorkerCommand` in `command-ingest.ts` fetches the binary via `GET <workerUrl>/media/<key>` (Bearer auth).
2. Converts to a base64 data URI (`data:<mime>;base64,...`).
3. Passes `{ mime, filename, url }` through the adapter chain to the plugin's `/pigeon/direct/execute` endpoint.
4. On fetch failure, throws to skip ack -- the command lease expires and retries.

### Outbound (OpenCode -> Slack)

When a stop notification includes media (files captured by the plugin):

1. `WorkerNotificationService.sendStopNotification` receives `media: Array<{ mime, filename, url }>` where `url` is a data URI.
2. For each file: base64-decodes, uploads to R2 via `POST <workerUrl>/media/upload` (multipart form) with key `outbound/<ts>-<uuid>/<filename>`.
3. Passes `mediaKeys: Array<{ key, mime, filename }>` to `sendNotification` which includes them in the worker's `/notifications/send` body.
4. Failed uploads are silently skipped -- text notification still goes through.

## OpenCode Serve Integration

The daemon communicates with a local `opencode serve` instance for headless session management. Configuration:

- `OPENCODE_URL` env var (e.g. `http://127.0.0.1:4096`) -- no authentication (localhost-only, single-user)
- `OpencodeClient` class in `packages/daemon/src/opencode-client.ts`
- Methods: `healthCheck()`, `createSession(directory)`, `sendPrompt(sessionId, directory, prompt)`, `deleteSession(sessionId)`, `getSessionMessages(sessionId)`, `summarize(sessionId, providerID, modelID)`, `mcpStatus()`, `mcpConnect(name)`, `mcpDisconnect(name)`, `listProviders()`

### Launch / Kill Ingest

Worker commands of type `"launch"` and `"kill"` are handled by dedicated ingest modules in `packages/daemon/src/worker/`:

- `launch-ingest.ts`: checks opencode health, creates session, sends prompt, replies to the chat with session ID. Supports bare project name expansion (e.g. `pigeon` → `~/projects/pigeon`).
- `kill-ingest.ts`: calls `DELETE /session/<id>`, replies to the chat with result
- `compact-ingest.ts`: fetches session messages, extracts the model from the last user message, calls `summarize()`
- `mcp-ingest.ts`: handles `mcp_list` (calls `mcpStatus()`), `mcp_enable` (calls `mcpConnect()`), `mcp_disable` (calls `mcpDisconnect()`)
- `model-ingest.ts`: handles `model_list` (calls `listProviders()`, filters to allowed providers) and `model_set` (validates model, stores as `model_override` on session)
- `quote-command.ts`: handles `quote` commands dispatched by the Poller's `onQuote` callback. Opens a dedicated honkd viewer connection and invokes `_honk/quote` over ACP (via `GooseAcpClient.quote`). Enqueues body post (`qt:`) and answer post (`qa:`) with inline Answer button and `StoredQuote` payload into the outbox (pigeon-14uk).
- `tag-ingest.ts` + `oc-tags.ts`: handle `tag_top` / `tag_list` / `tag_set` / `tag_set_dir` by
  shelling out to the `oc-tags` binary. **These are the only ingest modules that need no
  `OpencodeClient`** -- they talk to a binary, not a session, so they keep working when the
  session's serve is unhealthy. `oc-tags.ts` resolves the binary explicitly (PATH plus the
  well-known nix profile locations, because systemd's PATH contains none of them) and returns
  null when it is absent, which the ingest turns into one legible sentence rather than a
  stack trace or a silent no-op. Arguments are passed as an argv array to `execFile` with no
  shell, and tags/globs from chat are validated before they get there.

All are dispatched by the Poller's command-type callbacks. Acking is handled by the Poller after successful dispatch.

## Swarm IPC

Cross-session messaging between opencode sessions, fixing the prompt_async race architecturally by making the daemon the single writer per target. Delivery is local; a target on another machine is either failed fast or, where switched on, relayed through the worker (below).

- `packages/daemon/src/storage/swarm-schema.ts` -- `swarm_messages` table + indexes
- `packages/daemon/src/storage/swarm-repo.ts` -- `SwarmRepository`, exposed as `storage.swarm`
- `packages/daemon/src/swarm/envelope.ts` -- `<swarm_message v="1">` XML renderer that the receiving session sees in its transcript
- `packages/daemon/src/swarm/registry.ts` -- `SessionDirectoryRegistry` (5min TTL cache of `sessionId → directory` from opencode serve)
- `packages/daemon/src/swarm/arbiter.ts` -- `SwarmArbiter`: per-target queue with at-most-one in-flight `prompt_async`, retry/backoff (`[1s, 2s, 5s, 15s, 60s]`, MAX_ATTEMPTS=10)

The arbiter ticks every 500ms, finds targets with ready (`queued`, `next_retry_at <= now`) messages, drains each in parallel but each target serialized internally via an in-process `inflight: Map<target, Promise>`. On success: `markHandedOff`. On failure: `markRetry` (or `markFailed` after MAX_ATTEMPTS).

Boots conditionally on `opencodeClient && config.opencodeUrl` in `index.ts`. Without `opencodeUrl`, the routes still accept POSTs (messages accumulate in `state='queued'`) but no arbiter drains them.

The opencode-plugin exposes a companion tool (`swarm.read`) that calls `GET /swarm/inbox` on behalf of the calling session — see `opencode-plugin-architecture`.

Senders use the plugin's `swarm_send` tool (the `pigeon-send` / `opencode-send` CLIs were removed in workstation `91d1a91`). A target on another machine fails on the first attempt with an owner-naming `delivery.failed` (`swarm-architecture`, Arbiter → Locality), unless the cross-machine relay is on.

**Cross-machine relay (pigeon-k0qn Phase 2), off by default in code, on in the host configs of cloudbox, devbox and macbook.** `PIGEON_SWARM_RELAY_SEND=1` makes the arbiter POST a remote target's row to the worker (`worker/relay-client.ts`) instead of failing it. `PIGEON_SWARM_RELAY_ACCEPT_FROM=<machine,…>` makes the poller accept relayed messages from those machines. They arrive in the poll response's `swarm` array, and `swarm/relay-receiver.ts` inserts and acks them before that poll's command is dispatched. Late failures of relayed-in rows go back through `swarm/relay-fail-sender.ts`, and `storage/relay-inbound-repo.ts` records which rows arrived by relay. The poller also proxies `GET /sessions/remote` for daemon `GET /swarm/remote-sessions` (`swarm_list remote: true`). cloudbox, devbox and macbook set both since `pigeon-k0qn.11`. Full mechanics: `swarm-architecture` → "Cross-Machine Relay"; ops: `swarm-operations`.

Full details in the `swarm-architecture` skill (schema columns, route bodies, arbiter algorithm, race-fix proof).

## Integration Flow

### Stop Flow

1. Session start hits daemon route and writes session row.
2. Daemon registers session with worker (via Poller's `registerSession`).
3. Plugin POSTs to daemon `/stop` with `session_id`, `event`, `message`, `summary`.
4. Daemon generates stable `notification_id = s:{sessionId}:{now}`.
5. Daemon mints token, formats notification, stores in outbox with `kind: "stop"`. Returns HTTP 202.
6. Background OutboxSender delivers to the chat with retry (same as question flow).
7. Worker delivers reply/callback as a command queued in D1.
8. Daemon polls, receives command, routes through adapter.

### Question Flow

1. AI calls the `question` tool in OpenCode.
2. Plugin receives `question.asked` event, enqueues in-memory retry queue (bypasses circuit breaker), calls `sendQuestionAsked` with 3s timeout.
3. Plugin POSTs to daemon `/question-asked` with `session_id`, `request_id`, `questions`.
4. Daemon generates stable `notification_id = q:{sessionId}:{requestId}`.
5. Daemon stores pending question, mints session token, creates outbox row (all in one SQLite operation).
6. Daemon returns 202 `{ok: true, deliveryState: "accepted", notificationId}` immediately.
7. Background OutboxSender (5s interval) reads queued entries, sends via worker's `/notifications/send` with `notificationId` for idempotency.
8. On success: marks `sent`. On failure: retries with backoff (5s, 10s, 30s, 60s, 120s). Terminal failure after 10 attempts or 15 minutes.
9. Worker deduplicates by `notificationId` -- if already delivered, returns `{ok: true, deduplicated: true}` without calling the chat provider again.
10. User taps a button (`cmd:TOKEN:q0`) or replies with custom text (in a thread under the question's post).
11. The Slack ingress (`/slack/<machine>/interactivity` for a button, `/events` for a typed answer) hits the worker, which resolves session and queues command in D1.
12. Daemon polls, receives command. Command-ingest detects a pending question for the session:
    - Button press (`q0`, `q1`, ...): translates index to the original option label.
    - Custom text: uses the raw text as the answer.
13. **Single-question path**: daemon delivers the answer to the plugin via `DirectChannelAdapter.deliverQuestionReply()`.
14. **Multi-question wizard path**: daemon advances the wizard step, edits the chat message in-place to show the next question (via `POST /notifications/edit`). On the final step, all accumulated answers are delivered as a single `deliverQuestionReply` call with `answers: string[][]`.
15. Plugin calls OpenCode's `/question/{requestId}/reply` API to unblock the question tool.
16. If the user already answered locally, stale button presses return "This question has already been answered." Stale wizard versions (button from a previous step) are silently dropped.

### Swarm Send Flow

1. Sender (an opencode session) calls the plugin's `swarm_send` tool.
2. The tool POSTs to daemon `/swarm/send` with `{from, to, kind, priority, payload, [reply_to], [msg_id]}`.
3. Daemon validates, mints `msg_id` if not caller-supplied, and routes insertion through `bankOrInsertSwarmMessage(...)`:
   - **Banked pull session**: if the target is a pull-mode session (`goose-pull`) that opted into swarm banking (`pull_sources` contains `"swarm"`), the message is banked in `pull_inbox` (`source: 'swarm'`), a chat notice is enqueued only when registered with `notify: true` (default is quiet), and the daemon returns HTTP 202 `{accepted: true, msg_id, banked: true}` immediately. Delivery bypasses `SwarmArbiter` entirely. (Payloads over 4000 code points are refused with 413).
   - **Standard session**: calls `storage.swarm.insert(...)`, enqueues best-effort chat (topic or channel) mirror notice (outbox `kind='swarm'`, `w:<msg_id>`), and returns HTTP 202 `{accepted: true, msg_id}` immediately.
4. For standard sessions, background `SwarmArbiter` (500ms tick) finds ready messages: `storage.swarm.listTargetsWithReady(now)`.
5. For each ready target (in parallel), `drainTarget` collapses concurrent calls onto a single in-flight promise (the at-most-one-in-flight invariant per target).
6. Inside the per-target drain: pop one ready msg → `localityOf(target)` (remote → relay to the worker if `PIGEON_SWARM_RELAY_SEND=1` and the row is relayable, otherwise fail now; unknown → retry) → `registry.resolve(target)` (cached `sessionId → directory`) → `renderEnvelope(...)` → `opencodeClient.sendPrompt(target, directory, envelopeXml)` → `storage.swarm.markHandedOff(...)`.
7. On failure: `storage.swarm.markRetry` with exponential backoff (or `markFailed` after MAX_ATTEMPTS=10).
8. Receiver agent sees the next user-message turn as the `<swarm_message>` XML envelope. It can also call the `swarm.read` opencode tool to fetch its full inbox (`GET /swarm/inbox?session=<own-id>[&since=<msg_id>]`).

### Session Reaper

A background hourly timer (`session-reaper.ts`, started in `index.ts`) cleans up stale sessions:

1. Lists sessions whose `last_seen` is older than `SESSION_TTL_MS` (1 week).
2. For each: removes it from local storage and unregisters it from the worker. Its opencode transcript is kept: `index.ts` passes no `deleteSession`.
3. Runs `cleanupExpired` for fully expired session records.
4. **Ownership refresh (pigeon-k0qn.5).** Re-registers each live, unpinned session with the worker once the reaper's in-memory record of its last refresh is 20h old (a restart refreshes everything), at most 100 per cycle. This keeps D1 `sessions.machine_id`, which routes cross-machine relays, from going stale and being claimed by another machine. A `409 owned_by_other_machine` raises a plain alert, once per session per daemon lifetime. Pinned (topic-bound goose-acp) rows are re-registered every cycle instead.

### Dead Session Cleanup

When `command-ingest.ts` detects a connection error (ECONNREFUSED, timeout, fetch failed, etc.) during command delivery, it removes the session from local storage. This prevents repeated delivery attempts to a dead plugin process -- subsequent commands get a clear "Session not found" instead.

## Future Improvement: Long Polling

Long polling at the Worker level would reduce daemon HTTP traffic. Not needed at current scale. See [design doc](docs/plans/2026-03-14-d1-polling-architecture-design.md).

## Verify

```bash
npm run --workspace @pigeon/daemon typecheck
npm run --workspace @pigeon/daemon test
```

Expected:

- typecheck passes
- tests pass
