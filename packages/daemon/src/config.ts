import { parseSlackWebhookUrl } from "./direct-slack-alarm";

export interface DaemonConfig {
  port: number;
  dbPath: string;
  workerUrl?: string;
  workerApiKey?: string;
  machineId?: string;
  bindHost: string;
  authToken?: string;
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
   * (`PIGEON_LAUNCH_DEFAULT_BACKEND`: goose; unset or empty means goose;
   * opencode was retired in workstation-i0hi.11). Any other value throws at
   * startup.
   * Human `/launch` only: `swarm_launch` (remote launch) launches Goose sessions via
   * `honk launch` and does not read this (workstation-i0hi.9).
   */
  launchDefaultBackend: "goose";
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

export function parseLaunchDefaultBackend(raw: string | undefined): "goose" {
  const v = raw?.trim() ?? "";
  if (v === "" || v === "goose") return "goose";
  throw new Error(`Invalid PIGEON_LAUNCH_DEFAULT_BACKEND: ${JSON.stringify(raw)} (expected goose; opencode has been retired)`);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): DaemonConfig {
  const defaultDbPath = `${process.cwd()}/data/pigeon-daemon.db`;

  return {
    port: parsePort(env.PIGEON_DAEMON_PORT),
    dbPath: env.PIGEON_DAEMON_DB_PATH?.trim() || defaultDbPath,
    workerUrl: env.CCR_WORKER_URL?.trim() || undefined,
    workerApiKey: env.CCR_API_KEY?.trim() || undefined,
    machineId: env.CCR_MACHINE_ID?.trim() || undefined,
    bindHost: env.PIGEON_BIND_HOST?.trim() || "127.0.0.1",
    authToken: env.PIGEON_DAEMON_AUTH_TOKEN?.trim() || undefined,
    ocTagsBin: env.PIGEON_OC_TAGS_BIN?.trim() || undefined,
    honkBin: env.PIGEON_HONK_BIN?.trim() || undefined,
    modelSwitchBin: env.PIGEON_MODEL_SWITCH_BIN?.trim() || undefined,
    gooseAcpUrl: env.PIGEON_GOOSE_ACP_URL?.trim() || undefined,
    gooseAcpToken: env.PIGEON_GOOSE_ACP_TOKEN?.trim() || undefined,
    launchDefaultBackend: parseLaunchDefaultBackend(env.PIGEON_LAUNCH_DEFAULT_BACKEND),
    pullAllowedUserIds: parseIdList(env.PIGEON_PULL_ALLOWED_USER_IDS),
    swarmRelayAcceptFrom: parseMachineList(env.PIGEON_SWARM_RELAY_ACCEPT_FROM, env.CCR_MACHINE_ID?.trim()),
    swarmRelaySend: env.PIGEON_SWARM_RELAY_SEND?.trim() === "1",
    remoteLaunchFrom: parseMachineList(env.PIGEON_REMOTE_LAUNCH_FROM, env.CCR_MACHINE_ID?.trim()),
    remoteLaunchSend: env.PIGEON_REMOTE_LAUNCH_SEND?.trim() === "1",
    slackAlarmWebhookUrl: parseSlackWebhookUrl(env.PIGEON_SLACK_ALARM_WEBHOOK_URL),
    slackOwnerUserId: parseSlackUserId(env.PIGEON_SLACK_OWNER_USER_ID),
    slackNotifyOwner: env.PIGEON_SLACK_NOTIFY_OWNER?.trim() === "1" ? true : undefined,
  };
}
