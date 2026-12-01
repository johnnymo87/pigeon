/**
 * Receiving side of remote launches (pigeon-k0qn.17, ported to Goose in workstation-i0hi.3).
 *
 * An agent on machine A asks the worker to start a fresh Goose session on machine B.
 * B's daemon gets `launch` items in its poll response and runs them through honkd/goose,
 * mirroring `honk launch` (model-switch default-model-cmd hook, thinking_effort=medium,
 * session-tags on `goose:<native>`, remote-reachable registration, and reporting back
 * pigeon's `gse_` id).
 *
 * Wire contract:
 * launch item: `{ item: "launch"; from_machine: string; launch_id: string; from: string; directory: string; prompt: string; tag: string | null; expires_at: number }`
 * Ack item: `{ kind: "launch"; from_machine: string; launch_id: string; outcome: "launched" | "refused" | "unconfirmed"; session_id?: string; reason?: string }`
 */

import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { StorageDb } from "../storage/database";
import type { SessionRecord } from "../storage/types";
import type { OcTagsRunner } from "../worker/oc-tags";
import {
  expandShorthand,
  resolveHome,
  autoAttach,
  applyTag,
} from "../worker/launch-ingest";
import { isValidTag, truncate } from "../worker/tag-ingest";
import { classifyReachability } from "../goose/preflight";
import { registerGooseSession } from "../goose/register-session";
import type { GooseLaunchRunner, GooseMintClient } from "../goose/launch-ingest";
import type { AllowedConfigOptionId } from "../goose/acp-client";
import {
  resolveDefaultModelCmdPath,
  runDefaultModelCmd,
  resolveModelTarget,
  type ModelListResult,
} from "../goose/default-model";

export const MACHINE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const LAUNCH_ID_RE = /^[^:\s]{1,128}$/;
export const SESSION_ID_RE = /^(ses|gse)_[A-Za-z0-9_-]{8,128}$/;
export const REQUESTER_ID = /^(ses|gse)_[A-Za-z0-9_-]{8,128}$/;
export const REASON_RE = /^[a-z0-9_]{1,64}$/;

const DEFAULT_EFFORT = "medium";
const DEFAULT_CONNECT_MS = 10_000;
const DEFAULT_CREATE_MS = 20_000;
const DEFAULT_CONFIG_MS = 5_000;
const DEFAULT_PROMPT_MS = 20_000;

export interface LaunchAckItem {
  kind: "launch";
  from_machine: string;
  launch_id: string;
  outcome: "launched" | "refused" | "unconfirmed";
  session_id?: string;
  reason?: string;
}

export interface GooseRemoteLaunchMintClient extends GooseMintClient {
  newSessionWithMeta?(cwd: string): Promise<{
    sessionId: string;
    swarmEnabled: boolean;
    swarmError?: string;
  }>;
  setConfigOption?(sessionId: string, configId: AllowedConfigOptionId, value: string): Promise<void>;
  listModels?(sessionId: string): Promise<ModelListResult | null>;
}

export interface GooseRemoteLaunchDeps {
  acpUrl: string;
  acpToken?: string;
  runnerFor: (session: SessionRecord) => GooseLaunchRunner;
  createMintClient: (url: string, token: string) => GooseRemoteLaunchMintClient;
  /** Marks the newly created gse_ session remote-reachable (pullSources + worker register). */
  markRemoteReachable?: (sessionId: string, options: { grant: boolean }) => Promise<unknown>;
  /** Preflight reachability probe; defaults to classifyReachability. */
  reachability?: typeof classifyReachability;
  /** Default-model hook resolver; defaults to $HONK_DEFAULT_MODEL_CMD / ~/.config/honk/default-model-cmd. */
  resolveDefaultModel?: (tag: string | null) => Promise<string | null>;
  /** Thinking effort to apply on new sessions (default "medium"). */
  effort?: string;
  /** Injected for tests to pin the minted gse_ id. */
  mintPigeonId?: () => string;
  /** Per-step timeouts (ms). */
  budgets?: {
    connectMs?: number;
    createMs?: number;
    configMs?: number;
    promptMs?: number;
  };
}

export interface LaunchReceiverDeps {
  storage: StorageDb;
  selfMachineId: string;
  launchFrom: readonly string[];          // config.remoteLaunchFrom
  relaySendEnabled: boolean;              // config.swarmRelaySend (design §9.3)
  gooseLaunch?: GooseRemoteLaunchDeps;
  ack: (items: LaunchAckItem[]) => Promise<boolean>;
  runOcTags?: () => OcTagsRunner | null;  // resolved per launch
  onTagged?: (sessionId: string) => void;
  spawn?: (
    cmd: string,
    args: ReadonlyArray<string>,
    opts?: {
      stdio?: "ignore" | "inherit" | "pipe" | Array<"ignore" | "inherit" | "pipe" | number>;
      detached?: boolean;
    },
  ) => ChildProcess;                      // for autoAttach, test seam
  statDirectory?: (path: string) => boolean;  // test seam; default fs.statSync(...).isDirectory()
  nowFn?: () => number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

class StepTimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`goose ${what} did not answer within ${ms}ms`);
    this.name = "StepTimeoutError";
  }
}

async function withStepDeadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StepTimeoutError(what, ms)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function defaultStatDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

async function defaultResolveModel(
  tag: string | null,
  log: (msg: string, fields?: Record<string, unknown>) => void,
): Promise<string | null> {
  const cmdPath = resolveDefaultModelCmdPath();
  if (!cmdPath) return null;
  return runDefaultModelCmd(cmdPath, tag, { log });
}

export function isValidLaunchAckItem(item: LaunchAckItem): boolean {
  if (item.kind !== "launch") return false;
  if (!MACHINE_ID_RE.test(item.from_machine)) return false;
  if (!LAUNCH_ID_RE.test(item.launch_id)) return false;
  if (item.outcome === "launched") {
    if (!item.session_id || !SESSION_ID_RE.test(item.session_id)) return false;
    if (item.reason !== undefined) return false;
    return true;
  }
  if (item.outcome === "refused") {
    if (!item.reason || !REASON_RE.test(item.reason)) return false;
    if (item.session_id !== undefined) return false;
    return true;
  }
  if (item.outcome === "unconfirmed") {
    if (item.session_id !== undefined && !SESSION_ID_RE.test(item.session_id)) return false;
    if (item.reason !== undefined) return false;
    return true;
  }
  return false;
}

async function sendAck(
  deps: LaunchReceiverDeps,
  item: LaunchAckItem,
  now: number,
): Promise<boolean> {
  const log = deps.log ?? ((msg, fields) => console.log(`[remote-launch] ${msg}`, fields ?? ""));
  if (!isValidLaunchAckItem(item)) {
    log("ack item failed wire validation, marking done", { item });
    deps.storage.remoteLaunch.inbound.markAckDone(item.from_machine, item.launch_id, now);
    return true;
  }

  let ok = false;
  try {
    ok = await deps.ack([item]);
  } catch (err) {
    log("ack call threw", { err: String(err) });
  }

  if (ok) {
    deps.storage.remoteLaunch.inbound.markAckDone(item.from_machine, item.launch_id, now);
    return true;
  } else {
    const row = deps.storage.remoteLaunch.inbound.get(item.from_machine, item.launch_id);
    const attempts = row?.ackAttempts ?? 0;
    const backoff = Math.min(300_000, 5_000 * Math.pow(2, attempts));
    deps.storage.remoteLaunch.inbound.markAckRetry(item.from_machine, item.launch_id, now + backoff, now);
    return false;
  }
}

async function recordRefusalAndAck(
  deps: LaunchReceiverDeps,
  fromMachine: string,
  launchId: string,
  fromSession: string,
  reason: string,
  now: number,
): Promise<void> {
  deps.storage.remoteLaunch.inbound.insertReceived({ fromMachine, launchId, fromSession }, now);
  deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "refused", null, reason, now);
  await sendAck(
    deps,
    {
      kind: "launch",
      from_machine: fromMachine,
      launch_id: launchId,
      outcome: "refused",
      reason,
    },
    now,
  );
}

function runStep10(
  deps: LaunchReceiverDeps,
  fromMachine: string,
  launchId: string,
  from: string,
  sid: string,
  backendSessionId: string,
  dir: string,
  prompt: string,
  tag: string | null | undefined,
  unconfirmed: boolean,
): void {
  const gooseKey = `goose:${backendSessionId}`;
  void (async () => {
    try {
      autoAttach(gooseKey, deps.spawn);
    } catch (err) {
      deps.log?.("autoAttach threw in background", { err: String(err) });
    }

    try {
      const suffix = unconfirmed ? " (prompt may not have arrived)" : "";
      const text = `🚀 Remote launch from ${fromMachine} (${from}): session ${sid} (${gooseKey}) in ${dir}${suffix}\n${truncate(prompt, 300)}`;
      deps.storage.alerts.enqueue({
        source: "remote-launch",
        refMsgId: `rl:${fromMachine}:${launchId}`,
        severity: "info",
        text,
        now: (deps.nowFn ?? Date.now)(),
      });
    } catch (err) {
      deps.log?.("alerts.enqueue threw in background", { err: String(err) });
    }

    if (tag) {
      try {
        const runner = deps.runOcTags ? deps.runOcTags() : null;
        // session-tags keys goose sessions by `goose:<native id>`; onTagged
        // refreshes pigeon's footer cache, which is keyed by pigeon's gse_ id.
        await applyTag(tag, gooseKey, runner, "", () => deps.onTagged?.(sid));
      } catch (err) {
        deps.log?.("applyTag threw in background", { err: String(err) });
      }
    }
  })().catch((err) => {
    deps.log?.("background launch side effects failed", { err: String(err) });
  });
}

async function applyHookModelAndEffort(
  client: GooseRemoteLaunchMintClient,
  backendSessionId: string,
  hookModel: string | null,
  effort: string,
  configMs: number,
  log: (msg: string, fields?: Record<string, unknown>) => void,
): Promise<void> {
  if (!client.setConfigOption) return;

  if (hookModel) {
    let modelList: ModelListResult | null = null;
    if (client.listModels) {
      try {
        modelList = await withStepDeadline(
          client.listModels(backendSessionId),
          configMs,
          "_honk/model/list",
        );
      } catch (err) {
        log("could not verify default-model-cmd model against honkd; continuing", {
          model: hookModel,
          err: String(err),
        });
      }
    }

    const target = resolveModelTarget(hookModel, modelList);
    if (!target.ok) {
      log("default-model-cmd model skipped; using server default", {
        model: hookModel,
        reason: target.reason,
      });
    } else {
      let providerOk = true;
      if (target.provider) {
        try {
          await withStepDeadline(
            client.setConfigOption(backendSessionId, "provider", target.provider),
            configMs,
            "set_config_option(provider)",
          );
        } catch (err) {
          log("switching provider for default-model-cmd failed; using server default", {
            provider: target.provider,
            model: hookModel,
            err: String(err),
          });
          providerOk = false;
        }
      }
      if (providerOk) {
        try {
          await withStepDeadline(
            client.setConfigOption(backendSessionId, "model", target.model),
            configMs,
            "set_config_option(model)",
          );
        } catch (err) {
          log("setting default-model-cmd model failed; using server default", {
            model: target.model,
            err: String(err),
          });
        }
      }
    }
  }

  if (effort) {
    try {
      await withStepDeadline(
        client.setConfigOption(backendSessionId, "thinking_effort", effort),
        configMs,
        "set_config_option(thinking_effort)",
      );
    } catch (err) {
      log("setting thinking_effort failed; continuing with serve default", {
        effort,
        err: String(err),
      });
    }
  }
}

async function processOneLaunchItem(deps: LaunchReceiverDeps, raw: unknown): Promise<void> {
  const log = deps.log ?? ((msg, fields) => console.log(`[remote-launch] ${msg}`, fields ?? ""));
  if (typeof raw !== "object" || raw === null) return;
  const it = raw as Record<string, unknown>;
  if (it.item !== "launch") return;

  const now = (deps.nowFn ?? Date.now)();

  // 1. Missing/invalid from_machine or launch_id -> log and skip (nothing to ack by).
  if (
    typeof it.from_machine !== "string" ||
    !MACHINE_ID_RE.test(it.from_machine) ||
    typeof it.launch_id !== "string" ||
    !LAUNCH_ID_RE.test(it.launch_id)
  ) {
    log("missing or invalid from_machine or launch_id, skipping", {
      from_machine: it.from_machine,
      launch_id: it.launch_id,
    });
    return;
  }

  const fromMachine = it.from_machine;
  const launchId = it.launch_id;
  const fromSession = typeof it.from === "string" ? it.from : "";

  // 2. Shape invalid (from not ses_ or gse_, directory/prompt not strings, tag invalid, expires_at not number) -> refused invalid.
  const isFromValid = typeof it.from === "string" && REQUESTER_ID.test(it.from);
  const isDirValid = typeof it.directory === "string";
  const isPromptValid = typeof it.prompt === "string";
  const isTagValid =
    it.tag === undefined ||
    it.tag === null ||
    (typeof it.tag === "string" && isValidTag(it.tag));
  const isExpiresAtValid = typeof it.expires_at === "number" && Number.isFinite(it.expires_at);

  if (!isFromValid || !isDirValid || !isPromptValid || !isTagValid || !isExpiresAtValid) {
    log("launch item shape invalid", { fromMachine, launchId });
    await recordRefusalAndAck(deps, fromMachine, launchId, fromSession, "invalid", now);
    return;
  }

  // 3. Existing inbound row -> no launch; ack per state: settled -> its outcome/session/reason;
  //    created -> unconfirmed + session id; received -> unconfirmed, no id.
  const existing = deps.storage.remoteLaunch.inbound.get(fromMachine, launchId);
  if (existing) {
    log("existing inbound row found, re-acking per state", {
      fromMachine,
      launchId,
      state: existing.state,
    });
    let ackItem: LaunchAckItem;
    if (existing.state === "settled") {
      ackItem = {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: existing.outcome!,
        ...(existing.sessionId ? { session_id: existing.sessionId } : {}),
        ...(existing.reason ? { reason: existing.reason } : {}),
      };
    } else if (existing.state === "created") {
      deps.storage.remoteLaunch.inbound.settle(
        fromMachine,
        launchId,
        "unconfirmed",
        existing.sessionId,
        null,
        now,
      );
      ackItem = {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "unconfirmed",
        session_id: existing.sessionId!,
      };
    } else {
      // state === "received"
      deps.storage.remoteLaunch.inbound.settle(
        fromMachine,
        launchId,
        "unconfirmed",
        null,
        null,
        now,
      );
      ackItem = {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "unconfirmed",
      };
    }
    await sendAck(deps, ackItem, now);
    return;
  }

  // 4. from_machine not in launchFrom or = self -> refused not_accepted.
  if (!deps.launchFrom.includes(fromMachine) || fromMachine === deps.selfMachineId) {
    log("from_machine not accepted", { fromMachine, self: deps.selfMachineId });
    await recordRefusalAndAck(deps, fromMachine, launchId, fromSession, "not_accepted", now);
    return;
  }

  // 5. !relaySendEnabled -> refused no_return_path.
  if (!deps.relaySendEnabled) {
    log("relaySendEnabled is false, refusing no_return_path", { fromMachine, launchId });
    await recordRefusalAndAck(deps, fromMachine, launchId, fromSession, "no_return_path", now);
    return;
  }

  // 6. no gooseLaunch -> refused serve_unavailable.
  if (!deps.gooseLaunch) {
    log("gooseLaunch not configured, refusing serve_unavailable", { fromMachine, launchId });
    await recordRefusalAndAck(deps, fromMachine, launchId, fromSession, "serve_unavailable", now);
    return;
  }

  // Order review fix: expires_at <= now checked AFTER step 6 so non-allowlisted machines get not_accepted
  if ((it.expires_at as number) <= now) {
    log("launch item already expired", { fromMachine, launchId, expires_at: it.expires_at, now });
    await recordRefusalAndAck(deps, fromMachine, launchId, fromSession, "expired", now);
    return;
  }

  // 7. insertReceived. Directory: resolveHome(expandShorthand(dir)); not absolute or not a directory ->
  //    settle refused no_such_directory; contains a character above U+00FF -> refused invalid_directory.
  deps.storage.remoteLaunch.inbound.insertReceived({ fromMachine, launchId, fromSession }, now);

  const rawDir = it.directory as string;
  const prompt = it.prompt as string;
  const from = it.from as string;
  const tag = (it.tag as string | null | undefined) ?? null;

  const resolvedDir = resolveHome(expandShorthand(rawDir));

  let hasHighChar = false;
  for (let i = 0; i < resolvedDir.length; i++) {
    if (resolvedDir.charCodeAt(i) > 0xff) {
      hasHighChar = true;
      break;
    }
  }
  if (hasHighChar) {
    log("resolved directory contains character above U+00FF", { resolvedDir });
    deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "refused", null, "invalid_directory", now);
    await sendAck(
      deps,
      {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "refused",
        reason: "invalid_directory",
      },
      now,
    );
    return;
  }

  const statFn = deps.statDirectory ?? defaultStatDirectory;
  if (!isAbsolute(resolvedDir) || !statFn(resolvedDir)) {
    log("directory is not absolute or not a directory", { resolvedDir });
    deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "refused", null, "no_such_directory", now);
    await sendAck(
      deps,
      {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "refused",
        reason: "no_such_directory",
      },
      now,
    );
    return;
  }

  // 8. Mint and start the Goose session.
  const goose = deps.gooseLaunch;
  const token = goose.acpToken ?? "";
  const connectMs = goose.budgets?.connectMs ?? DEFAULT_CONNECT_MS;
  const createMs = goose.budgets?.createMs ?? DEFAULT_CREATE_MS;
  const configMs = goose.budgets?.configMs ?? DEFAULT_CONFIG_MS;
  const promptMs = goose.budgets?.promptMs ?? DEFAULT_PROMPT_MS;
  const effort = goose.effort ?? DEFAULT_EFFORT;

  // 8a. Preflight reachability before creating anything.
  const probe = goose.reachability ?? classifyReachability;
  const reach = await probe(goose.acpUrl, token);
  if (reach.kind !== "ok") {
    const postProbeNow = (deps.nowFn ?? Date.now)();
    log("goose preflight failed, refusing serve_unavailable", {
      fromMachine,
      launchId,
      reachKind: reach.kind,
    });
    deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "refused", null, "serve_unavailable", postProbeNow);
    await sendAck(
      deps,
      {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "refused",
        reason: "serve_unavailable",
      },
      postProbeNow,
    );
    return;
  }

  // 8b. Resolve default model via model-switch hook (fail-open).
  const hookModel = await (goose.resolveDefaultModel
    ? goose.resolveDefaultModel(tag)
    : defaultResolveModel(tag, log)
  ).catch((err) => {
    log("resolveDefaultModel threw; using server default", { err: String(err) });
    return null;
  });

  // 8c. Connect + session/new + verify swarm tools + apply hook model & thinking_effort=medium.
  const client = goose.createMintClient(goose.acpUrl, token);
  let backendSessionId: string;
  let swarmEnabled = true;
  let swarmError: string | undefined;
  try {
    await withStepDeadline(client.connect(), connectMs, "connect");
  } catch (err) {
    try { client.close(); } catch { /* ignore */ }
    const postNow = (deps.nowFn ?? Date.now)();
    log("goose connect failed, refusing serve_unavailable", { fromMachine, launchId, err: String(err) });
    deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "refused", null, "serve_unavailable", postNow);
    await sendAck(
      deps,
      {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "refused",
        reason: "serve_unavailable",
      },
      postNow,
    );
    return;
  }

  try {
    if (client.newSessionWithMeta) {
      const created = await withStepDeadline(client.newSessionWithMeta(resolvedDir), createMs, "session/new");
      backendSessionId = created.sessionId;
      swarmEnabled = created.swarmEnabled;
      swarmError = created.swarmError;
    } else {
      backendSessionId = await withStepDeadline(client.newSession(resolvedDir), createMs, "session/new");
    }
  } catch (err) {
    try { client.close(); } catch { /* ignore */ }
    const postNow = (deps.nowFn ?? Date.now)();
    if (err instanceof StepTimeoutError) {
      // session/new timed out: goose may have committed a session, so report unconfirmed.
      log("goose session/new timed out, reporting unconfirmed", { fromMachine, launchId, err: String(err) });
      deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "unconfirmed", null, null, postNow);
      await sendAck(
        deps,
        {
          kind: "launch",
          from_machine: fromMachine,
          launch_id: launchId,
          outcome: "unconfirmed",
        },
        postNow,
      );
    } else {
      log("goose session/new failed, refusing serve_unavailable", { fromMachine, launchId, err: String(err) });
      deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "refused", null, "serve_unavailable", postNow);
      await sendAck(
        deps,
        {
          kind: "launch",
          from_machine: fromMachine,
          launch_id: launchId,
          outcome: "refused",
          reason: "serve_unavailable",
        },
        postNow,
      );
    }
    return;
  }

  if (!swarmEnabled) {
    try { client.close(); } catch { /* ignore */ }
    const postNow = (deps.nowFn ?? Date.now)();
    log("honkd did not enable swarm tools on new session; refusing swarm_unavailable", {
      fromMachine,
      launchId,
      backendSessionId,
      ...(swarmError ? { swarmError } : {}),
    });
    deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "refused", null, "swarm_unavailable", postNow);
    await sendAck(
      deps,
      {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "refused",
        reason: "swarm_unavailable",
      },
      postNow,
    );
    return;
  }

  try {
    await applyHookModelAndEffort(client, backendSessionId, hookModel, effort, configMs, log);
  } finally {
    try { client.close(); } catch { /* ignore */ }
  }

  // 8d. Register the Goose session in pigeon storage to mint its gse_ id.
  const regNow = (deps.nowFn ?? Date.now)();
  const registered = registerGooseSession(
    deps.storage.sessions,
    {
      machineId: deps.selfMachineId,
      backendSessionId,
      endpoint: goose.acpUrl,
      cwd: resolvedDir,
      authToken: goose.acpToken ?? null,
    },
    regNow,
    goose.mintPigeonId,
  );
  if (!registered.ok) {
    log("registerGooseSession conflict after mint", {
      fromMachine,
      launchId,
      backendSessionId,
      conflict: registered.conflict,
    });
    deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "unconfirmed", null, null, regNow);
    await sendAck(
      deps,
      {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "unconfirmed",
      },
      regNow,
    );
    return;
  }

  const sessionId = registered.sessionId;
  deps.storage.remoteLaunch.inbound.markCreated(fromMachine, launchId, sessionId, regNow);

  const session = deps.storage.sessions.get(sessionId);
  if (!session) {
    log("registered session vanished before prompt delivery", { fromMachine, launchId, sessionId });
    deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "unconfirmed", sessionId, null, regNow);
    await sendAck(
      deps,
      {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "unconfirmed",
        session_id: sessionId,
      },
      regNow,
    );
    return;
  }

  // 8e. Mark the launched session remote-reachable (grants swarm + swarm-remote
  // pullSources and registers with the worker so turn notifications and return
  // swarm_send messages route to it). Non-throwing.
  try {
    await goose.markRemoteReachable?.(sessionId, { grant: true });
  } catch (err) {
    log("markRemoteReachable threw for launched session; continuing", { sessionId, err: String(err) });
  }

  // 8f. Deliver the framed prompt through the session runner.
  const framedPrompt = `[Remote launch requested by ${from} on ${fromMachine}; report back with swarm_send to ${from}.]\n\n${prompt}`;
  const commandId = `rl:${fromMachine}:${launchId}`;

  let delivered = false;
  try {
    const res = await withStepDeadline(
      goose.runnerFor(session).deliver(commandId, framedPrompt),
      promptMs,
      "deliver",
    );
    if (res && typeof res === "object" && "ok" in res && (res as { ok?: unknown }).ok === false) {
      log("runner declined remote-launch prompt", {
        fromMachine,
        launchId,
        sessionId,
        error: (res as { error?: unknown }).error,
      });
    } else {
      delivered = true;
    }
  } catch (err) {
    log("runner.deliver failed for remote launch", {
      fromMachine,
      launchId,
      sessionId,
      err: String(err),
    });
  }

  const postStartNow = (deps.nowFn ?? Date.now)();

  // 9. Settle and ack.
  if (delivered) {
    deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "launched", sessionId, null, postStartNow);
    await sendAck(
      deps,
      {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "launched",
        session_id: sessionId,
      },
      postStartNow,
    );
    runStep10(deps, fromMachine, launchId, from, sessionId, backendSessionId, resolvedDir, prompt, tag, false);
  } else {
    deps.storage.remoteLaunch.inbound.settle(fromMachine, launchId, "unconfirmed", sessionId, null, postStartNow);
    await sendAck(
      deps,
      {
        kind: "launch",
        from_machine: fromMachine,
        launch_id: launchId,
        outcome: "unconfirmed",
        session_id: sessionId,
      },
      postStartNow,
    );
    runStep10(deps, fromMachine, launchId, from, sessionId, backendSessionId, resolvedDir, prompt, tag, true);
  }
}

export async function processLaunchItems(
  deps: LaunchReceiverDeps,
  items: unknown[],
): Promise<void> {
  if (!Array.isArray(items)) return;
  for (const raw of items) {
    try {
      await processOneLaunchItem(deps, raw);
    } catch (err) {
      deps.log?.("unexpected error processing launch item", { err: String(err) });
    }
  }
}

export async function retryLaunchAcks(deps: LaunchReceiverDeps): Promise<void> {
  try {
    const now = (deps.nowFn ?? Date.now)();
    const due = deps.storage.remoteLaunch.inbound.listAcksDue(now, 20);
    for (const row of due) {
      try {
        if (!row.outcome) {
          deps.storage.remoteLaunch.inbound.markAckDone(row.fromMachine, row.launchId, now);
          continue;
        }
        const ackItem: LaunchAckItem = {
          kind: "launch",
          from_machine: row.fromMachine,
          launch_id: row.launchId,
          outcome: row.outcome,
          ...(row.sessionId ? { session_id: row.sessionId } : {}),
          ...(row.reason ? { reason: row.reason } : {}),
        };
        const ok = await sendAck(deps, ackItem, now);
        if (!ok) {
          break;
        }
      } catch (err) {
        deps.log?.("retryLaunchAcks failed for row", { row, err: String(err) });
        break;
      }
    }
  } catch (err) {
    deps.log?.("retryLaunchAcks top-level error", { err: String(err) });
  }
}
