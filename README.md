# pigeon

Pigeon routes notifications, replies, media, and slash commands between AI coding sessions (Goose over ACP / honkd) and Slack, using one Slack workspace per machine and one channel per session.

## Packages

- `@pigeon/worker` (`packages/worker`): Cloudflare Worker backed by D1 (command/topic/relay state) and R2 (temporary media relay). Handles Slack webhooks and delivers outbound messages through the Slack API.
- `@pigeon/daemon` (`packages/daemon`): Per-machine Node/TypeScript daemon backed by SQLite (including a durable notification outbox). Polls the worker for inbound commands, drives local Goose sessions, and sends outbound notifications.

## Features

- **Interactive session controls from Slack:** `/launch`, `/kill`, `/model`, `/tag`, `/retitle`, and `/quote` (plain messages in a session channel prompt or steer the session).
- **Media relay:** Transfers file attachments between Slack channels and coding sessions via R2.
- **Swarm messaging and remote launch:** Supports cross-session messaging, cross-machine relay through the worker, and remote session launch across enrolled machines.

## Development

```sh
npm install
npm run test
npm run typecheck
```

For agent-facing project docs, architecture details, and runbooks, start at [AGENTS.md](AGENTS.md).

## License

MIT — see [LICENSE](LICENSE).
