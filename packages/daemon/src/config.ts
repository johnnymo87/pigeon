import {
  DEFAULT_WATCHDOG_INTERVAL_MS,
  DEFAULT_VERIFY_AFTER_MS,
  DEFAULT_STUCK_ALERT_MS,
  DEFAULT_STUCK_ABORT_SILENCE_MS,
  DEFAULT_MAX_REQUEUES,
} from "./swarm/delivery-watchdog";
import { parseSlackWebhookUrl } from "./direct-slack-alarm";

export interface DaemonConfig {
  port: number;
  dbPath: string;
  workerUrl?: string;
  workerApiKey?: string;
  machineId?: string;
  opencodeUrl?: string;
  serveEndpoints: string[];
  leaseTtlMs: number;
  staleServeMs: number;
  healthPollMs: number;
  activeTurnCap: number;
  idleMigrateMs: number;
  dormantTtlMs: number;
  bindHost: string;
  authToken?: string;
  serveLiveness: "self" | "http";
  allowedProviders?: string[];
  /**
   * Explicit path to the oc-tags binary. Optional: the daemon probes PATH and the
   * well-known profile locations, which matters because systemd hands it a
   * minimal PATH that contains none of them.
   */
  ocTagsBin?: string;
  /**
   * Explicit path to the honk binary (`PIGEON_HONK_BIN`) used by incoming
   * `swarm_launch` requests. Optional: probes PATH and well-known profile dirs.
   */
  honkBin?: string;
  /**
   * Explicit path to eng-agent-platform's `model-switch` CLI
   * (`PIGEON_MODEL_SWITCH_BIN`), used to pin a `/launch --model` goose session
   * to its model. Optional and probed like ocTagsBin; absent everywhere means
   * no pin, which is right on a machine with no fleet model switch.
   */
  modelSwitchBin?: string;
  watchdogIntervalMs: number;
  verifyAfterMs: number;
  stuckAlertMs: number;
  stuckAbortSilenceMs: number;
  maxRequeues: number;
  /**
   * Machines whose relayed swarm messages this daemon accepts (pigeon-k0qn.6,
   * `PIGEON_SWARM_RELAY_ACCEPT_FROM`, comma separated). Empty, the default: receive nothing.
   */
  swarmRelayAcceptFrom: string[];
  /** Relay swarm messages for sessions on other machines (pigeon-k0qn.7, `PIGEON_SWARM_RELAY_SEND=1`). */
  swarmRelaySend: boolean;
  /**
   * Machines whose remote launch requests this daemon accepts (pigeon-k0qn.17,
   * `PIGEON_REMOTE_LAUNCH_FROM`, comma separated). Empty, the default: accept none.
   */
  remoteLaunchFrom: string[];
  /** Relay remote launch requests to other machines (pigeon-k0qn.17, `PIGEON_REMOTE_LAUNCH_SEND=1`). */
  remoteLaunchSend: boolean;
  /**
   * The goose `serve` ACP endpoint, e.g. `ws://127.0.0.1:3400/acp`. Absent means
   * goose is not configured on this machine, which makes goose sessions
   * correctly unroutable rather than half-routable.
   */
  gooseAcpUrl?: string;
  /** Matches the serve's `GOOSE_SERVER__SECRET_KEY`. Absent is valid only for a serve run unauthenticated. */
  gooseAcpToken?: string;
  /**
   * The backend a human `/launch` without `--backend` starts on this machine
   * (`PIGEON_LAUNCH_DEFAULT_BACKEND`: opencode | goose; unset or empty means
   * opencode). Daemon-side on purpose (workstation-6w7i.11): the worker gates an
   * unnamed launch on opencode, which every daemon serves, and this daemon then
   * refuses in chat if it cannot serve its own default; it never falls back to
   * the other backend. An explicit `--backend` always wins, so `--backend
   * opencode` is the per-launch rollback. Any other value throws at startup.
   * Human `/launch` only: `swarm_launch` (remote launch) launches Goose sessions via
   * `honk launch` and does not read this (workstation-i0hi.9).
   */
  launchDefaultBackend: "opencode" | "goose";
  /**
   * Chat user id allowed to bank a message for a pull-mode session
   * (`PIGEON_PULL_ALLOWED_USER_IDS`, comma separated). EMPTY MEANS NOBODY: a pull
   * session's banked text is input to a client that is not watched while it
   * runs, so the default is closed. The worker's own chat allowlist admits every
   * member of an allowed group chat, which is not the same thing as "the owner".
   */
  pullAllowedUserIds: string[];
  /**
   * The incoming-webhook URL of this machine's Slack `#alerts` (`PIGEON_SLACK_ALARM_WEBHOOK_URL`,
   * pigeon-4ogz.5): the direct alarm path once the machine is on Slack. Empty counts as unset (the
   * start script exports "" when the secret file is unreadable), and so does anything that is
   * not a Slack incoming-webhook URL.
   */
  slackAlarmWebhookUrl?: string;
  /** The owner's Slack user id (`PIGEON_SLACK_OWNER_USER_ID`), for the direct alarm's mention. */
  slackOwnerUserId?: string;
  /**
   * `PIGEON_SLACK_NOTIFY_OWNER=1`: the direct Slack alarm mentions the owner (D7: off by default,
   * so nothing pushes).
   */
  slackNotifyOwner?: boolean;
}

/** A Slack user id (`U…`/`W…`), or undefined. */
export function parseSlackUserId(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v && /^[UW][A-Z0-9]{2,}$/.test(v) ? v : undefined;
}

const DEFAULT_PORT = 4731;

export function parsePort(value: string | undefined): number {
  if (!value || value.trim() === "") {
    return DEFAULT_PORT;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid PIGEON_DAEMON_PORT: ${value}`);
  }

  return parsed;
}

function parseList(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function numOr(value: string | undefined, defaultValue: number): number {
  if (!value || value.trim() === "") {
    return defaultValue;
  }
  const parsed = Number(value);
  if (Number.isNaN(parsed)) {
    return defaultValue;
  }
  return parsed;
}

/** Comma-separated ids; blanks and whitespace dropped. Exported for tests. */
export function parseIdList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

/** Comma-separated machine ids, deduped and sorted, `self` dropped. */
export function parseMachineList(value: string | undefined, self: string | undefined): string[] {
  if (!value) return [];
  const ids = value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9_-]{1,64}$/.test(s) && s !== self);
  return [...new Set(ids)].sort();
}

export function parseLaunchDefaultBackend(raw: string | undefined): "opencode" | "goose" {
  const v = raw?.trim() ?? "";
  if (v === "") return "opencode";
  if (v === "opencode" || v === "goose") return v;
  throw new Error(`Invalid PIGEON_LAUNCH_DEFAULT_BACKEND: ${JSON.stringify(raw)} (expected opencode or goose)`);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): DaemonConfig {
  const defaultDbPath = `${process.cwd()}/data/pigeon-daemon.db`;
  const opencodeUrl = env.OPENCODE_URL?.trim() || undefined;
  const serveEndpoints = parseList(env.PIGEON_SERVE_ENDPOINTS);
  const allowedProviders = parseList(env.PIGEON_ALLOWED_PROVIDERS);

  return {
    port: parsePort(env.PIGEON_DAEMON_PORT),
    dbPath: env.PIGEON_DAEMON_DB_PATH?.trim() || defaultDbPath,
    workerUrl: env.CCR_WORKER_URL?.trim() || undefined,
    workerApiKey: env.CCR_API_KEY?.trim() || undefined,
    machineId: env.CCR_MACHINE_ID?.trim() || undefined,
    opencodeUrl,
    serveEndpoints: serveEndpoints.length > 0 ? serveEndpoints : (opencodeUrl ? [opencodeUrl] : []),
    leaseTtlMs:   numOr(env.PIGEON_LEASE_TTL_MS, 30_000),
    staleServeMs: numOr(env.PIGEON_SERVE_STALE_MS, 15_000),
    healthPollMs: numOr(env.PIGEON_HEALTH_POLL_MS, 5_000),
    activeTurnCap: numOr(env.PIGEON_ACTIVE_TURN_CAP, 25),
    idleMigrateMs: numOr(env.PIGEON_IDLE_MIGRATE_MS, 60_000),
    dormantTtlMs:  numOr(env.PIGEON_DORMANT_TTL_MS, 300_000),
    bindHost: env.PIGEON_BIND_HOST?.trim() || "127.0.0.1",
    authToken: env.PIGEON_DAEMON_AUTH_TOKEN?.trim() || undefined,
    serveLiveness: env.PIGEON_SERVE_LIVENESS === "self" ? "self" : "http",
    allowedProviders: allowedProviders.length > 0 ? allowedProviders : undefined,
    ocTagsBin: env.PIGEON_OC_TAGS_BIN?.trim() || undefined,
    honkBin: env.PIGEON_HONK_BIN?.trim() || undefined,
    modelSwitchBin: env.PIGEON_MODEL_SWITCH_BIN?.trim() || undefined,
    watchdogIntervalMs: numOr(env.WATCHDOG_INTERVAL_MS, DEFAULT_WATCHDOG_INTERVAL_MS),
    verifyAfterMs: numOr(env.VERIFY_AFTER_MS, DEFAULT_VERIFY_AFTER_MS),
    stuckAlertMs: numOr(env.STUCK_ALERT_MS, DEFAULT_STUCK_ALERT_MS),
    stuckAbortSilenceMs: numOr(env.STUCK_ABORT_SILENCE_MS, DEFAULT_STUCK_ABORT_SILENCE_MS),
    gooseAcpUrl: env.PIGEON_GOOSE_ACP_URL?.trim() || undefined,
    gooseAcpToken: env.PIGEON_GOOSE_ACP_TOKEN?.trim() || undefined,
    launchDefaultBackend: parseLaunchDefaultBackend(env.PIGEON_LAUNCH_DEFAULT_BACKEND),
    pullAllowedUserIds: parseIdList(env.PIGEON_PULL_ALLOWED_USER_IDS),
    maxRequeues: numOr(env.MAX_REQUEUES, DEFAULT_MAX_REQUEUES),
    swarmRelayAcceptFrom: parseMachineList(env.PIGEON_SWARM_RELAY_ACCEPT_FROM, env.CCR_MACHINE_ID?.trim()),
    swarmRelaySend: env.PIGEON_SWARM_RELAY_SEND?.trim() === "1",
    remoteLaunchFrom: parseMachineList(env.PIGEON_REMOTE_LAUNCH_FROM, env.CCR_MACHINE_ID?.trim()),
    remoteLaunchSend: env.PIGEON_REMOTE_LAUNCH_SEND?.trim() === "1",
    slackAlarmWebhookUrl: parseSlackWebhookUrl(env.PIGEON_SLACK_ALARM_WEBHOOK_URL),
    slackOwnerUserId: parseSlackUserId(env.PIGEON_SLACK_OWNER_USER_ID),
    slackNotifyOwner: env.PIGEON_SLACK_NOTIFY_OWNER?.trim() === "1" ? true : undefined,
  };
}
