---
name: worker-architecture
description: Use when you need to understand worker architecture, endpoint flow, and command routing behavior before making changes
---

# Pigeon Worker Architecture

## When To Use

Use this skill when you need system-level understanding before debugging, deployment, or parity checks.

## Overview

`@pigeon/worker` is a Cloudflare Worker backed by D1 (serverless SQLite).

- Worker script: `packages/worker/src/index.ts`
- D1 operations: `packages/worker/src/d1-ops.ts`
- D1 schema: `packages/worker/src/d1-schema.sql`
- Runtime state: D1 database `pigeon-router`
- Chat transport: Slack, the only one (Telegram was deleted, `pigeon-4ogz.13`): `src/slack.ts` the only door to Slack's API, `src/slack-inbound.ts` ingress, `src/chat/slack-*.ts` config/render/transport/verify, behind the `ChatTransport` seam in `src/chat/`. A machine can post when a `SLACK_WORKSPACE_<MACHINE>` secret exists for it, else `/notifications/send` answers it `503 no_transport` (`GET /whoami` reports `transport: "slack"`, informational); see AGENTS.md "Which workspace a machine is in". All four machines (devbox, cloudbox, gamebox, macbook) are on Slack.

## Core Flow

1. Session registers (`/sessions/register`) with `sessionId -> machineId`
2. Notification sent (`/notifications/send`) to the chat (Slack) and mapped as `chat_id + message_id -> sessionId + token` (on Slack both ids are handles, below)
3. User replies or types: Slack Events API / slash command / button (`POST /slack/<machine>/{events,commands,interactivity}`)
4. Worker resolves session, queues command in D1 `commands` table
5. Daemon polls `GET /machines/:id/next`, receives command, delivers to plugin
6. Daemon acks via `POST /commands/:id/ack`, command marked `done`

## Token Handling

When the daemon sends a notification with inline buttons, the `callback_data` contains the daemon's token as `cmd:TOKEN:action`. The worker's `/notifications/send` handler **extracts this token** from the first button's `callback_data` and stores it in the `messages` table (instead of generating its own). This ensures that when the user clicks a button, the worker can look up the token and resolve it to the correct session.

If no `cmd:TOKEN:action` pattern is found in the `replyMarkup` (e.g. plain text notifications), the worker generates a fresh random token. See `extractTokenFromCallbackData()` in `notifications.ts`.

## R2 Media Bucket

The worker binds an R2 bucket (`MEDIA`, bucket `pigeon-media`) for bidirectional media relay between the chat and OpenCode sessions.

- Binding: `env.MEDIA` (configured in `wrangler.toml`)
- Key format: `{direction}/{timestamp}-{id}/{filename}` where direction is `inbound` or `outbound`
- TTL: 24 hours -- expired objects cleaned by hourly cron (`cleanupExpiredMedia` in `media.ts`)
- Max file size: 20 MB

### Media Endpoints

- `POST /media/upload` (Bearer) -- multipart form with `key`, `mime`, `filename`, `file` fields. Returns `{ ok, key }`.
- `GET /media/<key>` (Bearer) -- returns raw binary with `Content-Type` and `Content-Disposition` from R2 metadata.

### Inbound Flow (Slack -> R2)

`slack-inbound.ts` takes up to 10 `files[]` of a message, downloads each `url_private_download` from `files.slack.com` with the bot token (20 MB each, no redirects) in `ctx.waitUntil` after the ack, stores it in R2 as `inbound/<ts>-<id>/<filename>` and queues one command per file; a failure is posted in the channel. A photo with either dimension above `MAX_IMAGE_DIMENSION` (1568px) is replaced by the largest Slack thumbnail within it, and skipped if none fits (the text command still goes through); this avoids Anthropic's 2000px multi-image limit and the latency penalty for larger images (`pickSlackFile`). A `MediaRef { key, mime, filename, size }` is serialized as `media_json` in the `commands` row, and the poll response includes `media: { key, mime, filename, size }` in the command payload. See `docs/plans/2026-03-08-inbound-image-sizing-design.md` for the original sizing reasoning (written for Telegram's photo variants).

### Outbound Flow (R2 -> Slack)

1. Daemon uploads media via `POST /media/upload` with key `outbound/<ts>-<uuid>/<filename>`.
2. `POST /notifications/send` accepts an optional `media: Array<{ key, mime, filename }>` field.
3. Worker fetches each key from R2 and uploads it (`files.getUploadURLExternal` / `files.completeUploadExternal`) into the text post's thread (the transport's `sendPhoto` for images, `sendDocument` for other types).
4. Media posts are stored in the `messages` table for reply routing.

## D1 Tables

- `commands`: command delivery queue with lease-based polling (pending/leased/done lifecycle)
- `sessions`: session-to-machine registry
- `messages`: chat message mapping for reply routing (`chat_id + message_id -> session + token`). Includes `notification_id TEXT` (nullable, unique index where not null) for idempotent notification delivery -- if a `notificationId` is provided on `/notifications/send` and already exists in this table, the request is deduplicated without calling the provider again.
- `machines`: daemon last-poll-at tracking for online detection
- `machine_credentials`: hashed per-machine keys (pigeon-k0qn.8)
- `swarm_relay`: cross-machine swarm relay items, message and failure (pigeon-k0qn.5)
- `machine_relay_accept`: which senders each machine accepts relays from, from its poll header
- `remote_launch`: cross-machine remote launch items and result receipts (pigeon-k0qn.17)
- `machine_launch_accept`: which machines a target accepts remote launches from, from its poll header
- `slack_conversations`, `slack_posts`: Slack handles (>= 2^40) to channel / channel + ts, per team (pigeon-4ogz.3). `slack_posts` rows live 30 days (swept hourly). Apply the schema before creating any `SLACK_WORKSPACE_<MACHINE>` secret.
- `slack_seen_events`: Slack `event_id` dedup for the Events API (pigeon-4ogz.4), 48 h, swept by the Slack-gated cron. Inserted in one `db.batch` with the command, so a retried event is a 200 duplicate.
- `slack_quotes`: answer-modal data for `/quote` posts (pigeon-14uk). Kept 7 days, swept hourly by the Slack-gated cron.
- Slack rows also live in the shared tables (`topics`, `named_topics`, `named_topic_bindings`, `messages`, `commands`) under `chat_id = 'slack:<teamId>'`; the integer `message_thread_id` / `message_id` columns hold handles that `slack_conversations` / `slack_posts` map to Slack ids. So a "topic" is a channel, and the unthreaded target is that workspace's `#alerts` (a `named_topics` row with the reserved key `_alerts`).

## Endpoint Contracts

- `GET /health` -> `ok`
- `GET /machines/:id/next` (Bearer) -> poll for next command (204 if none, JSON if available). With a machine credential and `X-Pigeon-Swarm-Relay: accept=<machine,...>; launch=<machine,...>; failures=1`, the response also carries `swarm: [...]` relay items and `launches: [...]` remote launch/result items (a 204 becomes `200 {swarm, launches}`).
- `POST /swarm/relay`, `/swarm/relay/ack`, `/swarm/relay/fail` (machine credential only) -> cross-machine swarm relay. Contract: design §3.2 (`docs/plans/2026-10-20-cross-machine-swarm-design.md`), decisions `docs/plans/2026-10-22-worker-relay.md`.
- `POST /launch/relay`, `/launch/relay/ack` (machine credential only) -> cross-machine remote launch queuing, leasing, and settling. Contract: design §2 (`docs/plans/2026-10-29-remote-launch-design.md`).
- `POST /commands/:id/ack` (Bearer) -> acknowledge a command (mark done)
- `GET /sessions` (Bearer) -> JSON list of session rows
- `POST /sessions/register` (Bearer) -> upsert session
- `POST /sessions/unregister` (Bearer) -> remove session
- `POST /topics/lookup` (Bearer) `{sessionIds: string[]}` (0-50) -> `{topics: {[sessionId]: {chatId, messageThreadId, state, url?} | null}}` (`url` only on Slack rows: the channel's archive link, `null` if unbuildable). Read-only view of the `topics` table; `null` = no topic (topics are created lazily). Used by the daemon's `/alert` link buttons.
- `POST /topics/rename` on a Slack row renames the channel and its topic line (the edit carries the row's session id); `POST /topics/named*` on Slack creates channels (`channelKey` becomes the name) and refuses `_`-prefixed keys.
- `POST /topics/named` (Bearer) `{chatId, key, name, staleThreadId?}` -> `{chatId, messageThreadId, created}`. Find-or-create a caller-keyed channel (D1 `named_topics`, exempt from the orphan-closer and reaper). `staleThreadId` reports a thread deleted out of band and gets a new topic. Every non-200 means "post to `#alerts`" to the daemon.
- `POST /topics/named/bind` (Bearer) `{chatId, key, name, sessionId}` -> `{chatId, messageThreadId, created, bound: true, sessionId}`; `409 session not registered` when `sessions` has no row. Plain messages typed in the bound topic route to that session (D1 `named_topic_bindings`; slash commands do not follow bindings).
- `POST /topics/named/unbind` (Bearer) `{sessionId}` -> `{unbound: n}` (0 is success).
- `POST /notifications/send` (Bearer) -> send a chat message (a machine goes to its own `slack:<team>` whatever `chatId` it sent, which is optional: one channel per session, `#alerts` unthreaded; a machine with no workspace gets `503 no_transport`; optional `notifyOwner` (flags the post; the owner mention is applied only when its category, `questions` for a `q:` notificationId else `errors`, is listed in the `SLACK_NOTIFY_OWNER` var, default none; named channels and `#alerts` follow the `named`/`alerts` categories; never a broadcast); `rich.dialect: "slack"` for a markdown block; every provider failure adds top-level `errorClass`) + store mapping; optional `media[]` uploads files into the post's thread; optional `quote` (StoredQuote object stored in `slack_quotes` before posting when a `quote:<id>` button is in `replyMarkup`; pigeon-14uk); optional `notificationId` enables idempotent delivery (returns `{ok: true, messageId, deduplicated: true}` if already delivered, without calling the provider)
- `POST /notifications/edit` (Bearer) -> edit an existing chat message by `notificationId`; looks up `(chat_id, message_id)` from the `messages` table. Used by the daemon for wizard step transitions. A Slack row is editable only by a machine of that team (403 otherwise); with the team's secret deleted it is a transient failure with no Slack call.
- `GET /whoami` adds `transport: "slack"` for a machine with a workspace (informational). `POST /messages/send` routes by the stored address and returns `chatId`; a numeric `chatId` there is a 403. `POST /topics/unpin` is gone (404).
- `POST /media/upload` (Bearer) -> upload file to R2 (multipart form)
- `GET /media/<key>` (Bearer) -> download file from R2
- `POST /slack/<machine>/events`, `/commands`, `/interactivity` (no bearer: Slack's v0 `X-Slack-Signature`, checked against that machine's `signingSecret` on the raw body, +-5 min, else 401; then `team_id`/`api_app_id` (403; skipped for `url_verification`), then the owner: anyone but `ownerUserId` gets a silent 200). A machine with no `SLACK_WORKSPACE_<MACHINE>` secret gets the router's ordinary 404. Events: only `message` with no subtype, `file_share` or `thread_broadcast`, no `bot_id`; session resolution is thread parent (`slack_posts` -> `messages`) -> the channel's `topics` row -> a bound named channel; an unbound named channel (incl. `#alerts`) gets a rate-limited hint. Interactivity handles action buttons (including `quote:<id>` opening the answer modal via `views.open`) and `view_submission` (`quote_answer` modal composing the prompt and queuing an `execute` command with `senderId`, posting a `🧑 via /quote` channel copy). `src/slack-inbound.ts`.

## Chat Commands

Where a command is typed: in the session's Slack channel (or anywhere, with an explicit session id). Slack app slash commands do not work inside a thread. `/rename` is a Slack built-in, so it is `/retitle` (`SLACK_APP_COMMANDS` in `slack-inbound.ts`); the parsers are shared (`src/chat/commands.ts`). `/kill /interrupt /compact /mcp /model /quote` take an optional session id (full id, or a unique prefix of at least 8 characters after `ses_`/`gse_`; ambiguous is refused with the candidates), which is how they work from `#alerts`. Where this section says "reply to a notification", read "typed in the session's channel".

### `/launch <machine> <directory> [--tag <tag>] <prompt>`

Starts a headless OpenCode session on a remote machine.

1. Worker parses machine, directory, optional `--tag`, and prompt via `launch-command.ts`.
   `--tag` is recognised ONLY as the first token of the prompt tail; a malformed
   `/launch` is answered with `LAUNCH_USAGE_TEXT` and never falls through to the
   plain-message path, where the typo would become a prompt in a live session.
2. Checks if the machine has polled recently (within 30s); replies "machine offline" if not.
3. Queues a `"launch"` type command in D1. The tag rides `metadata_json`; `command` stays the prompt.
4. Daemon picks it up on next poll. Poll response: `{ commandType: "launch", commandId, directory, prompt, tag?, chatId }`
5. Daemon's `launch-ingest.ts` creates a session via `OpencodeClient.createSession()`, sends the prompt, then
   (last, best-effort) runs `oc-tags set <tag> <session-id>`, and replies to the chat with the
   session ID plus a `🏷` line naming either oc-tags' own confirmation or a failure REASON.
6. The pigeon plugin in opencode-serve detects the new session and registers it with the worker via `/sessions/register`.

### `/kill <session-id>`

Terminates a running OpenCode session.

1. Worker looks up the session in the `sessions` table to find the `machine_id`.
2. Replies "not found" if session doesn't exist, "machine offline" if not recently polled.
3. Queues a `"kill"` type command in D1.
4. Daemon picks it up. Poll response: `{ commandType: "kill", commandId, sessionId, chatId }`
5. Daemon's `kill-ingest.ts` calls `OpencodeClient.deleteSession()` and replies to the chat with the result.

### `/compact` (reply-based)

Summarizes a session's conversation to reduce context.

1. User types `/compact` in the session's channel, or `/compact <session-id>`.
2. Worker resolves the session from the replied-to message via `messages` table lookup.
3. Queues a `"compact"` type command in D1.
4. Daemon's `compact-ingest.ts` fetches session messages, finds the last user message's model, and calls `OpencodeClient.summarize()`.

### `/mcp list|enable|disable <args>`

Manages MCP server connections for a session.

- `/mcp list <session-id>`: lists all MCP servers with status (connected, disabled, failed, needs_auth).
- `/mcp enable <server> <session-id>`: connects (or reconnects if already connected) an MCP server.
- `/mcp disable <server> <session-id>`: disconnects an MCP server.

All three variants check the session exists and the machine is online before queuing. Daemon's `mcp-ingest.ts` calls `OpencodeClient.mcpStatus()`, `mcpConnect()`, or `mcpDisconnect()`.

### `/model <args>`

Lists or sets the model for a session.

- `/model <session-id>`: lists available models from the configured provider allowlist (default `anthropic`, `openai`; extendable per-device via the `PIGEON_ALLOWED_PROVIDERS` env var, e.g. to add `google-vertex` and `google-vertex-anthropic`) with the current default.
- `/model <provider/model> <session-id>`: validates the model exists, then stores it as a `model_override` on the session in daemon SQLite.

The override is applied on subsequent command deliveries -- `command-ingest.ts` reads it and passes it through the adapter as `metadata.model`. The plugin includes it in the `prompt_async` request body.

### `/tag [args]`

Tags opencode sessions for the `oc-tags` list-price chart. Parsing lives in `tag-command.ts`
(`parseTagArgs`), which is a pure module so the grammar is testable without the ingress.

- `/tag` (or `/tag top`, the oc-tags CLI's own name for it) -> `tag_top`: the untagged
  backlog, ranked by dollars.
- `/tag list` -> `tag_list`
- `/tag <tag>` -> `tag_set` against the session the message replies to / whose topic it is in.
- `/tag <session-id> <tag>` -> `tag_set` against that session.
- `/tag dir ...` is answered with a removal notice and never queued: oc-tags dropped
  directory-glob tag rules.

Two things about this command are unlike the others:

- **Malformed input is answered with usage, never forwarded.** Most slash commands either
  match their regex or fall through to the plain-message path (`/rename` is the other
  exception -- bare `/rename` also answers with usage). For `/tag` that fallthrough would
  inject a typo'd command as a *prompt* into a live session, so the `/tag` branch matches
  greedily (`/^\/tag(?:\s+([\s\S]*))?$/`) and terminates. The usage reply is sent BEFORE
  session resolution, so a typo answers even from a chat with no session attached.
- **`tag_set` carries two session ids.** `commands.session_id` is the CONTEXT session
  (routing to a machine, unread badge); the session being tagged is `targetSessionId` in
  `metadata_json`. They differ whenever the backlog view is used as intended, which is to
  tag some session other than the one you are chatting with. `poll.ts` deliberately does
  NOT fall back to the context session when that metadata is absent — tagging the wrong
  session silently is worse than the daemon rejecting an absent id out loud.

  What this does not yet do is check that `targetSessionId` lives on the machine the
  command routed to. `oc-tags set` accepts any id and upserts it, so tagging a session from
  another machine's backlog succeeds, says so, and writes a dead row (`pigeon-15va`). Today
  that stays legible only because oc-tags is installed on one machine.

`/tag` still resolves a session (via `resolveReplySession`) even for the forms that do not
act on one. That is not ceremony: oc-tags reads a single machine's `opencode.db`, so
"whose backlog?" is a real question, and the session the message arrived in is the only
answer the user actually chose.

### `/quote [<session-id>] [full] [prev|<N>]`

Quotes recent assistant turns from a goose session for interactive answering via Slack modal dialog (pigeon-14uk). Goose sessions only.

1. Worker parses `/quote` syntax (`QuotePick`: `since` (default), `prev`, `last N`; optional `full`/`all` flag; optional `<session-id>`).
2. Resolves session (topic channel, bound coordinator channel, or explicit session id). Checks machine online.
3. Replies ephemerally: `⏳ Quoting <pick> for <label>. The trim can take a minute or two; the quote will be posted here.`.
4. Queues a `"quote"` type command in D1 with `metadataJson: {pick, full}`.
5. Daemon poller dispatches to `createQuoteHandler`, which opens a honkd viewer connection and invokes `_honk/quote` over ACP.
6. Daemon enqueues body post (`qt:<sessionId>:<cmdId>`) and answer post (`qa:<sessionId>:<cmdId>`) with inline "Answer" button (`quote:<cmdId>`) and `StoredQuote` payload into the outbox.
7. Worker receives `/notifications/send`, stores the quote payload into D1 `slack_quotes` (7-day TTL), and posts to Slack.
8. Tapping "Answer" checks owner and opens the answer modal via `views.open` within Slack's 3-second trigger window.
9. Modal submission (`view_submission`, callback_id `quote_answer`) validates non-blank answers, enforces ≤35,000 chars, dedupes on view id in `slack_seen_events`, re-resolves the target session from channel handle, queues the composed prompt as `execute` with `metadataJson.senderId`, returns `{response_action: "clear"}`, and in `ctx.waitUntil` posts the `🧑 via /quote\n<text>` copy to the channel.

## Command Types

`CommandType = "execute" | "launch" | "kill" | "interrupt" | "compact" | "mcp_list" | "mcp_enable" | "mcp_disable" | "model_list" | "model_set" | "tag_top" | "tag_list" | "tag_set" | "quote"` (the `commands.command_type` values; the session ones are `SessionCommandType` in `src/chat/commands.ts`)

- `execute`: regular command injection into an existing session (default)
- `launch`: create a new headless session + send initial prompt
- `kill`: terminate an existing session via opencode API
- `compact`: summarize/compact a session's conversation
- `mcp_list`: list MCP servers with connection status
- `mcp_enable`: connect (or reconnect) an MCP server
- `mcp_disable`: disconnect an MCP server
- `model_list`: list available models from allowed providers
- `model_set`: set a per-session model override
- `tag_top`: list untagged sessions ranked by list-price dollars
- `tag_list`: list tags defined so far
- `tag_set`: tag one session (`command` = tag, `metadata_json.targetSessionId` = session tagged)
- `quote`: quote goose session turns via honkd `_honk/quote`, store quote data, and post with modal Answer button (pigeon-14uk)
- `tag_set_dir`: removed. The worker no longer creates it; the daemon still acks a stale
  queued row with a removal reply, so a deploy-skew leftover is not redelivered for 24h.

## Command Delivery (Lease-Based)

- Commands are inserted with `status = 'pending'`
- `GET /machines/:id/next` atomically sets `status = 'leased'` and `leased_at = now`
- `POST /commands/:id/ack` sets `status = 'done'` and `acked_at = now`
- If a leased command is not acked within 60 seconds, it becomes available again (lease expires)
- Hourly cron cleans up: acked commands older than 1 hour, stuck commands older than 24 hours

## Remote Launch (pigeon-k0qn.17)

Cross-machine remote session launching (`docs/plans/2026-10-29-remote-launch-design.md`).

- **Routes:** `POST /launch/relay` (queue launch) and `POST /launch/relay/ack` (settle launch or result). Machine credentials only.
- **Tables:** `remote_launch` (launches and result receipts) and `machine_launch_accept` (target's allowed requester list).
- **Header token:** `X-Pigeon-Swarm-Relay: ...; launch=<machine,...>` configures target accept list.
- **Poll hand-out:** `GET /machines/:id/next` returns at most 1 launch and up to 20 result rows in `launches: [...]`.
- **Expiry:** 15-minute TTL. Expired while queued -> `never_collected` (refused result); while leased -> `unconfirmed`. Runs scoped to machine from the requester's and target's poll (`runLaunchExpiry`), with the hourly cron as a backstop. Late `launched` acks atomically correct expired rows. Retention: 7 days.

## Cron

- Schedule: `0 * * * *` (hourly)
- Handler: `scheduled()` in `index.ts` calls:
  - `cleanupExpiredMedia(env)` -- deletes R2 objects older than 24 hours
  - `cleanupCommands(env.DB)` -- deletes old acked and stuck commands from D1
  - `runRelayExpiry(env.DB)` -- expires uncollected relays and prunes past retention
  - `runLaunchExpiry(env.DB)` -- expires overdue remote launches and prunes past retention
  - `sweepSlackPosts(env.DB)` and `sweepSlackSeenEvents(env.DB)` -- delete `slack_posts` older than 30 days (5000 per tick, never the `_seed` row) and `slack_seen_events` older than 48 h; run only when some `SLACK_WORKSPACE_*` secret exists, best-effort
  - `sweepSlackQuotes(env.DB)` -- delete `slack_quotes` older than 7 days (5000 per tick); runs only when some `SLACK_WORKSPACE_*` secret exists, best-effort (pigeon-14uk)
  - the topic reaper: Slack rows are archived by the orphan-closer and forgotten (no provider call) by the reaper

## Future Improvement: Long Polling

Long polling at the Worker level (`GET /machines/:id/next?timeout=25`) would reduce daemon HTTP traffic from ~17K/day to ~3.5K/day per daemon. Workers support up to 30s request duration on the free plan. Not needed at current scale.

## Verify

Run:

```bash
npm run --workspace @pigeon/worker test
npm run --workspace @pigeon/worker typecheck
```

Expected:

- tests pass
- typecheck passes
