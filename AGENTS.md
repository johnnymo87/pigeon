# Pigeon Agent Guide

This repo uses agent skills in `.agents/skills`.

Use this file as the quickstart and table of contents for agent-facing docs.

## Quickstart

- Install deps: `npm install`
- Run all tests: `npm run test`
- Run all typechecks: `npm run typecheck`
- Worker package path: `packages/worker`
- Daemon package path: `packages/daemon`
- Worker health (deployed): `curl https://ccr-router.jonathan-mohrbacher.workers.dev/health`
- Daemon health (local): `curl http://127.0.0.1:4731/health` (anonymous by design)
- Swarm route exists (local): `curl -s -X POST -H 'content-type: application/json' -H "Authorization: Bearer $(cat /run/secrets/pigeon_daemon_auth_token)" http://127.0.0.1:4731/swarm/send -d '{}'` → expect `{"error":"from is required"}` (NOT 404)
- Deploy worker: `npm run --workspace @pigeon/worker deploy`
- Deploy daemon: `scripts/deploy-daemon.sh` on each machine (pull, `npm install` under the daemon's own node, restart, poll `/health`; `--dry-run` first). Never a bare `npm install` for a deploy: `better-sqlite3` is native and must match the service's node. See [cross-device-deployment](.agents/skills/cross-device-deployment/SKILL.md).
- **D1 is on the Workers Free plan: 100k rows written a day, then every D1 call errors until 00:00 UTC.** Check a day with `npx wrangler d1 info pigeon-router` (`rows_written_24h`) and attribute it with `npx wrangler d1 insights pigeon-router --sort-by writes --timePeriod 1d`. Each index on a table adds a row written per insert. The poll heartbeat is throttled for this reason (`pigeon-wl7a`, updated in `pigeon-xpfl` for 25s long polling): `touchMachine` rewrites `machines.last_poll_at` only when it is 15s old, and a machine counts as offline after 90s (`packages/worker/src/machine-liveness.ts`, which states the rule tying the two together). Plan bulk deletes (a purge) against that cap.

### Heavy commands and your serve's memory cgroup

On cloudbox an agent's bash command runs in its own systemd scope
(`oc-agent.slice`, `MemoryMax=10G`), isolated from the `opencode serve` that spawned it.

**This changed on 2026-08-11** (workstation PR #349). Commands containing a bare `git`
token used to be *exempted* from that scoping — they ran inside the serve's own cgroup
(`MemoryMax=14G`, `OOMPolicy=stop`, shared with every peer session on that port), because
rewriting the command text would have blinded opencode's `git ... : deny` permission rules.
The wrap now happens at spawn time instead of by rewriting the command, so the deny globs
still match **and** every command is scoped, `git` included. The old exemption is gone.

Two consequences worth keeping in mind:

- An OOM in *your* scope now reports **exit 137** and kills only your command. Retrying
  unchanged will fail identically; reduce parallelism instead (`--maxWorkers`, fewer jobs).
- The historical hazard this section was written for — `OOMPolicy=stop` on the serve cgroup
  taking out the plugin, so `session.idle` never fires and chat notifications stop
  **silently**, looking like a pigeon bug rather than an OOM (`pigeon-8bif`) — no longer
  applies to normal agent commands. It still applies if you ever see the wrapper's
  `WARNING: ... running UNSCOPED` line, which means the scoping degraded.

Splitting `git` from an install or test run into two bash calls is still good hygiene, and
costs nothing:

```bash
git pull --ff-only          # call 1 — unscoped, but trivial
npm install && npm run test # call 2 — scoped and capped
```

The suite itself is modest (~1.0 GiB peak, measured cold and warm), so this is about not
adding load to a cgroup that may already be near its ceiling — not about the suite being
large. On macOS/devbox there is no such scoping at all, and everything runs unscoped.

## Work in a Worktree, Not the Primary Root

**In this repo the primary checkout is production.** `pigeon-daemon.service`
runs `tsx` directly against `/home/dev/projects/pigeon`:

```
WorkingDirectory=/home/dev/projects/pigeon/packages/daemon
ExecStart=... node .../tsx/dist/cli.mjs /home/dev/projects/pigeon/packages/daemon/src/index.ts
```

Whatever is checked out at that root is what runs at the next restart, and the
documented deploy procedure ([cross-device-deployment](.agents/skills/cross-device-deployment/SKILL.md))
is `git pull` there followed by a service restart. So an uncommitted edit or an
unpushed commit at the root is not untidiness — it is a change to production
that nobody reviewed, waiting for the next deploy to pick it up.

**This already happened.** On 2026-08-11 a session committed `300304d`
(`pigeon-ud6s`) directly onto local `main` at the root — unpushed, no branch, no
PR. It sat there while `origin/main` moved on and was found only because a third
session needed to pull for a deploy; it has since been rescued onto
`pigeon-ud6s-300304d`. The same day, another session edited eight files at the
root. Pigeon had 13 worktrees in active use at the time: the convention was not
missing, it was unenforced.

Start work with:

```bash
work <slug>     # creates ~/projects/pigeon/.worktrees/<slug> off origin/main
```

On **cloudbox**, a `pre-commit` hook refuses commits made at the primary root of
`pigeon`, `mono` and `workstation`. On devbox and macOS the hook is not
installed, so there the rule is convention only — follow it anyway. If the hook
blocks you:

1. **No local changes yet** — just `work <slug>` and commit there.
2. **You already have uncommitted changes at the root** — copy them forward.
   **Never `git stash` in the root**; it moves every session's changes, not just
   yours, and has already destroyed a peer session's uncommitted database.
   ```bash
   work <slug>
   p=$(mktemp /tmp/wg.XXXXXX.diff)
   # `diff HEAD` (not bare `diff`) so STAGED work is included; --binary so
   # binary files survive the round trip.
   git -C ~/projects/pigeon diff HEAD --binary > "$p"
   git -C ~/projects/pigeon/.worktrees/<slug> apply "$p"
   # Untracked files are NOT in that diff -- list and copy them by hand:
   git -C ~/projects/pigeon status --porcelain | grep '^??'
   ```
   The root is shared, so that diff may contain another session's work as well
   as yours. Check before cleaning anything up there, and only once your
   worktree commit exists.
3. **Genuine hotfix that must land at the root** — `git commit --no-verify` is
   supported, not a transgression. Say why in the commit message.

The hook blocks *commits*, not *edits*, and `cherry-pick`/`revert`/`merge`/`rebase`
all bypass it. The `merge` bypass is load-bearing here specifically: `git pull`
at this root is the deploy step. So the hook is a backstop, not a guarantee —
the convention above is what actually keeps production clean.

A read-only detector (`trunk-drift-detector`, every 30 minutes on cloudbox)
pages the chat (`#alerts`) when any primary root is sitting on commits that exist on no
remote, or has tracked edits while parked on trunk. If you get such an alert for
pigeon, move the work into a worktree; do **not** reset, stash or clean the root.

## Architecture

Pigeon is a chat bot that routes commands to machines running Goose (OpenCode was retired in
`workstation-i0hi.15`: `packages/opencode-plugin`, `opencode-client.ts`, `opencode-direct/`, and
serve-pool `routing/` were deleted). The chat is Slack on all four machines (devbox, cloudbox, gamebox,
macbook): one personal Slack workspace per machine, one channel per session. Slack is the only
transport; Telegram was deleted (`pigeon-4ogz.13`) and there is no way back to it.

```
Slack events/commands/interactivity ─→ POST /slack/<machine>/{events,commands,interactivity} ─┐
                                                                                              ↓
                                                                            Worker → D1 (SQLite)
                                                                                       ↑
                                    Daemon polls:  GET  /machines/:id/next?timeout=25 (25s long poll, 5s D1 probe)
                                    Daemon acks:   POST /commands/:id/ack
                                    Daemon sends:  POST /notifications/send   (→ Slack)
                                                                                       ↓
                                                                                 honkd / Goose ACP
```

Messages flow: Slack → Worker (Cloudflare) → D1 ← Daemon (25s long poll) → honkd / Goose ACP.

**Which workspace a machine is in.** The worker decides, not the daemon: a machine can post exactly
when the worker holds a `SLACK_WORKSPACE_<MACHINE>` secret for it (machine id upper-cased, `-`
becomes `_`; JSON `{teamId, appId, domain, botToken, userToken, signingSecret, ownerUserId}`; an
unparseable or incomplete one counts as absent and is logged once by `chat/slack-config.ts`). Everything
the worker resolves itself (a session's channel, a named channel, a send with no thread) goes to
that machine's workspace, whatever `chatId` the daemon sent (a stale numeric one is accepted and
ignored); anything already stored (an edit, a button, a reply to an older post) goes where it lives.
A machine with no workspace has nowhere to post: `/notifications/send` answers it `503
{error: "no_transport"}`. `GET /whoami` adds `transport: "slack"` for a machine with a workspace; the
daemon reads it once at startup and it is informational only (nothing branches on it). Put the secret
and move the machine's coordinator bindings with `packages/worker/scripts/slack-flip.mjs <machine> on`
(see "Slack transport" below; there is no `off`); setup is `docs/runbooks/slack-workspace-setup.md`.
In this file, where a mechanic says "topic", read "channel" (a Slack channel per session), and where
it says "General", read `#alerts`; the Slack section lists the differences. Worker answers that
said Telegram were renamed (`pigeon-4ogz.25`): `telegram:{status,…}` is now `provider:{…}`,
`"Telegram API error"` is `"provider_error"`, `telegram_error`/`telegram_unparseable`/`telegram_failed`
are `provider_*`, and `telegram call …` is `provider call …`. Where a daemon matches one of these
at all (`provider`, `provider_error`, `provider call`), it still matches either spelling (#250),
so a daemon older than #250 must never run against the current worker. The Telegram-shaped fields (`entities` in UTF-16 units,
`replyMarkup.inline_keyboard`, `callback_data`, `messageThreadId`, and in answers `retryAfter` in
seconds and `details.error_code`) are the permanent wire shape, not a rename waiting to happen: they are neutral
enough, persisted in outbox payloads, and renaming them would change nothing. The opencode-direct
execute-envelope sources the daemon sends are `chat-reply`/`chat-callback` since `pigeon-4ogz.33`
(they were `telegram-reply`/`telegram-callback`); the plugin still accepts the old names, which a
daemon older than that sends. A plugin loaded before e2d5dd1 (pigeon #248) refuses the new names, so
never run such a plugin against a current daemon.

The worker stores commands in D1 (Cloudflare's serverless SQLite). Daemons long-poll `GET /machines/:id/next?timeout=25` (`pigeon-xpfl`), where the worker holds an idle poll for up to 25s and probes D1 every 5s with a single combined `SELECT EXISTS(...)` query across `commands`, `swarm_relay`, `remote_launch`, and `remote_turn_events` (keeping Worker CPU time well under the Free Plan 10ms limit). Absent `?timeout=`, the worker answers immediately (backward compatible with older daemons); a new daemon against an older worker falls back to 5s short polling without tight-looping. No long-lived WebSocket connections: if the worker restarts, the next poll succeeds against the new instance. If the daemon restarts, pending commands wait in D1 until it comes back.

### Model Override

`/model` inspects and switches the model on a `goose-acp` session (`daemon/src/goose/model-control.ts`, `pigeon-3sn0`; non-goose sessions are refused). Bare `/model` calls honkd's `_honk/model/list` (read-only) to show the current model and available bare ids grouped by provider (falling back to the read-only `sessions.db` lookup when talking to bare goose or an older honkd returning `-32601`). `/model <model-id>` refuses `provider/model` ids and ids absent from honkd's list, switches `provider` first via `session/set_config_option` (`configId: "provider"`) when the model belongs to another configured provider (rolling back on failure), sets `configId: "model"`, re-verifies with `_honk/model/list`, and takes effect on the next turn. A running turn (`-32002`) is reported loudly without changing or pinning the model. On hosts with `model-switch`, Opus/Neon switches are pinned with `model-switch pin goose:<id> opus|neon` (undo: `model-switch unpin goose:<id>`); pin failures are reported verbatim.

### Session Tagging (`/tag`)

`/tag` shells out to the **`oc-tags`** binary (workstation `pkgs/oc-tags`, now named
`session-tags`), which tags opencode and goose sessions and charts list-price consumption per tag. Pigeon reimplements none of
it: oc-tags owns tag precedence and owns the sidecar DB at `~/.local/share/oc-tags/tags.db`,
and it opens `opencode.db` read-only. There must be exactly one implementation of
precedence, so pigeon reads neither database.

Two facts about oc-tags' model shape this command, and it is not obvious from the name:

- **Every session always has a tag.** An untagged session falls back to a
  directory-derived `auto:` tag (`auto:mono`, `auto:mono/some-worktree`). So `/tag` never
  creates a tag from nothing — it *converts* a session from `auto:` to a manual tag. That
  is why bare `/tag` is a **backlog view** rather than a prompt for a tag name.
- **Roughly two thirds of the dollars sit in primary-root sessions** (`auto:mono`,
  `auto:workstation`) whose directory carries no signal about what the work was. Those can
  only be fixed per session — which is the whole reason this is worth having on a phone.

Mechanics worth knowing before changing it:

- **The binary is resolved explicitly, never assumed.** The daemon runs under systemd with
  a minimal PATH that contains no nix profile directory, so a bare `oc-tags` would not
  resolve. `oc-tags.ts` probes `PIGEON_OC_TAGS_BIN`, then PATH, then the well-known
  profiles, and returns null if absent — which becomes one sentence naming the machine,
  not a stack trace and not a silent no-op. oc-tags is installed on cloudbox and may not be
  elsewhere. Resolution happens per command, so installing it does not require a restart.
- **Arguments go to `execFile` as an array, with no shell**, and tags/globs are validated
  on both sides of the wire before they get there. The residual hazard passing argv is not
  shell metacharacters (inert) but *argument injection* — a tag named `--dir` — which the
  validators reject by requiring a leading alphanumeric.
- **Nothing here throws.** Every failure — not installed, spawn failure, non-zero exit —
  becomes a chat message, because a throw skips the poller ack and the command is then
  redelivered every lease expiry for 24h. Note the direction that failure takes: the retry
  loop is *silent*, so the user sees the worker's ack and then nothing at all, which is far
  harder to diagnose than a visible error.
- **A malformed `/tag` is answered with usage, never forwarded.** Falling through to the
  plain-message path would inject a typo'd command as a prompt into a live session.
- **`tag_set` carries two session ids**: `commands.session_id` routes to a machine (and
  clears the unread badge), while `metadata_json.targetSessionId` is the session being
  tagged. They differ whenever the backlog view is used as intended.

**Goose sessions are tagged as `goose:<native id>`.** The
tool was renamed `session-tags` (oc-tags stays as an alias; the daemon prefers
`session-tags` and falls back), and it attributes goose spend under goose's own id. Pigeon's
`gse_…` id means nothing to it, and `set` refuses one outright (workstation#779). The native
id is known only through this daemon's `sessions.backend_session_id` (NULL on a legacy row,
whose pigeon id *is* goose's id), so every tag call maps a goose row there first
(`daemon/src/tag-key.ts`): `/launch --backend goose [--tag]`, inheritance from a goose
context session, `/tag` typed in a goose topic, and the footer's `which`. A `gse_` id with no
local goose row is refused with a reason, never passed through. `/tag <id> <tag>` also takes
`gse_…` and `goose:<native>` targets, since the backlog view lists goose rows in the latter
form. Every call passes `--` before its positional arguments.

**A stall-watch coordinator passes on its program, not its own tag.** A coordinator is tagged
`stall-watcher-runs`, which says nothing about the work. When a `/launch` (either backend)
inherits from a session whose `bound_topic_key` is `stallwatch:<tag>`, typically by
typing `/launch` in the coordinator's bound channel, the new session gets `<tag>`. No `which` is run.
As a backstop, a `which` answer of `stall-watcher-runs` (a coordinator row that has lost its
binding) is never inherited either.

### Session topics (one Slack channel per session)

Each opencode session maps to a dedicated Slack channel (the code and wire still call it a "topic": `topics` in D1, `messageThreadId`) named after the session's TUI title. Inbound commands, outbound notifications, and media pass through thread-aware worker endpoints referencing `commands.message_thread_id` and the D1 `topics` table. Channels, `#alerts`, archive-instead-of-close and the rest of what is specific to Slack are in the "Slack transport" section after this one.

**A topic belongs to one workspace (`pigeon-533h`).** Machines post into different workspaces, but `topics` is keyed by `session_id` alone, so the row for session S records the one chat (`slack:<team>`) its channel lives in. A notification for S that names a *different* chat (a daemon on another machine pushing for a session it does not own) cannot use that row: a thread handle means nothing outside its own chat. `resolveTopic` therefore returns no thread (`reason: topic_in_other_chat`), the notification goes unthreaded into the requested chat with the usual relocation alert, and the row is never reopened, recreated or deleted from there; `deleteTopicBySession` is chat-scoped as a backstop. A bound named topic in another chat is handled the same way (`bound_topic_in_other_chat`). Consequence worth knowing: if a machine's workspace ever *changes* (`slack-flip.mjs` to a different team), its live sessions' channels stay in the old workspace and their notifications go to `#alerts` in the new one until those sessions end. That is deliberate — the worker cannot tell a workspace migration from a foreign machine. Nothing heals it automatically: run `DELETE FROM topics WHERE chat_id = '<old chat>'` for the live sessions and their next notification recreates each channel in the new workspace. The same rule means "first chat to create the row wins": if a foreign daemon is the first to notify a brand-new session, the owner's notifications go to `#alerts` until the row is removed by hand. Making the worker refuse to *create* a topic for a non-owning machine needs a sender identity `/notifications/send` does not carry today (`pigeon-qioa`). A row whose chat is not a `slack:` address (a Telegram-era numeric one, purged from D1 when Telegram was deleted) is treated as absent: deleted without a provider call, and the session gets a Slack channel.

**A transient failure to get a topic is retried, not relocated (`pigeon-iqpd`).** On 2026-10-23 a session's first notification was relocated out of its channel because the topic create hung for 57s and then failed with a 5xx. The next notification, 2s later, created the topic without trouble. The send path already relocated only on *permanent* failures (`isPermanentTopicFailure`, `pigeon-bit4`). Topic resolution now makes the same split. `resolveTopic`'s no-thread result carries `transient`: a 5xx or unparseable `create_failed`, `poll_exhausted` and `finalize_lost_no_winner` are transient, while a 4xx `create_failed` and `topic_in_other_chat` are permanent. When the request carries `onTopicUnavailable: "retry"`, the worker answers a transient failure with `502 {error: "topic_unavailable", reason, createError?}` and posts nothing, so the outbox retries into the right topic. Three things are deliberate:

- **The bound is the daemon's, keyed per session and measured in time, not attempts.** The outbox tracks topic holds per session (`topicHolds`) and sends `"retry"` until `TOPIC_HOLD_WINDOW_MS` (150s) after the session's first hold, then `"general"` (relocate to `#alerts` and alert). Without a bound, a persistent topic-create outage would hold notifications until outbox TTL, and then drop them, which is worse than `#alerts`. Sibling entries for that session wait uncounted via `reschedule` across ticks until the hold resolves so two stops never appear reversed, their retry counts stay uninflated, and each does not probe topic creation during a hang outage. The holder's retry backoff is clamped to the window edge so fallback lands near 150s rather than ~225–240s; honest latency is the first attempt at/after 150s plus however long the provider call itself takes (e.g. a 57s hang). Once the window elapses, the session's queued backlog drains immediately to `#alerts` without per-sibling holds; successful delivery under `"general"` preserves the hold, and the hold lingers for `TOPIC_HOLD_LINGER_MS` (60s) post-window to drain the backlog before expiring so later notifications can attempt topic creation again. The window must exceed the worker's `RESERVATION_TTL_MS` (120s), because a reservation stranded by a dead request produces `poll_exhausted` until it can be stolen. The hold start is in memory, so a daemon restart grants one fresh window.
- **The 502 never carries `retryAfter`, the provider error goes under `createError`, not `details`, and worker-health classifies it neutral.** `retryAfter` would pause the whole outbox (delivery-policy rule 5). `details` and the top-level `errorClass` are what rule 6 (`strip_entities`) and worker-health's `rejected_format`/`conversation_gone` carve-out key on. Worker-health treats `topic_unavailable` 5xx as neutral so repeated holds do not page "Worker /notifications/send is failing" during channel-creation outages; the relocation alert after the hold window is the human-facing signal. A held entry also defers its session's sibling entries in the same batch on a failing attempt (`pigeon-81p` ordering).
- **An absent flag is legacy behaviour**, so either deploy order is safe: an old daemon still relocates, and an old worker ignores the field.

Topic names are **write-once, with two exceptions**: `topicName(dir, title)` renders `title · ~/path` and is called only at topic creation, so a drifting TUI title never re-renames a topic. `/rename <new title>` is the manual override.

The first exception is the **provisional-name upgrade** (`pigeon-353p`, extended by `pigeon-ailu`). Both placeholders (`New session - <ISO>`, goose's `New Chat` — matched by the daemon's `parseTitle` and the worker's `isPlaceholderTitle`) and `/launch`'s initial prompt snippet (`POST /topics/ensure` with `provisional: true`) open the channel with `topics.name_provisional = 1`: directory-only (`~/projects/foo`) for a placeholder/empty title, or `<prompt snippet> · ~/projects/foo` for `/launch`. The first later notification carrying a real title renames the channel once via `renameConversation` and clears the flag (reusing only the directory suffix via `extractDirFromTopicName` when the notification carries no dir). The placeholder regex is duplicated in both packages on purpose: the worker deploys centrally while daemons are updated per-machine, so the worker must not depend on a daemon being current. The rename is best-effort and never affects delivery — any failure leaves the flag set for the next titled notification to retry. `/retitle` (`/rename`) clears the flag unconditionally (and also preserves only the directory suffix), so a human-chosen name is never overwritten.

The second exception is a **deliberate machine rename**: the daemon's `POST /sessions/:id/rename {title}` (used when a stall-watch coordinator hands an idle worker new work) renames the backend session first (goose `_goose/unstable/session/rename`, or opencode `PATCH /session/:id` with the session's `x-opencode-directory`), then the daemon's stored title, then the topic via the worker's `POST /topics/rename`, which keeps the ` · ~/path` suffix: the daemon sends the session's `cwd`, and with no `cwd` the worker reuses the suffix already in the topic's name. The backend goes first and a backend failure stops the route, because each backend caches its title and attaches it to every later `/stop`: renaming only pigeon's copy would be reverted on the next turn. Two residuals, both of which revert the stored title but never the topic (it is no longer provisional): a rename that lands during a young session's first turns can be overwritten by the backend's own auto-namer, so callers rename *before* sending the prompt; and an opencode `PATCH` refreshes the cached title only in the plugin on the serve that received it, so a later turn on a different serve can report the old one. Bound (named-topic) sessions are refused. The route's status codes and which are retryable are documented on `handleSessionRename`.

Two deliberate limits worth knowing before filing a bug against `/rename`:

- **A clamped topic name can still lose the ` · ~/path` suffix on `/retitle`.** The worker has no durable per-session directory (`topics` has no `dir` column, `sessions` has no dir, and `commands.directory` is `/launch`-only and reaped), so `/retitle` extracts the suffix from the stored topic name (`currentDirSuffix`); if that name was clamped (ends in `…`) or has no directory part, the renamed topic has no suffix.
- **The `sessions.label` half of a rename is not durable.** The daemon re-registers a session with its own local label at session start and during outbox recovery (`outbox-sender.ts`), which reverts the worker-side label. The renamed **topic** persists; the label may not. Daemon-side preservation was judged disproportionate for a P3.

### Slack transport (worker side, pigeon-4ogz.3)

The worker delivers to a machine's Slack workspace through the `ChatTransport` seam. Spec `docs/plans/2026-11-20-slack-transport-design.md`, plan `2026-11-20-slack-outbound-plan.md`, setup `docs/runbooks/slack-workspace-setup.md`. **A machine can post only when a secret exists:** the worker holds a `SLACK_WORKSPACE_<MACHINE>` secret for it (JSON `{teamId, appId, domain, botToken, userToken, signingSecret, ownerUserId}`; an unparseable one counts as absent and is logged once); a machine with none gets `503 no_transport`. **Apply `d1-schema.sql` (`slack_conversations`, `slack_posts`, `slack_seen_events`, `slack_quotes`) before creating any secret.** `src/slack.ts` is the only file that may name Slack's host (`slack-egress.test.ts`). The worker never calls `users.prefs.set`: real mute was tried and does not work.

- **Addresses.** A Slack chat id is `slack:<teamId>`; its thread/message ids are *handles* (>= 2^40, from AUTOINCREMENT tables seeded at 2^40 - 1) that `slack_conversations` (channel) and `slack_posts` (channel + ts, 30-day TTL, swept hourly by the cron in 5000-row batches, never the `_seed` row) map to Slack ids. Worker-resolved sends (`/notifications/send`, `/topics/named`, `/topics/named/bind`) always go to the machine's own `slack:<team>` whatever `chatId` the daemon sent (a numeric one is accepted and ignored). Stored addresses (`/messages/send`, `/notifications/edit`) go where they live: the shared key never reaches Slack, a machine of the team does, and another team's machine only with a `commands` row for that thread addressed to it. A `slack:` row whose team has no workspace is `SLACK_UNAVAILABLE` (transient), so a deleted secret leaves stored conversations unreachable and in-flight wizard edits and command replies retrying until the outbox TTL.
- **Session channels.** One channel per session, named `<title-slug>-<sid8>`, topic line `<name> · 🆔 <session id>`, the owner invited (best-effort: `slack_conversations.owner_invited` is set only once Slack says the owner is in, and a post, file or reopen into a row still at 0, and a discovered `#alerts`, retries the invite, warning on failure and never failing the post). A rename edits the channel and topic (`/topics/rename` works on a Slack row), close archives, reopen unarchives with the *user* token, delete archives (bots cannot delete), and the reaper just forgets the D1 row of a Slack topic (the orphan-closer stops its provider calls on a 429; a numeric Telegram-era orphan is just deleted and not counted; the `slack_posts` sweep runs only when a `SLACK_WORKSPACE_*` secret exists, and a missing table is a log line). `#alerts` is the unthreaded target, kept as a `named_topics` row with the reserved key `_alerts`; `_`-prefixed named-topic keys are refused from callers when the target is Slack.
- **Pushes are off by default (`SLACK_NOTIFY_OWNER`, spec D7 revised).** The owner `<@ownerUserId>` mention is applied only for categories listed in the worker var `SLACK_NOTIFY_OWNER`: a comma list of `questions`, `errors`, `named`, `alerts` (case-insensitive, whitespace-trimmed, unknown entries ignored). Unset or empty means **no mention at all**, anywhere; the var is not in `wrangler.toml` `[vars]` (a comment documents it) and is set with `wrangler secret`/dashboard. The category of a post (`chat/slack-notify.ts`, pure and unit-tested): `notifyOwner: true` on a `/notifications/send` whose `notificationId` starts `q:` is `questions`; any other explicit `notifyOwner` is `errors`; a post into the `_alerts` row is `alerts`; a post into any other named channel is `named`; a session channel with no flag never mentions. A post mentions iff any category that applies to it is enabled. `notifications.ts` derives questions vs errors from the id and hands the transport a `notifyCategory`; `transportForChat` builds the parsed set from env into `createSlackTransport`'s `notifyCategories` dep. Edits (`/notifications/edit` has no flag) follow the conversation rule only. pigeon never emits a broadcast: `slack-render` defuses `<!channel>`, `<!here>`, `<!everyone>`, `<!subteam…>` and bare `@channel`/`@here`/`@everyone` (zero-width joiner) in the fallback text and markdown blocks, and rich_text only ever carries `text` and `user` elements.
- **Rendering.** The daemon's text-plus-entities messages become `rich_text` blocks, inline keyboards become `actions` blocks. Rich markdown goes out as a Slack markdown block only when `rich.dialect === "slack"` (the daemon always says so; an older queued row without it goes plain), the text is within 12000 code points and `SLACK_MARKDOWN_BLOCKS` is not `off`; otherwise the plain chunks go. Posts disable link unfurling.
- **Plain retry.** `sendMessage` retries a `chat.postMessage` Slack rejected (`rejected_format`) once with no blocks (the escaped fallback text) before returning the error, so a block problem never reaches relocation; `sendRichMessage` returns the rejection, and the handler's rich fallback goes through `sendMessage`. A post Slack accepted but D1 would not record returns a unique negative `message_id` (never a handle), so two such posts cannot collide on `messages (chat_id, message_id)`.
- **Failures** carry a top-level `errorClass` (`rate_limited`, `conversation_gone`, `rejected_format`, `upstream`) on every provider failure, and `details.error_code` as before. A 429 on create/rename/unarchive is a 503 `upstream`, a topic hold, never an outbox-wide pause.
- **Numeric rows and a changed workspace.** A `topics` row whose chat is not `slack:` (Telegram-era, purged from D1 at the deletion) is treated as absent by `resolveTopic` and dropped, so the session gets a Slack channel; there is no supersede between transports any more. A numeric address on `/notifications/edit` is a 404, on `/topics/rename` a 404 `unknown_session`, and a `/messages/send` to one is a 403 `chat_not_allowed` (the mapping onto the machine's workspace was removed in `pigeon-4ogz.25`). A same-transport team or chat change is not detected: run `DELETE FROM topics WHERE chat_id = '<old>'` by hand.
- **Visible differences.** `GET /whoami` adds `transport: "slack"` for a machine with a workspace (informational; see the Architecture section); `/messages/send` returns `chatId`; `/topics/lookup` entries carry `url` (`https://<domain>.slack.com/archives/<channel>`, `null` when unbuildable), as do mention-link buttons. `POST /topics/unpin` is gone (404; `pigeon-4ogz.25`).
- **Flip (`pigeon-4ogz.6`).** Only `packages/worker/scripts/slack-flip.mjs <machine> on` (run on devbox, `--dry-run` first) puts a machine's secret; it also is how a machine moves to a different workspace. There is no `off` and no way back to Telegram. It moves that machine's named-topic bindings (the stall-watch coordinators) through `POST /topics/named/rehome`, creating each coordinator's Slack channel at the flip: a binding left in the old chat would send every coordinator post unthreaded to `#alerts`, because a bound session's notifications follow the binding, never a key resolve. The route always rehomes to the workspace the worker currently sees for the machine (409 `no_workspace` before the secret has propagated, which the script waits out), so any machine key may call it.
- **Rekey (`POST /topics/named/rekey`, bead `pigeon-g4ye`).** Renames a named topic's key and its Slack channel in place when a stall-watch program (tag) is renamed (`fromKey`, `toKey`, `name`; both must be `stallwatch:<tag>` keys, not `stallwatch:_…`). Caller: stall-watch's `migrate.sh rename`. A dry run also reports `toBoundSession`, an orphan binding that would make the move fail after the channel rename. Moves both D1 rows (`named_topics` and `named_topic_bindings`) in the caller's workspace, calls the chat transport's `renameConversation` (which renames the Slack channel and updates the topic line while preserving any trailing ` · 🆔 <session id>`), and leaves rows for the same key in other workspaces untouched. It is worker-only (no daemon deploy needed), and a daemon's local `sessions.bound_topic_key` pin is NOT changed by it: the caller re-registers the bound session (stall-watch's `register_goose` with the new `named_topic`) to refresh the pin and label.
- **Inbound (`pigeon-4ogz.4`, `src/slack-inbound.ts`).** `POST /slack/<machine>/{events,commands,interactivity}`; a machine with no secret gets the router's ordinary 404. Order on all three: v0 signature on the raw body with the PATH's signing secret (±5 min, else 401), then `team_id`/`api_app_id` (403; skipped for `url_verification`, whose body has neither), then the owner (anyone else: silent 200). Events: only `message` with no subtype, `file_share` or `thread_broadcast`, no `bot_id`. Session: thread parent (`slack_posts` → `messages`, with `questionRequestId` for a `q:` post), then the channel's `topics` row, then a bound named channel; an unbound named channel (incl. `#alerts`) gets the rate-limited hint, and a channel with no handle is ignored. `inReplyTo` is the parent's stored text, else `conversations.replies` (1 s bound) only for a parent posted by our own app. Message text is decoded from Slack markup (`<url|label>`, `&lt;`); slash-command text is taken as typed (`should_escape: false` sends it raw), and a message event that starts with one of the app's commands is Slack's `in_channel` echo of it and is dropped, never injected. Dedup: `slack_seen_events` (apply `d1-schema.sql` first; 48 h, swept by the Slack-gated cron) is inserted in one `db.batch` with the command, so a retry is a 200 duplicate and any other D1 failure a 500 Slack retries; a path that only posts inserts it first. Files (up to 10, `files.slack.com` only, no redirects, 20 MB each, a large photo's ≤1568 px thumbnail) are fetched with the bot token in `ctx.waitUntil` after the ack and queued one command each, in order, the text on the first; a failure is posted in the channel and the rest still go. Because of that, a file message can reach the session after a text message typed just after it. A command from a DM or private channel gets no handle (its reply goes to `#alerts`); `ssl_check` is a 200. Commands are answered inline (acks `in_channel`, usage and refusals ephemeral) and carry the channel's handle, minted if the channel had none, so the daemon's reply lands there; `/retitle` is `/rename` and keeps the ` · ~/dir`; `/tag <session-id> <tag>` works without a session channel; `/launch` in a coordinator's bound channel inherits from the coordinator. Buttons: `value` is the `callback_data`; a URL button is acked and ignored; an unknown token gets an ephemeral "Session expired".

### Swarm IPC

Cross-session messaging between opencode sessions, delivered locally and, where it is switched on, relayed to sessions on other machines through the worker (below). Senders POST to daemon `/swarm/send`, normally through the plugin's `swarm_send` tool (siblings: `swarm_read`, `swarm_list`, `swarm_schedule`, `swarm_scheduled`; the old `pigeon-send`/`opencode-send` CLIs were removed in workstation `91d1a91`). The daemon persists in `swarm_messages` and returns 202 immediately. A background `SwarmArbiter` (500ms tick, at-most-one-in-flight per target) delivers via opencode serve `prompt_async`, with the message wrapped in a `<swarm_message v="1" ...>` XML envelope so the receiving agent can structurally distinguish swarm traffic from user prompts. Receivers can also call the `swarm_read` opencode tool (registered by the plugin) to fetch their inbox via `GET /swarm/inbox`.

**Locality: is the target on this machine? (`pigeon-k0qn`).** Before building a delivery client the arbiter asks where the target lives (`routing/locality.ts`): a local `sessions` row is local; a `gse_` id without one is remote (never probed — a serve answers 500 for `gse_`); otherwise a read-only `GET /session/<id>` against this machine's serves, where a 200 from any serve is local, otherwise a 404 is remote, and anything else is **unknown**, which is retried as an outage and never treated as remote. The check runs before `clientForSession` because that path writes a routing placement for any id it is handed. With the relay off (the default), a remote target fails on the first attempt with a `delivery.failed` that says it is not on this machine, names the machine it is registered to when the worker's `GET /sessions/:id/owner` answers within 2s, and says not to resend via swarm. No swarm chat notice is posted for a session with no local `sessions` row (`pigeon-qioa`): its topic, if any, lives in another machine's chat. That check runs at outbox **send** time with a 60s grace (`SWARM_LOCAL_SESSION_GRACE_MS`), not at insert, because a session reaped after 7 idle days is revived by the very message the notice describes and normally regains its row seconds later (when its serve has restarted since the reap, which the nightly pool restart makes the usual case).

**Cross-machine relay (`pigeon-k0qn` Phase 2): on between cloudbox, devbox, gamebox and macbook.** The machines cannot reach each other, so the worker is the rendezvous. Spec: `docs/plans/2026-10-20-cross-machine-swarm-design.md` (§3, §7 Known limits, §8 deployment order); the daemon's decisions are in `docs/plans/2026-10-24-daemon-relay.md`, the worker's in `2026-10-22-worker-relay.md`, and the full mechanics in the `swarm-architecture` skill.

- **Sending** (`PIGEON_SWARM_RELAY_SEND=1` on the sender's daemon). A row whose target is remote is POSTed to the worker's `POST /swarm/relay` instead of failing. The worker queues it in D1 `swarm_relay` for the machine that D1 `sessions.machine_id` says owns the target. On the worker's 202 the sender's row becomes `handed_off` and verified at once with `verify_family='relayed'`: on the sender, "handed off" means *the worker took it*, not that the target read it. Worker refusals that cannot change on retry (`not_accepted`, `receiver_not_retired`, `unknown_session`, …) fail the row with a `delivery.failed` worded per code. `target_offline` (now only for a machine that has not polled for over 7 days), `queue_full` and worker trouble are retried like any outage.
- **A sleeping machine's messages are held (`pigeon-k0qn.22`).** A target whose machine last polled more than 90s (`MACHINE_ONLINE_MS`) but at most 7 days ago (`RELAY_GONE_MS`) is accepted and queued as if it were online, so a message to a closed Mac is delivered when it wakes, up to the worker's 24h TTL, and otherwise comes back as `never_collected` ("resend only if it is still relevant", not "safe to resend", since a resend would just be held again). This covers a machine that is down as well as asleep. The 50-per-machine queue cap is shared by all senders. The receiving envelope carries `held_ms="<ms>"` when the worker held the message more than 60s (from `relayed_at` on the hand-out item), so an old instruction does not look fresh. Remote launches do **not** hold: `/launch/relay` still refuses an offline target. Design: `docs/plans/2026-10-30-relay-hold-design.md`.
- **Receiving** (`PIGEON_SWARM_RELAY_ACCEPT_FROM=<machine,…>` on the owner's daemon). Every poll sends `X-Pigeon-Swarm-Relay: accept=<list>; failures=1`. The worker hands queued items out in the poll response's `swarm` array, at most 20 per poll, only from listed machines. The daemon re-validates each one, inserts it with its original `msg_id` through `bankOrInsertSwarmMessage`, and acks it before dispatching that poll's command. From then on it is an ordinary local swarm row: the local arbiter, watchdog, inbox and chat notice (in the *owner's* chat) apply. The envelope gains `from_machine="<sender machine>"`. A relayed row never touches the unread badge.
- **Nothing is lost silently.** A message the receiver refuses or never collects, or that fails late on the receiver, comes back as a worker-minted failure item. The sender accepts it only if it matches a row the sender itself relayed. It turns the item into a `delivery.failed` whose text is rendered from the reason code alone, so it is a receipt, not prose a key holder could inject. The verbs are `NOT received, safe to resend`, `NOT received … resend only if it is still relevant` (`never_collected`, usually a held message whose machine never woke), `UNCONFIRMED`, or `will fail the same way`.
- **Hop rule.** A row that arrived by relay is never relayed again. If its target is not local on the receiver, it fails there (`not_on_receiver`).
- **Any locally swarm-reachable session accepts relayed mail (`pigeon-nlfe`, superseding the `pigeon-a0o8` coordinator-only carve-out).** Any registered session on this machine that can receive local `swarm_send` — any pushable `goose-acp` session (including honk-launched workers and stall-watch coordinators), any endpoint-less `goose-acp` session with `"swarm"` in `pull_sources`, and any `goose-pull` (`ses_`) session with `"swarm"` in `pull_sources` — accepts relayed messages from machines listed in `PIGEON_SWARM_RELAY_ACCEPT_FROM`. Sessions without `"swarm"` in `pull_sources` (when not pushable) stay closed with `no_mailbox`. `"swarm-remote"` remains an accepted legacy value in `pull_sources` for compatibility. Local `swarm_list` appends this machine's swarm-reachable goose sessions (daemon `GET /swarm/goose-sessions`, 2s bound, fails open to one line) with coordinators marked `coordinator of <program>`, and `swarm_list remote: true` lists other machines' coordinators first (worker `/sessions/remote` `coordinators`, from `named_topic_bindings`, outside `limit`).
- **What never relays:** daemon-minted `pigeon` notices, channels, and rows that arrived by relay (the hop rule). Goose senders (`gse_`) relay like `ses_` senders (design `2026-11-04-goose-cross-machine-design.md`). A local `/swarm/send` or `/swarm/schedule` to a `gse_` with no local row relays when relay send is on and the worker says another machine owns it (failing open to insert if the worker cannot answer; otherwise 409 `no_session` as before). Scheduled messages to a remote target are held by the sender's daemon until due. A `notify: false` goose session (from `/goose/swarm-mailbox`) registers with the worker best-effort and non-blockingly at mailbox creation (`pigeon-whix`) so remote peers can reach it immediately without waiting for an outbound send; the hourly session reaper's ownership refresh and repeat `/goose/swarm-mailbox` calls re-register after a daemon restart, and reaping after 7 idle days revokes worker registration. A pull session (or endpoint-less goose session) without `"swarm"` in `pull_sources` refuses relayed messages with `no_mailbox`.
- **Auth.** The relay routes take a per-machine worker key only (`pgk_…`, `docs/runbooks/per-machine-credentials.md`); the shared `CCR_API_KEY` gets 401. A machine can *receive* only once it is listed in the worker's `SHARED_KEY_REFUSED_MACHINES`; until then its senders get `403 receiver_not_retired`.
- **Discovery.** `swarm_list remote: true` lists `ses_` sessions held by other machines in the last 7 days (worker `GET /sessions/remote`, proxied by daemon `GET /swarm/remote-sessions`), and other machines' stall-watch coordinators; other goose sessions are not listed in remote discovery (remote sessions learn their `gse_` ids from launch framing or an envelope's `from`). For each machine it also shows what a send from here would get now: `available`, `not_accepted`, `not_retired`, `offline`, or `unknown` (the worker's relay schema is not applied). `offline` is rendered with the machine's last poll: within 7 days a send is held, past 7 days it is refused. It ends with a warning when this machine's own `PIGEON_SWARM_RELAY_SEND` is off.

**State as of this writing:** on everywhere since `pigeon-k0qn.11` (2026-10-29, workstation #757). Each of cloudbox, devbox, macbook and (since 2026-12-30, workstation #1290) gamebox sets `PIGEON_SWARM_RELAY_SEND=1` and `PIGEON_SWARM_RELAY_ACCEPT_FROM=<the other three>`; the end-to-end results are `bd` notes on that bead (gamebox's: `workstation-qay9.6`). A machine added later takes part only once it is on its own worker key, listed in `SHARED_KEY_REFUSED_MACHINES`, and added to the others' accept lists, receive side first. Rollback for one machine: drop its two lines and rebuild; messages queued for it come back to their senders as `never_collected`. The flags are environment variables of the `pigeon-daemon` service, set in the workstation repo's host configuration. Check a NixOS machine with `systemctl show pigeon-daemon -p Environment | tr ' ' '\n' | grep PIGEON_SWARM_RELAY` (no output: both off), or ask the daemon: `GET /swarm/remote-sessions` reports `relay_send`.

**A goose session's `gse_` id is derived, not random (`pigeon-k0qn.13.4`).** All three registration paths (`POST /goose/sessions`, `POST /goose/swarm-mailbox`, `/launch --backend goose`) mint `gse_` + uuidv5(`<CCR_MACHINE_ID>:<goose id>`) via `goose/session-id.ts`, so a goose row that is reaped or deleted and then registered again comes back at the same address. Its banked mail comes back with it: `pull_inbox` is keyed by session id and is never deleted with the row, only by TTL or ack cleanup. That mail is served again only once the new row opts into swarm (`POST /goose/swarm-mailbox`); a row re-created by `/goose/sessions` alone holds it, as for any pull session that has not opted in. Between the deletion and the re-registration the id still reads as remote, as above. The derivation assumes goose ids are unique per machine id for good, not just while a row lives: two goose servers sharing one `CCR_MACHINE_ID`, or a goose session DB reset on the same day, would hand an old address (its mail, its topic, its notify policy) to a different conversation. Three things are deliberate:

- **Existing rows are never re-keyed.** Lookup by goose's id runs before minting, so a row created under a random id before this change keeps it for as long as it lives (on cloudbox in October 2026 that was 26 pinned stall-watch coordinators, whose ids are recorded in stall-watch's registry). Only when such a row is reaped does it change address, once, the same as before.
- **A row already at the derived id for a different goose session is refused (409), never overwritten.** A hash collision cannot cause this in practice. A hand-edited row, or a machine id reused from another machine, can. The namespace and the name format are frozen: changing either changes every future id.
- **A stale named-topic binding can come back with the address.** The worker's sweep keeps `named_topic_bindings` rows after their session is gone, so a goose session re-registered at the same id without `named_topic` can revive a binding its new, unpinned local row knows nothing about. Rebinding the key clears it. The sweep fix is `pigeon-k0qn.15`.

Swarm messages are mirrored into the receiver's session channel at insert time via outbox `kind='swarm'` (`w:<msg_id>` notice, `wc:<msg_id>` retraction). This feed is best-effort and indicates message dispatch rather than transcript delivery. Outbox rate limits (`SWARM_SUB_BUDGET = 6`/60s) prevent swarm bursts from starving conversational notifications or triggering topic- or channel-creation rate limits.

This fixes the prompt_async race architecturally — the daemon is the single writer to opencode serve for cross-session messages, so the "concurrent prompt_async from different `x-opencode-directory` headers bypasses the busy guard" race that previously hit multi-session swarms cannot occur for daemon-routed traffic. See the `swarm-architecture` skill for tables/routes/algorithm and `swarm-operations` for ops + debugging.

**Remote launch (`pigeon-k0qn.17`, ported to Goose in `workstation-i0hi.9`): agent-driven session creation across machines.** An agent on machine A (goose via honk's swarm MCP, or opencode) can start a fresh headless Goose session on machine B with a prompt via the `swarm_launch` tool (`{machine, directory, prompt, tag?}`), without human intervention or per-launch approval. The request travels from A's daemon to the worker (`POST /launch/relay`), queues in D1 `remote_launch`, is handed out to B on its poll, and B runs the launch via `honk launch --effort medium` (`goose/honk-launch.ts`: tag, model follow via `default-model-cmd`, registers with pigeon, grants `swarm` + `swarm-remote` reachability so A can `swarm_send` to the returned `gse_` id). A refusal the worker gives on the spot comes back as the tool's error. Every later outcome (started, refused by B, never collected, unconfirmed) is returned to A as a `launch_result` poll item and delivered as a local `launch.result` swarm message to the requesting root session (`pigeon` sender), containing the launched `session_id` to message via `swarm_send` or the refusal reason. A local insert of a `launch.result` that is refused is logged loudly and stays acked. When the tool cannot tell whether the daemon recorded the request (a daemon 5xx, a timeout, a reset connection), it answers `Launch <id> is pending` rather than failing, and the result still arrives later. It throws only when nothing can have been recorded, such as every attempt being refused at connect. Call `swarm_launch` **once per launch**: a second call mints a new id and can start a duplicate session. Both flags default off, independently per machine:

- **Sending** (`PIGEON_REMOTE_LAUNCH_SEND=1` on A's daemon). Allows `POST /swarm/launch`. When unset or off, the daemon answers 403 `launch_send_disabled`. If worker credentials are not configured, it returns 503 `no_worker`.
- **Receiving** (`PIGEON_REMOTE_LAUNCH_FROM=<machine,…>` on B's daemon). Lists machines whose remote launches B accepts (self is dropped). Empty by default.
- **Receiver capability check.** Setting `PIGEON_REMOTE_LAUNCH_FROM` alone is not enough: B must be "launch-capable" (Goose configured via `PIGEON_GOOSE_ACP_URL` + a resolvable `honk` binary, a remote-launch client, and `PIGEON_SLACK_ALARM_WEBHOOK_URL` as the direct alarm path for info alerts; no opencode or chat id is needed, `launch-capability.ts`). If any piece is missing, the daemon logs a warning naming it and leaves the `launch=` token out of its poll header (`X-Pigeon-Swarm-Relay: accept=<…>; launch=<…>; failures=1`), so the worker hands it no launches. Results for its own requests still arrive, since they ride on `failures=1`. Receiving also strictly requires `PIGEON_SWARM_RELAY_SEND=1` on B; otherwise B refuses with `no_return_path` because the launched session must be able to swarm-send its report back to A (design §9.3).
- **Worker validation and check order:** (1) machine key required (shared `CCR_API_KEY` gets 401); (2) body validation (`machine`, `directory` ≤ 512 chars with no control characters, `prompt` ≤ 16,000 code points, valid tag, `from` is `ses_` or `gse_…`, `launch_id` without `:`; a `gse_` requester must have a local goose row, tag inheritance maps via `goose:<native>` or coordinator program, and an accepted launch request grants remote reachability; the launched session on B is a Goose `gse_` session — worker acks accept both `gse_` and legacy `ses_`); (3) duplicate check on `(from_machine, launch_id)`: same payload hash returns `202 duplicate` immediately (even if B is offline), different hash returns `409 launch_id_conflict`; (4) `from` session registered to another machine returns `403 sender_not_yours`; (5) `to_machine` = caller returns `409 same_machine` (use `opencode-launch` locally); (6) target not in `SHARED_KEY_REFUSED_MACHINES` returns `403 receiver_not_retired`; (7) target's `machine_launch_accept` lacks caller returns `403 not_accepted`; (8) target last poll older than 90s (`MACHINE_ONLINE_MS`) returns `503 target_offline`; (9) return path reachability target→caller not available returns `409 no_return_path`; (10) target queue ≥ 10 queued/leased rows returns `429 queue_full`; (11) caller created ≥ 30 launches in the last hour returns `429 rate_limited`.
- **Result messages back to requester:** The requester daemon formats the incoming `launch_result` into a `launch.result` swarm message using one of five authoritative strings:
  - `launched`: `REMOTE LAUNCH STARTED: launch <id> started session <sessionId> on <machine> in <dir>. Message it with swarm_send to <sessionId>.`
  - `refused` (`never_collected`): `REMOTE LAUNCH NOT STARTED: launch <id> was never collected by <machine> and did NOT start. Safe to retry.`
  - `refused` (other): `REMOTE LAUNCH REFUSED: launch <id> did NOT start on <machine> (<reason>). Safe to retry.`
  - `unconfirmed` (with session id): `REMOTE LAUNCH UNCONFIRMED: launch <id> created session <sessionId> on <machine>, but its prompt may not have arrived. swarm_send it the task if it does not report in. Do NOT launch again.`
  - `unconfirmed` (without session id): `REMOTE LAUNCH UNCONFIRMED: launch <id> may or may not have started on <machine>. Check swarm_list remote: true before retrying.`
- **Deadlines and never-downgrade rule:** A launch request lives 15 minutes on the worker (expiring to `never_collected` if queued, or `unconfirmed` if leased). A's local outbound deadline is 15 minutes + 180s (60s lease + 120s buffer); if no result arrives by then, A mints its own `unconfirmed` (no id) swarm message. Once an outbound launch is resolved to `launched` or `refused`, an incoming `unconfirmed` item is never allowed to downgrade it.
- **Chat notice on B:** On launch, B's daemon enqueues a durable info alert to `#alerts`: `🚀 Remote launch from <machine> (<from>): session <sid> in <dir>\n<prompt...>` (truncated to 300 chars; suffixes ` (prompt may not have arrived)` for unconfirmed). The launched session notifies under normal policy in its own topic.
- **The pool-restart trap:** The launched session runs inside B's `opencode-serve` pool. Restarting B's serve pool kills the launched session immediately. For remote upgrade workflows, restarting the serve pool must be the last step, scheduled via a delayed `systemd-run` job (e.g. `--on-active=60`) after reporting results back via `swarm_send`.
- **Known limits.** A refusal that the worker makes before its duplicate check (`unauthorized`, `machine_mismatch`, `worker_too_old`, `launch_unavailable`) is final only on the first attempt. On a retry an earlier attempt may have landed, so the requester keeps retrying and lets the deadline answer UNCONFIRMED. B's `createSession` budget is 20s. With a serve pool, the session is created on a healthy serve, serve-0 first. A failed or timed-out create is retried once on a second healthy serve: the first attempt gets the budget minus a 5s reserve (15s, what it had before failover existed) and the second gets the rest. The prompt then goes to an owner placed off the serve that failed. Chat `/launch` does the same in a 30s total. This exists because on 2026-11-03 devbox's serve-0 answered `/global/health` but hung every session-DB route for 2.5h, which the pool's liveness signal cannot see. With no pool, the old path (5s health check, then create) is unchanged apart from the longer budget, so a launch takes at most about 45s of its 60s lease. A start that overruns the budget on every attempt is reported unconfirmed with no id. A timed-out attempt can leave an idle, unprompted session on its serve even when the failover succeeds. There is no hop rule: a launched session can itself `swarm_launch`, bounded only by the worker's queue and rate caps. The chat notice on B is not an audit record, because it truncates the prompt; the full prompt is in B's transcript.
- **Browser requests are refused.** `POST /swarm/launch` answers 403 `browser_request_refused` to any request carrying an `Origin` header and 415 to a body not declared `application/json`, before the request is parsed. The Mac's daemon has no auth token, so without this any web page open in its browser could start an agent on another machine with a no-cors `text/plain` POST, which needs no CORS preflight. Browsers always send `Origin` on a cross-origin POST, and no legitimate caller (the plugin, curl) does. Only this route has the guard; the other routes of a token-less daemon are still reachable that way (`pigeon-k0qn.21`).
- **State as of this writing:** on everywhere since `pigeon-k0qn.18` (2026-10-30, workstation PR "Turn on pigeon remote launch between cloudbox, devbox and the Mac"): each of cloudbox, devbox, macbook and (since 2026-12-30, workstation #1290) gamebox sets `PIGEON_REMOTE_LAUNCH_FROM=<the other three>` and `PIGEON_REMOTE_LAUNCH_SEND=1`, a full mesh by Jonathan's choice. A flake check in the workstation repo (`gamebox-agent-host-wiring`) keeps the four lists complete. Check a NixOS machine with `systemctl show pigeon-daemon -p Environment | tr ' ' '\n' | grep PIGEON_REMOTE_LAUNCH`, or read the daemon's startup line `[remote-launch] launch_from=… launch_send=…` (absent when both are off). A machine added later takes part once it is on its own worker key, retired from the shared key, has the relay on, and is added to the others' `PIGEON_REMOTE_LAUNCH_FROM`.
- **Deployment and rollback:** Deployment order for enabling: worker schema (`d1-schema.sql` tables `remote_launch` and `machine_launch_accept`) applied and worker deployed first; then daemons; receive-side flags (`PIGEON_REMOTE_LAUNCH_FROM`) before send-side (`PIGEON_REMOTE_LAUNCH_SEND`). Flags are configured in the workstation repo's host configuration (env of `pigeon-daemon.service`) — not in this repo. Rollback: unset the env flag(s) and restart the daemon; queued launches for a machine that stops polling expire and return to the requester as `never_collected`.

### Commands

Where a command is typed: in the session's Slack channel (or anywhere, with an explicit session id). Slack's app slash commands **do not work inside a thread**, so a command typed in a thread reply is not run; a plain message in a thread is routed to the session like one in the channel. In the table below, "reply to a session notification" means "typed in the session's channel". `/rename` is a Slack built-in, so it is **`/retitle`** (the app's commands are `/launch /kill /interrupt /compact /retitle /mcp /model /tag /quote`, `slack-inbound.ts` `SLACK_APP_COMMANDS`); `/retitle` keeps the ` · ~/dir` suffix, which is the channel's topic line.

| Command | Example | What it does |
|---------|---------|--------------|
| *(plain message)* | `fix the failing test in src/auth.ts` | Executes in the current opencode TUI session via the plugin |
| `/launch <machine> <dir> <prompt>` | `/launch devbox pigeon "say hello"` | Starts a headless opencode session on the specified machine |
| `/launch <machine> <dir> --tag <tag> <prompt>` | `/launch devbox pigeon --tag launch-tag "say hello"` | Same, and tags the new session for oc-tags cost attribution |
| `/kill` | *(reply to a session notification)* | Terminates the session (resolved from replied-to message) |
| `/interrupt` | *(reply to a session notification)* | Interrupts in-flight processing without destroying the session (like Ctrl-C) |
| `/compact` | *(reply to a session notification)* | Summarizes (compacts) the session's conversation to reduce context |
| `/mcp list` | *(reply to a session notification)* | Lists MCP servers with connection status |
| `/mcp enable <server>` | *(reply to a session notification)* | Connects (or reconnects) an MCP server |
| `/mcp disable <server>` | *(reply to a session notification)* | Disconnects an MCP server |
| `/model` | *(reply to a session notification)* | Shows the current model and lists available bare ids grouped by provider (goose only) |
| `/model <model-id>` | *(reply to a session notification)* | Switches the goose session's model for the next turn (and pins Opus/Neon via `model-switch` where installed) |
| `/rename <new title>` (Slack: `/retitle <new title>`) | *(reply to a session notification)* | Renames the session's channel and topic line to the given title. Worker-only — never reaches opencode |
| `/tag` | *(reply to a session notification)* | Lists untagged sessions ranked by list-price dollars, each with a tap-to-copy `/tag <id>` |
| `/tag list` | *(reply to a session notification)* | Lists tags defined so far, with session counts |
| `/tag <tag>` | *(reply to a session notification)* | Tags the replied-to session |
| `/tag <session-id> <tag>` | *(reply to a session notification)* | Tags a specific session — the one you are replying to only routes the command |
| `/quote [<session-id>] [full] [prev\|more\|since <time>\|<N>]` | `/quote, /quote 3, /quote since 00:07, /quote full` | Quotes recent turns from a goose session for answering via a modal dialog (goose only) |

**Naming the session explicitly (`pigeon-4ogz.1`).** `/kill`, `/interrupt`, `/compact`, `/mcp`, `/model` and `/quote` take an optional session id right after the command — `/kill ses_e71285de`, `/mcp <id> enable slack`, `/model <id> <model-id>` — so they work anywhere, including `#alerts` (which has no session), without finding the session's channel (and in a thread, where slash commands cannot be typed). The id is a full `ses_`/`gse_` id or a prefix of at least 8 characters after `ses_`/`gse_`; an exact id wins, a unique prefix resolves, and an **ambiguous prefix is refused with the candidates** and nothing is queued, because `/kill` is destructive. Arguments that do not parse (`/kill now`, a too-short `/kill ses_abc`, a bare `/mcp`) are answered with usage and never forwarded to the session as a prompt, the same rule `/launch` and `/tag` follow (before this they fell through as prompts). The lookup is not scoped to the chat it was typed in: any allowed chat can name any session, which assumes every allowed chat is the owner's alone, as `/launch` already does. The parsers live in `worker/src/chat/commands.ts`, shared by every chat ingress. Behind them, every outbound provider call goes through `worker/src/chat/` (`ChatTransport`, picked by the chat address), and every topic write that follows a provider call (`finalize`, the create-failure cleanup, steal, `markOpen`, `markClosed`, the provisional and manual renames) is scoped to the row's `chat_id`, so a slow provider call that finishes after the row moved to another chat misses it.

**`/launch` directory shorthand:** A bare word like `pigeon` expands to `~/projects/pigeon`. Full paths (`~/projects/pigeon`) and `~`-prefixed paths also work.

**`/launch` creates the session's Slack channel immediately (`pigeon-ailu`).** Right after registering the session with the worker and accepting its first prompt, `ingestGooseLaunchCommand` calls the worker's `POST /topics/ensure` (`provisional: true`, `title: provisionalLaunchTitle(prompt)`, `dir`) so the channel exists while the first turn is still running, and attaches an **Open channel** URL button to the `/launch` confirmation (retried once without buttons on a provider 400). On failure or a 10s wait timeout, the launch still succeeds, warns loudly in the confirmation, and falls back to lazy channel creation when the first turn ends. To avoid orphaned/duplicate channels on slow creates, the daemon does not abort the in-flight HTTP request when its 10s wait expires, and the worker registers `resolveTopic` under `ctx.waitUntil` so a disconnect does not normally cancel between `conversations.create` and D1 `finalize`. Deploy order: worker first, then daemons (an old worker's 404 warns and falls back to lazy creation). Scope is `/launch` only; `honk launch` and `swarm_launch` keep lazy creation.

**`/launch --tag <tag>`** records what a session was launched to *do*, so oc-tags attributes its
list-price dollars to that work instead of the directory-derived `auto:` fallback (`auto:pigeon`)
that says nothing — which is where roughly two thirds of the dollars sit. It is an **override, not a
creation**: every session always has exactly one tag. Five things about it are load-bearing:

- **The flag is positional.** It is recognised only as the *first* token of the prompt tail, right
  after `<dir>`. A `--tag` later in the prompt is ordinary prose. A `#tag` sigil was rejected for
  this surface: a prompt legitimately starting `#4231 is failing, fix it` would have `4231` eaten as
  a tag and the prompt silently shortened. The residual hole is a prompt whose *first* token is the
  literal `--tag`, which is the same mechanism at a far lower base rate; near-miss spellings
  (`-t`, `--tag=x`, an iOS em dash) are answered with usage rather than eaten.
- **A malformed `/launch` now answers with usage** instead of falling through to the plain-message
  path, where the typo would be injected into a live session as a prompt. That includes the flag in
  the wrong position, which used to read as `--tag is not recently seen` or a session in
  `~/projects/--tag`.
- **The tag is applied AFTER the session is created and prompted**, and can never cost a launch.
  (It can delay the *confirmation* and the poller ack by up to the 20s oc-tags timeout.) That is safe because oc-tags attribution is retroactive: `report`/`top` join costs against
  `tags.db` at read time, so a tag written a second late still covers every dollar the session ever
  spends. The tag branch has its own `try`/`catch` — a throw would skip the poller ack, and a
  redelivered `launch` is a *duplicate session*.
- **Every failure names a reason in the chat reply**, because nobody reads stderr from a phone:
  not installed, `oc-tags timed out after 20s` (execFile's timeout kill prints nothing else), or the
  *last* line of stderr (a locked `tags.db` prints a 20-line traceback). Success prints oc-tags' own
  confirmation line, since oc-tags lowercases and a line of pigeon's own could name a tag the chart
  never shows.
- **The `🏷` line in the daemon's confirmation is the only authoritative word on the tag.** The
  worker's `Launching on …` ack is sent before any daemon has seen the command. Deploy daemons
  before the worker: an old daemon ignores the tag and launches untagged (no `🏷` line), while an
  old worker cannot emit the flag at all. The same holds for `--backend goose --tag`, which the
  worker refused until 555.29.7: an older daemon's goose branch had no tag handling.

**`/launch` starting model and `--model <id>` (`pigeon-op38`).** When `--model` is omitted, `/launch`
consults the host's default-model hook with the same contract as `honk launch`: `$HONK_DEFAULT_MODEL_CMD`
(present and empty disables it) or `$XDG_CONFIG_HOME/honk/default-model-cmd` (`~/.config/honk/default-model-cmd`,
`model-switch` on cloudbox and the Mac), invoked as an executable path before `session/new` with
`--tag <lowercased-tag>` when the launch has an explicit or inherited tag (no args when untagged). Its
first stdout line is applied with `session/set_config_option` (`configId: "model"`, on the session's
default provider) before the first prompt and is **not pinned**, so the session follows the fleet
Opus/Neon switch and the Neon cap like any other. If the hook is absent (devbox), goose's default is
kept silently; if the hook exits 0 with a stderr warning (e.g. stale follower state on the Mac), fails,
or setting its model fails, the launch still goes ahead and the confirmation warns plainly. With an
explicit `--model <id>`, the hook is skipped, the daemon checks that the id is bare (no slash;
`provider/model` is refused before minting; goose itself accepts any id, so a typo surfaces as the
first turn's 404 from the provider, as with `honk launch --model`), sets it before the first prompt (aborting without prompting if goose refuses or read-back disagrees), and where `model-switch`
resolves (`PIGEON_MODEL_SWITCH_BIN` or the profile directories; cloudbox and the Mac), pins an Opus
or Neon launch (`model-switch pin <id> opus|neon`, never a hold, which would also exempt it from the
Neon cap and the error reverts) right after the model is set and before the first prompt, since a
never-called session is what the controller moves first (models outside the pair need no pin). In
every case the confirmation reads back the session's active model (`_honk/model/list`, falling back
to read-only `sessions.db`) rather than assuming it. Deploy order for `--model`: daemons, then the
worker (an old daemon ignores the field and launches on the default model), then paste the
re-rendered manifest into each machine's Slack app so the `/launch` hint shows `--model` (runbook
"Changing the manifest later").

**Quoting goose session turns (`/quote`, beads `pigeon-14uk`, `pigeon-exmt`, `pigeon-woy2`, `pigeon-invx`).** `/quote [<session-id>] [full] [prev|more|since <time>|<N>] [--|—] [<notes>]` extracts and trims recent assistant turns from a goose session so you can answer specific points from Slack via a modal dialog. Goose sessions only (`session.backendKind === "goose-acp"`); bare opencode sessions are not supported. Requires honkd with `_honk/quote` (`honk-9qf.31.7`, notes support `honk-9qf.31.8`, `after` / `lastReplyId` support `honk-9qf.31.11`, time pick `honk-9qf.68`, `honk docs/chat.md`). Calling `_honk/quote` over ACP is a recorded human allowlist decision (2026-11-24, Jonathan) on `ALLOWED_ACP_METHODS` in `packages/daemon/src/goose/acp-client.ts`: it reads the session's transcript and runs one tool-less model call for the trim, executing nothing. Grammar: `/quote` quotes turns since your last message (`pick: "since"`), `/quote prev` since your previous message, `/quote <N>` the last N turns (`1 <= N <= 1000`), `/quote more` (`more full` / `full more` / `more all`) quotes replies after the session's previous quote's `lastReplyId` (`pick: {kind: "after", id, inclusive?}`, with `inclusive: true` if the previous quote ended on an in-progress reply), `/quote since <time>` (`HH:MM` or `MM-DD HH:MM`, matching the `# MM-DD HH:MM` quote header; combinable with `full`/`all` before or after, and notes) quotes every reply from that local time on (`pick: {kind: "time", from}` — resolved by honkd against its own header clock/TZ, inclusive of replies in that minute, or starting from the next reply after it with honkd's one-line notice; `since` followed by prose stays notes, while mistyped times like `since 25:99` return an ephemeral usage error; `--`/`—` escapes notes), and `full` (or `all`, when not followed by arbitrary prose) displays everything without trimming. Optional free-text `<notes>` (inline or multi-line; optional `--` or iOS em-dash `—` separator to escape notes starting with a flag/number; capped at 16,000 chars) act as a floor on selection in honkd, pre-fill matching passages' Answer modal inputs (`initial_value`, clamped to Slack's 3,000-char limit), and carry unmatched notes (plus any prefills from capped/omitted passages) into a `general` ("Other notes") modal box so no note is silently dropped (appended as `# Other notes` on submit, or sent bare if no passages are answered). If an older honkd ignores `notes` (returns neither prefills nor `unmatchedNotes`), the daemon warns and carries raw `notes` into `unmatchedNotes`. The daemon passes the bare program tag from a bound coordinator's `stallwatch:<tag>` binding whenever the quoted session is a bound coordinator so trim spend is attributed to the program rather than `stall-watcher-runs`.

- **Modal draft carry-forward (`pigeon-woy2`, D1 `slack_quote_drafts`):** Every Answer modal input sets `dispatch_action: true` (`on_character_entered`) and the modal sets `notify_on_close: true`. Live edits (`block_actions` from `quote_answer`) and any non-empty `view_closed` save the typed answers in `slack_quote_drafts` (Slack's `view_closed` omits input blocks by default, so an empty `view_closed` never overwrites a saved draft). Reopening an unsubmitted modal restores the saved draft. On `/quote more`, the worker merges the new quote with the session's previous quote (unless the previous quote was already submitted via `view_submission`, which records `submitted_at` and clears `draft_json` atomically in `db.batch`), so the new modal shows earlier passages (with saved drafts/prefills) plus the new passages (with new prefills), while the channel body post shows only the new replies. Deploy order: daemons first, then apply `d1-schema.sql`, then worker.
- **Coordinator `./sw say` posts (`pigeon-bvoy`, daemon SQLite `quotable_posts`):** `POST /alert` accepts an optional `quotable?: boolean` (default `false`; non-boolean returns `400 invalid_quotable`). When `quotable === true`, a named `topic` is set, delivery to that topic succeeds (not fallen back to `#alerts`), and `sessions.getByBoundTopicKey(topic.key)` finds a bound session, the daemon records the delivered post (`id: post_<uuid>`, `topic_key`, `session_id`, `backend_session_id`, `text`, `created_at` epoch ms; best-effort write, 30-day TTL swept by the hourly session reaper). `GET /goose/sessions/:sessionId/posts?since_ms=&limit=` (standard Bearer auth, matches `backend_session_id` or `session_id`, session-scoped across coordinator rotation, `limit` 1..1000 default 500 returning the newest N in `created_at ASC, id ASC` order, `200 {"posts": []}` for unknown/empty) serves them to `honkd` for merging into `_honk/quote`. Automatic stall-watch notices leave `quotable` unset so only `./sw say` posts are included.

The end-to-end flow:
- **Slash ingress:** The worker validates the command, replies with an ephemeral acknowledgment ("⏳ Quoting ..."), and queues a D1 `quote` command carrying `metadataJson: {pick, full}`.
- **Daemon extraction:** The daemon dispatches the command in the background (returning immediately from poll so other commands are not blocked), opens a separate dedicated honkd viewer connection (`session.backendEndpoint`), and invokes `_honk/quote` with a 10-minute timeout. Closing the connection cancels the trim upstream.
- **honkd semantics & fallback:** honkd reconstructs turns from the ACP log, applies system prompts and trimming in batches, and returns `QuoteResult`. `empty` is null|no_replies|nothing_since|nothing_kept (honkd falls back itself only for one prompt / never spoke, and says what was quoted in `notices[0]`).
- **Two outbox entries (`qt:` and `qa:`):** When passages exist, the daemon enqueues two threaded notifications through the durable outbox:
  - Body post (`qt:<session>:<cmd>`): renders summary, warnings, notices, and numbered quoted passages `[i] # header\n> line`. Sent without buttons so the worker's mention-link engine (`pigeon-ylx3`) can add URL buttons for any mentioned worker sessions.
  - Answer post (`qa:<session>:<cmd>`): posts "✍️ Answer K passage(s)..." with an inline "Answer" button (`quote:<commandId>`) and attaches the `StoredQuote` payload.
- **Worker quote storage:** When the worker receives `/notifications/send` with a valid `StoredQuote` and a `quote:<id>` button, it inserts the payload into D1 `slack_quotes` (`INSERT OR IGNORE`, 7-day TTL, swept hourly by cron) before posting to Slack, ensuring the button is never clickable without backing data. (Apply `packages/worker/src/d1-schema.sql` before deploying the worker; if the table is missing, the post proceeds and the button answers "quote expired").
- **Modal interaction (`views.open`):** Tapping "Answer" checks the owner (`ownerUserId`), looks up the quote from `slack_quotes`, and opens an answer modal via Slack's `views.open` within Slack's 3-second trigger window. The modal renders each passage read-only as `*[i]* <header>` with `> ` quote lines (split into ≤3000-char sections), paired with an optional multiline input `a<i>`.
- **Submission (`view_submission`):** Tapping "Send" validates owner identity, fetches `slack_quotes`, verifies at least one answer is non-blank, and composes the prompt formatted as `# <header>` followed by `> <line>` and the user's answer (unanswered passages dropped). It validates that the composed text is within `MAX_COMMAND_LENGTH` (35,000 characters; rejects with modal error if exceeded). It re-resolves the target session from the channel handle (routing to a rotated coordinator if replaced, prefixing the copy post with a notice), queues the prompt as an `execute` command with `metadataJson: {senderId: user.id}` (the user's identity), dedupes on Slack's `view.id` via `slack_seen_events` in one atomic `db.batch`, returns `{response_action: "clear"}`, and in `ctx.waitUntil` posts the `🧑 via /quote\n<text>` copy to the channel.

Limits:
- Stored quotes are capped at 45 passages and 100,000 characters total (`QUOTE_MAX_PASSAGES`, `QUOTE_MAX_TOTAL_CHARS`), and single stored passages capped at 6,000 characters of lines.
- Body post is capped at 12k characters, stopping adding passages and ending with `… <k> more passage(s): open them with Answer.` (the modal still has them all).
- An answered passage longer than 12 lines or 1500 chars is quoted elided in the composed answer (first 4 and last 4 lines with `> …` between, lines truncated at ~180 chars if still over 1500 chars).
- Slack modals allow ≤100 blocks; passages that would exceed 99 blocks are omitted with a context block advising the user to answer remaining passages in-thread.
- Composed answer text must be ≤35,000 characters.

Known limits: a daemon restart mid-trim loses the quote silently (the command is acked at dispatch), a goose session registered notify:false never shows the quote, honkd older than honk-9qf.31.7 answers -32601 (but first activates the session — so deploy honk first).

Deployment order: honk (honkd with `_honk/quote`) on every machine, then apply `d1-schema.sql`, then daemons (`scripts/deploy-daemon.sh` on all machines), then worker, then the manifest (`packages/worker/slack/manifest.template.json`, no new scope or app reinstall needed).

### Attaching to a headless session

From a terminal on the machine, connect to a session launched via `/launch`:

```
opencode attach http://localhost:4096 --session <session-id>
```

The session ID is included in the confirmation message the chat shows.

Where the daemon can resolve `oc-auto-attach` (on its PATH, or pinned by `OC_AUTO_ATTACH_BIN`; today only cloudbox), both `/launch` and `/launch --backend goose` also open the new session in nvim+tmux: the opencode TUI once the prompt was sent or is unconfirmed, `honk chat` once goose accepted the first prompt (via `oc-auto-attach goose:<goose id>`, honk-9qf.30). It logs to `/tmp/oc-auto-attach.log`. Best-effort; a failure to open never affects the launch or its reply.

### Notifications

Opencode events (stop, question, error) are sent back to the chat, tagged with the machine name: a post in the session's own Slack channel. A thread reply under a post is routed to the session like any message in its channel. Each notification includes the session ID on its own line for easy copy-paste.

**Durable notification delivery:** Stop, question, and swarm mirror notifications are routed through the daemon's durable outbox. The daemon accepts the event (HTTP 202), stores it in a SQLite outbox, and returns immediately. A background OutboxSender delivers to the chat every 5s, retrying with backoff on failure. The worker deduplicates by `notificationId` so retries are safe.

**That durability starts at the daemon's front door, and the hop to it was the gap (`pigeon-mavq`).** A stop used to be one fire-and-forget POST gated by the plugin's circuit breaker: if the breaker happened to be open, the notification was dropped outright — no retry, no outbox row, nothing but a log line. It was found because a user's answer appeared in the TUI and never in the chat; the breaker had been opened 19 seconds earlier by a *different* session's `/session-start`, and took two unrelated sessions' answers with it.

Stops now take the same path questions already did — enqueue first into `StopDeliveryQueue` (`stop-queue.ts`, cap 32, 10-min TTL), deliver via `sendStop`, no breaker. Four things about it are load-bearing:

- **Every entry carries a client-minted `notification_id`** (`s:<sessionId>:<msgId>.<seq>`), and the daemon uses it as the outbox key. Without it `/stop` mints `s:<session>:<Date.now()>` per request, so a retry of a POST that timed out *after* being processed would post to the chat twice. The daemon validates the key against the sending session, because it is a PRIMARY KEY and a key naming another session would collide with that session's row, return "already queued", and make the caller mark its own stop delivered — a silent loss. An invalid key falls back to the server id and warns; it is never a 4xx, because 4xx is terminal plugin-side.
- **The seq matters as much as the message id.** A late `message.updated` for an already-completed message clears the plugin's dedup guard, and the next idle legitimately sends the newly accumulated text of the *same* message. A key without the counter would silently swallow that second notification.
- **Outcomes are classified, not booleaned.** Any 2xx is delivered — including `{ok:true, notified:false}` for a quiet session, which is a *decision*; retrying it would burn the TTL and then raise a false alarm on every lgtm review. 5xx and transport failures retry. A 404 is repaired rather than dropped (re-register, retry once) because the daemon's reaper deletes a session row after 7 days idle while the plugin still believes it is registered.
- **Retry (rate-limit) notifications are deliberately NOT queued.** One per session every 30–60s during a storm; they are stale by the next attempt, so queueing them would evict the real answers.

**Deploy order: daemon before the serve pool.** A new plugin against an old daemon is the one skew that could produce duplicates, since the old daemon ignores the key. The plugin defends itself — an ambiguous *timeout* stays terminal until it has seen a daemon echo a key back, which is exactly today's behaviour — so the skew degrades to a possible dropped stop, never to a duplicate in every topic.

**The breaker still exists, and answers exactly one question: is the daemon reachable?** It is kept because `ensureRegistered` is awaited *inside* the event handlers, so a down daemon would otherwise cost every session a registration timeout inline. It is now tripped only by transport failures — never by an HTTP status (a 404 for one reaped session used to silence every session on the serve) and never by a `SyntaxError` from a truncated body (headers arrived; that is what opened it in the incident). Trips log `breaker opened {route, reason, openUntil}`; diagnosing this incident required correlating two unrelated lines 19s apart.

**TUI-typed prompt mirror:** A prompt typed directly into the opencode TUI is posted into the session's topic as `🧑 <session>` (outbox `kind='mirror'`, `notificationId` `m:<sessionId>:<messageId>`), so a topic is no longer one-sided — it shows the prompts as well as the answers. The plugin accumulates user-role parts per message, flushes after 500ms of quiescence, and POSTs to daemon `/mirror`.

"Typed into the TUI" is the **intent**, not the implemented predicate, and the gap between them has already caused one incident. What actually mirrors is *any user-role message not found in `injected_prompts`*. A session started by the `opencode-launch` CLI recorded nothing there, so its launch prompt mirrored even though no human typed it and the session is headless — which is how lgtm's automated reviews came to post `🧑 pr-4222 / Read the file .lgtm-review-prompt.md ...` into the chat (`pigeon-8zqt`). Reason about this feature from the predicate, not the name.

That specific hole is closed at the source (`pigeon-w36w`): **`POST /injected-prompts`** is a record-only route — it writes one count for `(sessionId, sha256(text))` and does nothing else, no prompt sent, no session created — and `opencode-launch` calls it in the window between session create and `prompt_async`. It is the only way for an out-of-process launcher to participate in the suppression contract; both in-process writers couple recording to injecting. Callers send **raw text and let the daemon hash it**, because the main caller is bash and a hash that drifts by one byte fails silently as a no-op. Note the deployment shape: the daemon is per-machine and `opencode-launch` is a nix package, so the two can be skewed in either direction. Both skews degrade to "the prompt echoes" — never to a lost prompt — and the new-launcher-old-daemon case prints a warning rather than failing.

Do **not** reach for `synthetic: true` on the launch part as a shortcut. The plugin does drop synthetic parts, and it does work, but a session whose only user message is synthetic **never gets a title** (measured: 40 s for a control vs. never for the synthetic one), which would leave every CLI-launched channel named after its bare path and permanently `name_provisional`.

**Ancillary posts honour the quiet policy.** Both the mirror and the swarm feed are gated by `shouldEmitAncillaryFor` (`daemon/src/ancillary-gate.ts`), which applies the *same* `effectiveNotifyPolicy` + TTL used by `POST /stop`: `errors-only` and `none` suppress, everything else emits, and every error path fails **open**. Without it a declared-quiet session had its Stop suppressed while its mirror and swarm posts still landed — and since a quiet or non-`/launch` session's channel is created lazily by its first notification, each leak also created a channel, producing one channel per automated PR review. There is no ancillary analogue of an "error", so `errors-only` suppresses these outright. A swarm **retraction** (`wc:`) is the deliberate exception: it follows the fate of the `w:` notice it retracts rather than re-reading policy, because a suppressed retraction would strand a live notice that can never be withdrawn.

Prompts the daemon *injected* must not be mirrored, because the chat already showed them — and they arrive as ordinary user messages, indistinguishable from typing. So the daemon records `sha256(prompt)` in a counted `injected_prompts` table (15-min TTL, swept by the session reaper) immediately **before** each injection, and `/mirror` consumes one count and stays silent on a hit. Two details are load-bearing rather than defensive:

- **Recorded before the HTTP call, never after the response.** `prompt_async` is non-idempotent and a 30s timeout may mean *processed* (`worker/delivery-policy.ts`). A response-time record loses the race to the events it exists to suppress.
- **Counted, not single-use.** A plain row is consumed by the first of two identical prompts and the second echoes. Sending `continue` twice inside 15 minutes is routine, and arbiter retry-after-timeout produces byte-identical re-injections.

Four things are deliberately never mirrored: subagent sessions, parts marked `synthetic`, messages yielding no text parts, and empty/whitespace text. The third is not hypothetical — a **compaction marker is a user-role message whose only part is `{type: "compaction"}` and it is not flagged synthetic**, so without that rule every compaction posts an empty message. A post-compaction *resumption* prompt, by contrast, does mirror and should: it is a genuine input that redirects the session.

Both remaining leaks fail toward silence rather than duplicates (an unconsumed count suppresses an identical TUI prompt for ≤15 min; an undiscovered session drops its mirror). That direction is deliberate — a missing post is a gap, a duplicate post is noise in every topic on the machine.

**Turns from other honkd clients:** When a goose session is driven by an external client (such as honk chat or an autonomous coordinator) via honkd, honkd emits `turn.started` and `turn.ended` events to pigeon's `POST /goose/turn-event`. The daemon routes `turn.started` through the `/mirror` pipeline (`m:<sessionId>:h-<id>`) to display the prompt in the session's topic or channel (capped at 4096 characters, leaving the human anchor unmoved), and routes `turn.ended` through the `/stop` pipeline (`s:<sessionId>:h-<id>`) using `renderHookTurn` to display the final reply. The stop row carries an `after_notification_id` dependency on the mirror row, preventing replies from overtaking prompts within the same turn. Turns initiated by pigeon's own goose runner carry pigeon's command ID in `client_req_ids` and are skipped (`{ok: true, ignored: "own_turn"}`) by checking `storage.gooseInflight` and the outbox, avoiding duplicate posts. A runner turn abandoned as stalled (`:stalled` notice, in-flight row retired) has its eventual reply posted under `h-<id>` when honkd finishes it. Requests are idempotent on the sanitised `h-<upstream_id>` identifier. Legacy goose rows with NULL `backend_session_id` are not matched. Responses follow the turn-hook contract: any 2xx (including ignored) acknowledges receipt, 4xx is permanent (honkd drops the event), and 5xx or connection errors are transient (honkd retries with backoff). A wrong or missing token returns 401, causing honkd to drop every turn event (visible only as honkd warnings). Deploy order: deploy pigeon with this route before enabling honkd's `--turn-hook-url`, otherwise a 404 from an old pigeon is treated by honkd as permanent (4xx) and dropped without retry.

**Token usage footer:** Stop notifications include a compact `📊 12.3K tokens · 7% · 🧠 claude-opus-5` footer showing the cumulative context-window usage reported by the latest assistant message, its percentage of the model's context window, and the model that produced it. For OpenCode, sourced from `message.updated` events (the model id comes off the same snapshot as the counts, so it is the model that actually answered rather than the session's configured default). For goose sessions, usage comes from `usage_update` / `turn.ended` (with cost shown for workers and omitted for stall-watch coordinator sessions bound to `stallwatch:<tag>`), and the model comes from `turn.ended.model` if present, otherwise read-only from `~/.local/share/goose/sessions/sessions.db` (`usage_ledger` latest non-compaction row, falling back to `sessions.model_config_json.model_name`; fails open).

**Tag in the footer:** the `🆔 <sessionId>` line carries `· 🏷 <tag>` when the session has a **manual** oc-tags tag (the old `📂 cwd · 🖥 machine` line was removed in `pigeon-5sht`). Stop and question notifications only — the swarm feed's four call sites across three modules were judged not worth threading a lookup through for a dispatch notice. The wizard step is included deliberately: it edits the question's own message in place, so a tag on one and not the other would read as the tag changing.

Three things shape `daemon/src/tag-resolver.ts` and are easy to undo by accident:

- **`get()` is synchronous and answers only from cache.** Notifications are formatted inside request handlers, and `POST /question-asked` is awaited by the plugin under a 3s timeout. A subprocess on that path is a latency risk for a decorative line, so refreshes run beside it (`warm()` on `/session-start`, and a fire-and-forget refresh on a stale read — it does not *await* the spawn, though a miss does pay the few ms of resolving the binary and forking). A session whose tag is not cached yet renders without the line. Making `get` async is how this feature starts costing questions.
- **`warm()` never caches a negative, and that is the whole reason tagged launches work.** `/launch --tag` and `opencode-launch` both tag a session *after* creating and prompting it, so the warm-up at `/session-start` races that window and sees it untagged. Caching that would hide the tag from the session's first notification — the one read seconds after the chat says `🏷 Tagged …`. Both writers also call back on success (`onTagged` → `refreshNow`), and an invalidation bumps a generation counter so a lookup that began before `oc-tags set` committed cannot write the pre-tag answer back over it.
- **Only `manual` renders.** Every session always has a tag, but an untagged one resolves to `auto:<dir>` — which says nothing the cwd on that same line does not already say. `oc-tags which` reports the source; pigeon filters on it.
- **Pigeon implements no precedence.** The tag comes from `oc-tags which <session>` (session tag > `auto:`), for the same reason `/tag` shells out: a second implementation drifts, and the tag beside a session would end up disagreeing with the tag its dollars are charted under. A stale entry is served while its refresh runs (the tag changes rarely; blanking it would flicker), and `/tag` invalidates on success for the tagged session.

Failure is always silence: no binary, non-zero exit, timeout, unparseable output all cache a null and omit the line, with one warning per session rather than one per notification.

**No reply hint.** Notifications carry no "how to reply" line (and questions none for a custom answer); replying in the session's channel or thread remains the primary answer path, including the custom-answer path for a question whose `custom !== false`. Nothing reads `QuestionInfoData.custom` for rendering any more.

**Question notification reliability:** When the plugin receives a `question.asked` event, it enqueues the question in an in-memory retry queue that bypasses the circuit breaker and calls `sendQuestionAsked` with a 3s timeout.

**A quiet session's questions are delivered, but unthreaded (`pigeon-c501`).** Every other suppressible event is telemetry — silencing a Stop changes what a human *sees*. A question is a blocking call *to* a human, and the chat is the only answer channel a headless session has, so suppressing one is not "quiet", it is a silent indefinite hang: the drop is one-shot, no later policy read re-fires it, the plugin's queue gives up after 2 minutes, and its `onExpired` only logs. So under `none` or `errors-only` the daemon still posts the question, with `threaded: false` and no `dir`, which removes the actual harm — **a question would otherwise create the very channel the quiet policy exists to prevent** — while keeping it answerable. It lands in `#alerts` instead of a session channel; both button and reply-to-message routing are thread-independent, so answering works normally.

`threaded: false` must be set **explicitly**. The worker gates on `threaded !== false`, so an absent field still takes the threaded path, and omitting `dir` alone does not stop topic creation.

Note what this does *not* change: a genuine non-abort `Error` under `errors-only` still delivers threaded and can still create a topic. That carve-out is deliberate — it is how failing automation shouts.

**All four emission sites share one derivation** (`resolveEffectivePolicy` in `daemon/src/notify-policy.ts`, `pigeon-twdw`): `POST /stop`, `POST /question-asked`, the ancillary gate (mirror + swarm feed), and `explainQuiet`. Before this, the matrix was derived in three places and omitted in a fourth — which is exactly how both `pigeon-8zqt` and `pigeon-c501` happened. **Teach any new layer to the resolver, not to a call site.** Its `tag` parameter is a typed union because it is templated into the `[<tag>] automated quiet expired` line that ops greps; a typo would silently fragment that audit trail.

**Multi-question wizard:** When a question has multiple sub-questions, the daemon renders them one at a time in a single chat message that is edited in-place as the user answers each step. Button callbacks include a version number (`cmd:TOKEN:v{version}:q{index}`) to prevent stale presses. On the final step, all accumulated answers are delivered to the plugin as a single reply.

**Rate limit retry notifications:** When OpenCode hits a rate limit and retries, the plugin detects `session.status` events of type `"retry"` and sends a notification with the attempt number, error message, and next retry time.

**Message splitting:** When a notification body exceeds 4096 characters (the daemon's chunk size, a limit kept from Telegram's; Slack accepts it), it is split into multiple messages at natural boundaries (paragraph breaks, line breaks, sentence ends). Reply markup is attached only to the last chunk.

**Tables and goose markdown render natively (`pigeon-p909`, `pigeon-6mkr`).** A stop notification is sent as **one** Slack markdown block instead of plain chunks when its body contains a GFM pipe table, or when it comes from a **goose-acp session** (honkd hook turns, pigeon's goose runner turns and its notices), whatever the body contains. Designs: `docs/plans/2026-11-02-telegram-rich-tables-design.md` and `docs/plans/2026-11-03-goose-rich-markdown-design.md` (written for Telegram's markdown dialect, since deleted; Slack's is plain GFM). Five things are deliberate:

- **The trigger is tables, or a goose session.** An opencode message without a table renders as plain chunks (its plugin already strips markdown, `stripMarkdown` in `opencode-plugin/src/message-tail.ts`); a message with one also renders its other markdown. Goose agents write markdown (`**bold**` lead-ins, nested lists, quotes) and nothing strips it, so their turns are always offered rich; the test is `session.backendKind === GOOSE_BACKEND_KIND` in `handleStopBody`. Changing the trigger is the `requireTable` option of `buildRichMarkdown` (`daemon/src/rich-markdown.ts`).
- **The daemon prepares the markdown** (`sanitizeBodyMarkdown`): a `---` under prose gets blank lines so it cannot make a heading, a `# heading` under a non-blank line and an unquoted line under a `>` line get a blank line so neither folds into the line above, lone newlines become hard breaks (plain text kept every newline), tables get blank lines around them, and an agent's unclosed top-level fence is closed. Pigeon's own header and footer are converted from their entities to markdown with everything escaped. No rich send above 12000 code points (`SLACK_RICH_MAX_CHARS`) or 20 columns.
- **The plain chunks are still built and stored.** The payload carries `rich: {markdown, dialect: "slack"}` beside `messages`; chunk 0's request carries both. The worker sends the markdown block only when `dialect` is `"slack"` (a row queued before Telegram was deleted has none, and the outbox drops its `rich`, so it goes plain) and `SLACK_MARKDOWN_BLOCKS` is not `off` (kill switch). It answers `rich: "sent"` (the one message is the whole notification; the outbox skips the other chunks) or, on a 4xx other than "thread not found", warns `rich message rejected, sending plain`, sends chunk 0 plain and answers `rich: "fallback"` with `richError`, and the outbox sends the rest. A 5xx is not a rejection: it is a 502 and the outbox retries rich. Either deploy order is safe: an old worker ignores `rich` and answers without the field, which the daemon treats as plain.
- **Reply routing is by the stored post.** A reply in the thread of a rich post is routed through the `slack_posts` row of its parent, whose stored text is the plain chunk (`text`). Rich messages are never edited: only questions are, and questions are never rich.
- **Nothing is lost to rich.** A rich send is recorded under `<notificationId>#rich`, so a retry whose first response was lost is answered `deduplicated` with `rich: "sent"` and the remaining chunks are still skipped. A link-keyboard 400 on the rich send is retried rich without the buttons before it counts as a rejection. A rich send that fails upstream twice (a 5xx or unparseable answer, which is not a rejection) has `rich` removed from its outbox payload and goes plain from then on.

**Buttons for mentioned sessions (`pigeon-ylx3`).** Any notification whose text mentions another session's id gets a url button to that session's channel, the same kind of button `POST /alert` `links` produce. It is aimed at coordinators reporting on workers, but applies to every `/notifications/send` (opencode stops, goose turns, swarm notices, mirrors). The worker does it (`worker/src/mention-links.ts`), so it needs no daemon deploy. An id is `ses_`/`gse_` plus at least 8 characters, and is matched as a prefix, so the shortened `ses_e71285de` that coordinators write works. The label is the topic's title. Mentioning the session's own id, a prefix matching more than one topic, a session with no topic, and a worker named only by description all get no button. A request that carries its own keyboard (a question's answer buttons) is left alone. Like alert links it fails open: a lookup error sends without buttons, and a provider 400 on the added keyboard is resent once without it. A message the daemon splits gets, on each chunk, buttons for the ids in that chunk.

**Plain alerts and link buttons (`POST /alert`):** `{text, severity, links?}`. The daemon posts `text` to Slack's `#alerts` through the worker's `POST /messages/send`, falling back to a direct call when the *worker* fails (the `#alerts` incoming webhook `PIGEON_SLACK_ALARM_WEBHOOK_URL`; `direct-slack-alarm.ts`, which can post to that one channel only), in which case the alert ends `· sent direct; worker: <reason>` and one `worker-health-fallback` alert per failure kind per hour is recorded (chat-transport phase 1, `pigeon-lenr`; `daemon/src/alert-notifier.ts`) — no topic, so it lands in `#alerts` — and is not split, so callers keep it under 4096 characters. `links: [{label, sessionId}]` is optional. For each session that has a channel, it adds one url button (the `url` the lookup returns, `https://<domain>.slack.com/archives/<channel>`; the daemon builds none itself), so a digest that names sessions lets you tap straight into a session's thread and answer there. The mapping lives only in the worker's D1, so the daemon asks per alert with one `POST /topics/lookup`, bounded at 2s (`daemon/src/alert-links.ts`). The lookup's time is taken out of the send's own 10s bound, so a links-bearing alert answers within the same ~10s as a plain one. Callers should still set their HTTP timeout somewhat above 10s, because a timeout of exactly 10s can report failure for an alert that was posted. Four things are deliberate:

- **It fails open, always.** If `links` is malformed or names a session with no topic, if the worker is unreachable or slow, or if this host has no worker connection, the alert is still sent, just without those buttons. Status codes are unchanged, and a bad `links` can never turn a 204 into a 4xx. Without a keyboard the send is byte-identical to an alert with no `links`.
- **A provider 400 on the keyboard is retried once without it.** A 400 means nothing was posted. A timeout or 5xx is *not* retried, because it may have posted. (One deliberate exception sits underneath this ladder: a *worker* leg that times out or fails is re-sent once on the direct path, because for an operational alert a duplicate beats silence. A 400 or 429 relayed by the worker is never re-sent direct.)
- **The list is deduped, capped at 8 buttons, and labels are truncated to 64 characters.** Topics are created lazily, so a quiet or never-notified session gets no button. A closed topic is still linked, because it stays readable. But topics are closed only when the session is gone or idle for 7 days, so a reply typed there may answer "Session not found".
- **The worker-health monitor ignores the lookup.** A decorative call must not be able to raise a worker-down alarm.

**Named topics (`POST /alert` `topic`).** `topic: {key, name}` puts the alert in a channel of the caller's own instead of `#alerts`: one per key, created on first use with `name` and reused afterwards (a changed `name` is ignored). `key` is `[A-Za-z0-9:._-]{1,64}`. The worker owns the mapping (`POST /topics/named`, D1 `named_topics`), and the daemon resolves the key in parallel with the link lookup, bounded at 3s, then sends the alert itself. It fails open the same way links do: a bad key, no worker, or a create failure puts the alert in `#alerts` with the usual 204. If a send reports the topic deleted, the worker recreates it once. A topic closed (archived) by hand is reopened at most once an hour. Two things are deliberate:

- **`named_topics` is a separate table from `topics`.** Everything that reads `topics` assumes a session owns the row: the orphan-closer closes rows whose session is gone, the reaper deletes them 30 days later, and inbound routing sends messages typed there to that session. A named topic has no session, so as a `topics` row it would be closed after a week and later deleted. The separate table exempts it from all three with no special cases.
- **Typing in a named topic injects nothing** unless the topic is bound (below). No session reads it, so the worker replies with a short hint pointing at the link buttons, at most once per topic every 10 minutes, instead of the generic "Could not find session" error.

**Binding a named topic to a pull-mode session.** A digest that wants to read replies typed under it registers a `goose-pull` session with `POST /session-start` carrying `named_topic: {key, name}` and `notify: true`. Through this route only pull sessions (`goose-pull`) may be bound; this is enforced by the daemon (`named_topic_error: "not a pull session"` otherwise) so that interactive sessions are never bound by mistake. goose-acp sessions are bound through `/goose/sessions` instead (below). The daemon registers the session with the worker first, then calls `POST /topics/named/bind` (D1 `named_topic_bindings`, one topic per session and one session per topic). The response always carries `machine_id`, and with `named_topic` also `named_topic_bound` and, when false, `named_topic_error`. It stays HTTP 200 either way, because the session itself registered; a client must treat anything but `named_topic_bound: true` as "not bound" (an old daemon simply omits the field). Note that `named_topic_bound: false` with `named_topic_error: "bind timed out"` is indeterminate — the binding may exist; a client should retry the start (idempotent) or call `/session-unbind`. Then:

- **Plain messages typed in a bound topic go to the session**, the same path as a message in a session's own topic, so a `goose-pull` session banks them (owner allowlist, no forwards, text only). Slash commands (`/kill`, `/interrupt`, `/compact`, `/mcp`, `/model`, `/tag`, `/launch` inheritance) deliberately do **not** follow a binding and still answer "Could not find a session for this topic": a pull session has nothing for them to act on, and a `/kill` typed under a digest is not a way anyone means to delete its reader.
- **A binding is inert without a worker `sessions` row** (the lookup joins it), so a session that is unregistered or swept puts the hint back by itself rather than answering "Session not found". `/sessions/unregister` also deletes the binding.
- **A bound session gets no channel of its own**: its notifications go into the bound topic. If that thread was deleted out of band they take the ordinary `#alerts` fallback; they are never recreated as a session topic.
- **Unbinding is explicit**: `POST /session-unbind {session_id}` drops the binding (the hint returns at once) and leaves the daemon's session row alone, so the client can drain what was banked before it, then `DELETE /sessions/:id`.
- **Partial quotes**: where the chat supplies the highlighted part of the message being replied to, it is carried beside `inReplyTo` and returned by `/pull/drain` as `in_reply_to_quote`. (Slack supplies none today, so it is null there.)
- **When and where it was typed (`pigeon-9dnz`)**: the worker puts the Slack message's `ts` (as `messageTs`, and as epoch ms in `sentAt`) and its `thread_ts` (`threadTs`, only for a reply in a thread) in the command metadata; the pull adapter banks them and `/pull/drain` returns `sent_at`, `message_ts`, `thread_ts` (null for swarm rows and for messages from an older worker). `created_at` is the daemon's **bank** time, so a client judging how old an order is must read `sent_at`.
- **`always_on` on `POST /session-start` (`pigeon-9dnz`)**: a client that polls its bank continuously (the eternal-machinery BEAM's channel reader) registers with `always_on: true`, and its banked chat replies get no "Banked for … not running continuously" notice, which would be false for it, **while its reader is reading**: `/pull/pending` and `/pull/drain` record `sessions.pull_read_at`, and a read older than 30 s (`ALWAYS_ON_READ_FRESH_MS`) gets "Banked for X, but its reader has not read its messages for N min" instead, so a dead reader still leaves the human told. A non-boolean is a 400 before any write. Like `pull_sources`, it resets when a re-registration omits it. A client judging staleness should treat a null `sent_at` (older worker or daemon) as unknown, not fresh: `created_at` is always at or after it, so it can prove a message stale but never fresh.

**Binding a named topic to a goose-acp session** (for stall-watch coordinators). `POST /goose/sessions {session_id: <goose's id>, endpoint, cwd?, label?, auth_token?, named_topic: {key, name}}` registers (or re-registers) the goose session and binds the topic to its `gse_` row in one call. The response adds `machine_id`, `named_topic_bound` and, when false, `named_topic_error`, with the same 200-either-way contract as above; without `named_topic` the response is unchanged. Messages typed in the topic then prompt the goose session, and its turns are posted there. A caller should repeat the call until it sees `named_topic_bound: true`; that is the idempotent retry, **provided it resends the same fields** (`registerGooseSession` overwrites `cwd`, `label` and `auth_token` wholesale, so a retry without `auth_token` drops the per-session token). Rotation is the same call with the new goose id: the worker re-points the key, and once that bind succeeds the old row loses its pin. Four things are deliberate:

- **A bound goose-acp session is pinned.** The daemon mirrors the key into `sessions.bound_topic_key`; a non-NULL key exempts the row from the 7-day reaper and `cleanupExpired`, and the hourly reaper re-registers every pinned row with the worker, which keeps the worker's 14-day sweep away from it. A coordinator is woken straight through honkd, so pigeon may see nothing of it for weeks, and reaping it would unbind its topic silently. If the daemon loses its state, nothing refreshes the worker row and the sweep collects it as before. The pin lasts until a successful `/session-unbind` or `DELETE /sessions/:id`. Pull sessions are not pinned: they re-register every episode, and a pin would only make an abandoned mailbox immortal. A pinned row stays out of `GET /sessions?active=true` once its `expires_at` passes, though it is live.
- **The pin is written before the worker call and kept if the call fails.** The worker writes the binding as its last step, so a timeout or a reset after it is not proof of no binding, and an unpinned bound coordinator is the failure the pin exists to prevent. So a failed rotation leaves both rows pinned until a bind succeeds. A row whose bind never succeeds stays pinned until the caller deletes it.
- **A pull client cannot take a topic back from a goose-acp session.** `/session-start` with a `named_topic` currently pinned here to a goose-acp row answers `named_topic_error: "topic is bound to goose-acp session <id>"`. stall-watch's per-tick goose-pull upkeep would otherwise re-steal a migrated program's topic within minutes. To move a topic back, `/session-unbind` the goose-acp session first. The reverse (goose-acp taking a key from a pull session) is allowed: it is the migration step. For a loss-free move, bind the goose-acp session first (nothing new banks in the old mailbox after that), then drain the old mailbox, then delete the old row.
- **`/session-start` refuses backend-kind conversion** with a 409: a supplied `backend_kind` that differs from the stored one, any request against a `goose-acp` row, and any request asking to create one. The route rewrites the row wholesale, so it would re-point a goose session's endpoint or hand a live session to another adapter. goose-acp rows are owned by `/goose/sessions`. A row with no kind may still have one set.

**Inbound to a goose-acp session.** Four rules apply in `GooseAcpAdapter` before anything is sent:

- **Owner only, never forwarded** (`555.19`), the same rule as goose-pull. With `PIGEON_PULL_ALLOWED_USER_IDS` set (cloudbox), the sender must be in it (it is compared with the message's `senderId`, so on a Slack machine the list must hold the owner's Slack user id, the workspace secret's `ownerUserId`; a missing sender id fails closed. It is set on all four machines (that workspace's Slack owner id; a leftover Telegram id in the list is inert). With it empty, a session bound to a topic or channel accepts nothing and says so, naming the setting, while an unbound session accepts any sender the worker admits, as before. A forwarded message is refused either way. This covers prompts to an existing goose session only: `/launch --backend goose` carries no sender id and is not gated here.
- **No goose commands into a pinned session** (`555.22`). goose runs text whose first word is `/name` (built-ins such as `/clear`, `/goal`, `/grind`, `/prompt`, `/skills`, `/status`, and any recipe or skill name) and the phrase "Please compact this conversation" as commands. The worker intercepts only its own commands, so for a session with `bound_topic_key` set pigeon refuses those (`goose/builtin-commands.ts`). The rule is on the shape, not a list, because recipe and skill names depend on what is installed. A path like `/tmp/x` is not a command to goose and still goes through. Unbound goose sessions are unchanged.
- **Reply context** (`555.21`): a reply's parent message (or the highlighted part of it) is prefixed to the prompt as `[Replying to this earlier message in the topic: "<text>"]` (deliberately not "your" message: the bot also posts digests and pigeon's own replies there), capped at 500 characters. A goose command is passed through without it, so it still runs as one on an unbound session.
- **Image attachments** (`pigeon-9i07`): `image/png`, `image/jpeg` (including `image/jpg`), `image/gif`, and `image/webp` up to 5 MiB base64 (~3.75 MiB decoded, matching Anthropic's 5 MB base64 cap) are sniffed by magic bytes and forwarded as ACP `{ type: "image", data, mimeType }` content blocks alongside the caption (or no-caption placeholder) text in `session/prompt` and `_goose/unstable/session/steer`. Large Slack photos (>1568px) are already thumbnailed by the worker's `pickSlackFile`. Other MIME types, non-image bytes, and oversized images are refused before preflight with a clear message; a goose peer advertising `promptCapabilities.image === false` is refused after connect. Known limit: image bytes are not persisted in `goose_inflight_turns`, so a daemon restart while an image prompt is still `queued` (not yet sent to honkd) recovers only the text with an appended note that the image was lost and should be resent; once `sent`, honkd holds the turn and `resume_only` attaches by `client_req_id`.

**Pull-mode message banking and pull routes (`POST /pull/drain`, `POST /pull/ack`, `GET /pull/pending`).** A pull-mode (`goose-pull`) session cannot receive inbound pushes via `prompt_async`. Inbound messages are banked in the daemon's SQLite `pull_inbox` table and drained by the client over HTTP:

- **`pull_sources` on `POST /session-start`**: an optional array of sources the session accepts into its inbox. Allowed values: `"chat-reply"` (the human-reply source; renamed from `"telegram-reply"` in `pigeon-4ogz.14`, and the old name is still accepted and stored as the new one), `"swarm"`, `"swarm-remote"` (accepted legacy value from `pigeon-k0qn.6`; no longer required since `pigeon-nlfe`). Validation is strict: non-arrays (other than `null`), non-strings, or unknown values return `400 {error: "pull_sources must be an array of: chat-reply, swarm, swarm-remote"}` and write nothing. Passing `null` is treated as absent (resets to default). Fresh sessions default to `["chat-reply"]` (`pull_sources` column `NULL`).
- **Resets on absent re-registration**: Unlike other session fields, omitting `pull_sources` (or passing `null`) on a subsequent `POST /session-start` **resets** the setting back to default (`NULL` => `["chat-reply"]`). Unattended pull clients re-register on every episode; resetting when omitted turns swarm banking off automatically when a client disables it or rolls back to a version unaware of the field, without requiring an explicit un-registration or migration. Other session writers (`touch`, state updates) leave `pull_sources` untouched.
- **`pull_sources` gates ONLY swarm banking**: human-reply (`chat-reply`) banking for bound topics remains active regardless of `pull_sources` (even if empty).
- **Swarm banking for opted-in pull sessions**: All insertions into `swarm_messages` route through one helper (`bankOrInsertSwarmMessage`). When a swarm message targets a session with a pull backend (`goose-pull`) that opted into `"swarm"` via `pull_sources`:
  - It is banked directly into `pull_inbox` (`source: "swarm"`, `sender_id = from`, preserving `msg_id`, `kind`, and `reply_to`).
  - The background `SwarmArbiter` is bypassed entirely — no `prompt_async` calls, no 10-attempt retry loop, and no TargetUnavailableError.
  - Recipient chat notice (topic or channel) is enqueued at insert time (`enqueueSwarmChatNotice`) on fresh inserts (skipped on idempotent repeats) only when the pull session was registered with `notify: true`; default is quiet (outbox sender also drops any orphaned entries terminally with `notify_false_goose`).
  - `POST /swarm/send` returns `202 {accepted: true, msg_id: "...", banked: true}`. Non-banked sends omit `banked`.
- **Refusals at send time**:
  - `POST /swarm/schedule` targeting an opted-in pull session returns `409 {error: "scheduled messages cannot be banked for a pull session"}`. A pull session has no delivery clock to honour `deliver_at`, and moving scheduling onto the recipient was rejected.
  - Payloads exceeding 4000 Unicode code points (`[...payload].length > 4000`) return `413 {error: "payload exceeds maximum length of 4000 characters (...)"}`. The receiving client cannot accept larger prompts; refusing at send time tells the sender immediately rather than failing days later.
- **Non-opted-in pull sessions fail loudly**: Swarm sends to a pull session that did not opt in still insert into `swarm_messages`, fail arbiter delivery (~10 attempts with `TargetUnavailableError`), and notify the sender with `delivery.failed`. This keeps behavior intact for pull clients whose readers reject non-human-reply rows.
- **`delivery.failed` back to an opted-in sender is banked**: When delivery fails to any target and the original sender was itself an opted-in pull session, `notifySenderOfFailure` routes through the helper, banking the failure notice in the sender's `pull_inbox` (sender `pigeon`, kind `delivery.failed`, `reply_to` = original `msg_id`). The existing loop guard (`kind !== "delivery.failed"`) prevents notice loops.
- **Draining (`POST /pull/drain`)**: Claims unread messages up to `limit`. Each message includes `kind`, `reply_to` (`null` for `chat-reply` rows), and `from_machine` (the relaying machine name for relayed swarm messages, `null` for local rows or when the relay record does not match this message). Claim order prioritizes human replies: `chat-reply` rows claim before `swarm` rows, then `created_at ASC`, `msg_id ASC`. Peer chatter never crowds out the human's replies when draining under a limit.
- **Banked swarm rows are held after opt-out**: If a pull session re-registers without `"swarm"`, swarm rows already banked in `pull_inbox` are **held** — they are not served by `POST /pull/drain` and not counted in `GET /pull/pending` (total or `by_source`). This prevents an older client that does not understand swarm rows from rejecting them, acking them (losing the peer message with no `delivery.failed`), and misreporting them to the human as rejected replies. It also stops wake gates spinning on mail the client cannot collect. Held rows are not deleted: they serve again on re-opt-in, or expire via the maintenance sweep (which notifies `ses_` senders: "never collected ... safe to resend" if uncollected, or "handed to the target N time(s) but it never confirmed receiving it ... unconfirmed" if previously claimed). Held rows wait out the 7-day TTL (so a peer may hear nothing for up to a week) rather than being expired at opt-out, because keeping them makes re-opt-in recoverable and a client that is rolled back usually comes back. A row whose expiry notice keeps failing is retried every sweep and only logged. Acknowledging previously claimed rows (`POST /pull/ack`) and unacked alerts are unaffected.
- **Acknowledging (`POST /pull/ack`)**: Confirms receipt of `msg_ids` for a given `session_id`. Rejects unowned or unclaimed messages; returns `{ok: true, acked: [...], rejected: [...]}`. Acked rows stop serving and are reaped after 7 days.
- **Pending counts (`GET /pull/pending?session=<id>`)**: Returns `pending` (total unacked unexpired messages, excluding held swarm rows when the session is not opted in) and `by_source: {"chat-reply": n, "swarm": m}` (where `swarm` is 0 when held), always including both keys. Also returns additive fields `swarm_pending: [{msg_id, sender_id, kind, reply_to, created_at, claimed_at, claim_count}]` (newest-first envelope metadata, at most the 50 newest rows, so a fresh message is never hidden behind a backlog; empty `[]` when swarm is held or session unknown) and `swarm_pending_truncated: boolean`. `claimed_at` is the time of the *first* claim and is never refreshed by a re-claim; a row still claimed but unacked usually means its reader died before acking. The consumer is stall-watch's coordinator-mail wake, peeking who sent pending swarm mail without consuming it.
- **Expiry and maintenance (`runPullInboxMaintenance`)**: A periodic sweep reaps expired unacked rows:
  - Expired unread `swarm` rows notify a `ses_` sender with a `delivery.failed` swarm message via the helper (which banks if the sender is also an opted-in pull session). Wording distinguishes evidence: never collected (`claim_count === 0`: "was never collected and was NOT received... safe to resend") vs unconfirmed (`claim_count > 0`: "handed to the target N time(s) but it never confirmed receiving it... unconfirmed, resend only if a duplicate would be harmless"). Non-`ses_` or `pigeon` senders and `delivery.failed` rows are logged without notice. Swarm row expiry does **not** raise a pigeon alert; the sender gets a `delivery.failed` swarm message, which like any swarm message may appear as a notice in the sender's own topic.
  - Expired `chat-reply` rows alert the human in the chat as before.
- **The human-reply source was `telegram-reply` until `pigeon-4ogz.14`.** The daemon writes and reports only `chat-reply`; it rewrites banked legacy rows at start (`initPullInboxSchema`), reads a stored legacy `pull_sources` entry as `chat-reply`, and still accepts `telegram-reply` in `/session-start` (lanes sent it until every daemon had the rename). The coordinator tooling readers (stall-watch `replies.py`, lanes `lane-inbound.py`) accept both names and were deployed first, because each acks and rejects a row whose source it does not know.
  - Claimed-but-unacked alerts (30 minutes) are **unchanged for all sources**: if a message was claimed but never acked, the daemon alerts the human in the chat because an unconfirmed claim means the client crashed or wedged.

**`strict_topic: true` on `POST /alert`** (only meaningful with `topic`) makes the alert refuse rather than fall back to `#alerts`: an unresolvable topic returns `502 {error: "topic_unavailable"}` with nothing sent, and a provider 400 that survives dropping the buttons returns `502 {error: "rejected_in_topic"}`. Recreating a deleted thread still happens, since that stays in a topic. Use it when the text belongs only to that topic, for example because it quotes something typed there.

**`thread_ts` on `POST /alert` (`pigeon-9dnz`)** posts the alert as a reply in that Slack thread of the topic's channel. It is the `message_ts` (or `thread_ts`) of a pull row from the same channel, so a reader can answer a message under it. It needs `topic` and a Slack ts (`400 invalid_thread_ts` / `thread_ts needs a topic`, nothing sent). A chat 400 with it set (Slack's `cannot_reply_to_message`, `restricted_action_thread_locked`, `restricted_action_non_threadable_channel` are relayed as `rejected_format` 400s) is retried once in the topic unthreaded before the ladder's other rungs; a recreated topic drops it, and so does a topic that does not resolve without `strict_topic` (the alert goes to `#alerts` unthreaded). A parent that was deleted is not caught: Slack may accept the reply and leave it unseen. Underneath, worker `/messages/send` takes `threadTs` (only with `messageThreadId`) and Slack `sendMessage` sets `thread_ts`. An older worker ignores it and posts unthreaded. `/alert` still answers 204: it does not return the posted message's id.

### Media Relay

Files posted in a session's channel (up to 10 per message) are relayed to OpenCode sessions via R2:

- **Inbound**: Slack files → Worker (downloads from `files.slack.com` with the bot token, and stores in R2) → Daemon (fetches from R2, converts to data URI) → Plugin (sends as file part to `prompt_async`)
- **Outbound**: OpenCode file attachments → Plugin (captures FileParts and tool attachments) → Daemon (uploads to R2) → Worker (a file in the text post's thread)

Outbound was silently dead from March to November 2026 (`pigeon-4ogz.23`): the upload left with the MachineAgent client in `d9d70fe`, and `/stop` ignored the plugin's `media`. Now `/stop` only validates the files (base64 data URIs only, at most 10, 20 MB each, 30 MB in all, filename reduced to a basename) and parks them in the outbox payload as `mediaPending`, because the plugin gives `/stop` 3s. The outbox sender uploads them before the entry's first send (30s budget per tick), persists the keys as `media`, and sends them with chunk 0. A 4xx refusal drops that file; a transient failure holds the entry, uncounted and with its session's later entries waiting behind it, for up to 3 ticks, after which the text goes without the file. The rate governor counts each file as a post. Note the plugin forwards every file of the current message, so every image or PDF the agent *reads*, not just screenshots it takes, is posted.

Media is stored temporarily in the `pigeon-media` R2 bucket with a 24-hour TTL, cleaned hourly by cron.

### Topic Reaper and the daily close window

The worker's hourly cron (`crons = ["0 * * * *"]`) runs two janitorial topic jobs, on **different cadences on purpose** (`pigeon-4890`):

- **Reap** — `deleteConversation` on rows closed more than 30 days ago. Runs every tick. On Slack the row is just forgotten (bots cannot delete a channel).
- **Close orphans** — `archiveConversation` (a Slack archive) on `state='open'` rows whose session is gone or idle past the 7-day TTL. Runs on **exactly one tick per day, 04:00 UTC** (midnight EDT / 23:00 EST — the cron is UTC-only), up to `DEFAULT_ORPHAN_CAP` (30) per tick.

The one-tick gate dates from Telegram, where closing a topic posted a service message that marked it unread. Slack has no such mark (a close archives the channel), so the gate is kept as a harmless daily batch rather than redesigned.

**It must be one tick, not a window (`pigeon-ln8z`).** `pigeon-4890` shipped a 4-hour window (12–15 UTC) whose trailing hours were a "stateless catch-up" that would find zero orphans on an ordinary day. That premise was false: orphans appear continuously — sessions cross the 7-day TTL every hour, and the daemon's hourly reaper defers its unregisters to this closer — so every trailing tick closed a few more (observed 12/2/4/5 closes at 12/13/14/15 UTC), and the batch smeared across four hours. The accepted cost: a run cut short by a 429, or a backlog over the cap, waits for tomorrow's tick — and on busy days that is expected, since the loop is unpaced and can hit the provider's rate limit. Spill is still one batch per night; pacing the loop is the lever if the lag matters. To confirm when closes actually happened, group `topics.closed_at` by hour in D1 rather than trusting the sidebar. Changing the schedule means editing `TOPIC_CLOSE_WINDOW_START_HOUR_UTC` / `TOPIC_CLOSE_WINDOW_HOURS` in `packages/worker/src/topic-reaper.ts` and redeploying — it is a constant, not a `wrangler.toml` var, because a var change requires a deploy anyway.

The gate reads `ScheduledController.scheduledTime` (the tick's own timestamp), not `Date.now()`, so it cannot drift with however long the earlier cron jobs took.

**Gating only the cron was not enough (`pigeon-xehy`).** `POST /sessions/unregister` also closed a topic, immediately and ungated, and *three* non-interactive callers reach it: the daemon's hourly session reaper (`session-reaper.ts`), dead-session cleanup (`command-ingest.ts`), and the outbox's compensating unregister (`outbox-sender.ts`). Because the reaper fires every hour on a 7-day TTL, topics kept closing around the clock long after the window shipped — the window worked, it just never saw those topics. The symptom is indistinguishable from "the change didn't deploy", and it was diagnosed as such at first.

So the unregister route now **defers by default**: it deletes the session, leaves the topic `state='open'`, and lets the windowed orphan-closer collect it (that state — open topic, absent session — is exactly what `listOrphaned` selects). An interactive close opts in with `immediate: true`, sent only from the daemon's explicit-delete teardown: `DELETE /sessions/:id`, an opencode `/kill` (which deletes the daemon's row itself once opencode's delete succeeds) and a goose `/kill` (`pigeon-4ogz.20`), and a session deleted in the opencode TUI (`pigeon-4ogz.21`). Both `/kill` paths send their reply first, because closing a Slack session channel archives it. For a TUI delete the plugin's `session.deleted` handler reports the id to daemon `POST /session-deleted` (fire-and-forget, outside the breaker; a subagent is not reported), and `daemon/src/session-gone.ts` tears down only an opencode row that is not pinned to a named topic. The plugin cannot tell a TUI delete from an API one, and lgtm deletes sessions at every hour, so a session with a `session_origin` row (declared by automation) is unregistered without `immediate` and its topic waits for the close window. A `/kill` holds a per-session guard while it runs, because its own delete fires `session.deleted`: a report arriving then is deferred, and runs after the kill only if the kill left the row behind. The plugin keeps a tombstone of deleted ids (cap 1000), so a late event for one never re-registers it, and a queued stop that then meets a 404 is dropped instead of repaired. `poller.unregisterSession` is bounded at 15s (`UNREGISTER_TIMEOUT_MS`), so a hung worker cannot hold a `/kill`'s ack past its lease. Deploy skew is harmless: an old daemon answers the report 404, the old behaviour (the 7-day reaper). Known limits: a delete made on one serve while the session's turn runs on another serve is seen only by the deleting serve's plugin, so the other serve's next stop re-registers the session and reopens the topic (the 7-day reaper then collects it); a `/session-start` still in flight when the report lands can recreate the row (the reaper again); and a stop still in the outbox when the teardown wins is dropped, since the worker no longer knows the session.

Two things about that shape are deliberate:

- **The gate lives at the worker choke point, not in each daemon caller.** Per-caller opt-out would mean three call sites, and missing one keeps half the symptom (the `pigeon-twdw` lesson). It also matters for deployment: the worker deploys centrally while daemons are per-machine, so a choke-point default fixes every machine on one deploy instead of waiting for the slowest daemon.
- **Default-defer, not default-close.** Both version skews degrade harmlessly — an old daemon that never sends the flag just gets its `/kill` closes batched into the window (cosmetic, self-healing), and a new daemon against an old worker has the field ignored.

The immediate path is additionally guarded on `topic.state === 'open'`, because `markClosed` is unconditional: re-closing an already-closed topic rewrote `closed_at` and restarted the reaper's 30-day delete clock, so a double unregister could keep a dead topic alive indefinitely.

### Session Reaper

A background hourly timer in the daemon cleans up stale Pigeon routing state. Sessions whose `last_seen` is older than `SESSION_TTL_MS` (1 week) are removed from local storage and unregistered from the worker, but their opencode transcripts are preserved. A goose-acp session bound to a named topic is exempt, and the reaper re-registers it with the worker each cycle instead (see "Binding a named topic to a goose-acp session"). `opencode-serve` is restarted separately for process hygiene.

### Dead Session Cleanup

When command delivery fails with a connection error (ECONNREFUSED, timeout, etc.), the daemon automatically removes the session from local storage. This prevents repeated delivery attempts to a dead plugin process.

Health check URLs are listed in the Quickstart section above.

## Skills TOC

### Worker

- [worker-architecture](.agents/skills/worker-architecture/SKILL.md)
  - Use when you need endpoint, table, and flow-level system understanding.
- [worker-deployment](.agents/skills/worker-deployment/SKILL.md)
  - Use when deploying to Cloudflare and validating production health/auth.
- [slack-workspace-setup](docs/runbooks/slack-workspace-setup.md)
  - Runbook for creating a machine's Slack workspace and app from `packages/worker/slack/manifest.template.json` and staging its credentials (chat-transport phase 2, `pigeon-4ogz`).
- [worker-operations](.agents/skills/worker-operations/SKILL.md)
  - Use for incident triage, log tailing, quick diagnostics, and rollback steps.
- [worker-troubleshooting](.agents/skills/worker-troubleshooting/SKILL.md)
  - Use when notifications, webhook auth, or command routing are failing.
- [worker-parity-checks](.agents/skills/worker-parity-checks/SKILL.md)
  - Use for authenticated parity verification, including notification+reply flow.

### Daemon

- [daemon-architecture](.agents/skills/daemon-architecture/SKILL.md)
  - Use for daemon module boundaries, storage model, and worker integration flow.
- [daemon-development](.agents/skills/daemon-development/SKILL.md)
  - Use when implementing or testing daemon routes/services/adapters.
- [daemon-operations](.agents/skills/daemon-operations/SKILL.md)
  - Use for daemon service health checks, restarts, logs, and burn-in checks.
- [daemon-troubleshooting](.agents/skills/daemon-troubleshooting/SKILL.md)
  - Use when daemon notifications, command ingest, or injections fail.
- [daemon-cutover-burnin](.agents/skills/daemon-cutover-burnin/SKILL.md)
  - Use for systemd cutover/revert steps and production stabilization checks.

### Swarm IPC

- [swarm-architecture](.agents/skills/swarm-architecture/SKILL.md)
  - Use for swarm tables, routes, the per-target arbiter, and the wire envelope.
- [swarm-development](.agents/skills/swarm-development/SKILL.md)
  - Use when adding swarm features (kinds, channels, schema changes) with TDD.
- [swarm-operations](.agents/skills/swarm-operations/SKILL.md)
  - Use for swarm health checks, inspecting messages, debugging stuck deliveries, and reading the arbiter log.

### Cross-Cutting

- [secrets-and-auth](.agents/skills/secrets-and-auth/SKILL.md)
  - Use for sops secret flow, token sources, and auth boundaries.
- [machine-setup-devbox](.agents/skills/machine-setup-devbox/SKILL.md)
  - Use when onboarding or repairing devbox/macOS machine configuration.
- [cross-device-deployment](.agents/skills/cross-device-deployment/SKILL.md)
  - Use when deploying pigeon code changes across all machines after merging to main.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:970c3bf2 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/SYNC_CONCEPTS.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   bd dolt push
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->

<!-- Kept outside the bd-managed block below on purpose, so `bd setup codex` cannot overwrite it. -->
**No project-level beads skill.** This repo deliberately has no `.agents/skills/beads/`. Do not run project-level `bd setup codex`, or `bd init` without `--skip-agents` (including when `bd doctor` suggests `bd setup claude && bd setup codex`): it reinstalls an 80-line stub `.agents/skills/beads/SKILL.md` whose skill name `beads` collides with the global `~/.agents/skills/beads`, and opencode then loads whichever copy it parses last. If the stub reappears, delete it.

<!-- BEGIN BEADS CODEX SETUP: generated by bd setup codex -->
## Beads Issue Tracker

Use Beads (`bd`) for durable task tracking in repositories that include it. Use the global `beads` skill at `~/.agents/skills/beads/SKILL.md` for Beads workflow guidance, then use the `bd` CLI for issue operations.

### Quick Reference

```bash
bd ready                # Find available work
bd show <id>            # View issue details
bd update <id> --claim  # Claim work
bd close <id>           # Complete work
bd prime                # Refresh Beads context
```

### Rules

- Use `bd` for all task tracking; do not create markdown TODO lists.
- Run `bd prime` when Beads context is missing or stale. Codex 0.129.0+ can load Beads context automatically through native hooks; use `/hooks` to inspect or toggle them.
- Keep persistent project memory in Beads via `bd remember`; do not create ad hoc memory files.

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/SYNC_CONCEPTS.md for details and anti-patterns.
<!-- END BEADS CODEX SETUP -->
