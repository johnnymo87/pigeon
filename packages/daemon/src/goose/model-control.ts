import { backendSessionIdOf, type SessionRecord } from "../storage/types.js";
import { GooseProtocolError, type GooseModelListResult } from "./acp-client.js";
import { withDeadline } from "./deadline.js";
import type { GooseModelHolder } from "./launch-ingest.js";

const DEFAULT_MODEL_CONTROL_TIMEOUT_MS = 20_000;

export interface GooseModelClient {
  readonly isHonk: boolean;
  connect(): Promise<void>;
  listModels(sessionId: string, opts?: { allProviders?: boolean }): Promise<GooseModelListResult>;
  setModel(sessionId: string, model: string): Promise<void>;
  setProvider(sessionId: string, provider: string): Promise<void>;
  close(): void;
}

export interface GooseModelControlDeps {
  storage: {
    sessions: {
      get(id: string): SessionRecord | null | undefined;
    };
  };
  createClient: (url: string, token?: string) => GooseModelClient;
  defaultAcpToken?: string | undefined;
  holdModel?: GooseModelHolder | null | undefined;
  lookupGooseModel?: ((backendSessionId: string) => string | undefined) | undefined;
  reply: (text: string) => Promise<unknown>;
  timeoutMs?: number | undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMethodNotFound(err: unknown): boolean {
  return err instanceof GooseProtocolError && err.code === -32601;
}

function isBusyError(err: unknown): err is GooseProtocolError {
  if (!(err instanceof GooseProtocolError) || err.code !== -32002) return false;
  if (err.data) {
    try {
      const parsed = JSON.parse(err.data) as unknown;
      if (parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).honk === "busy") {
        return true;
      }
    } catch {
      // non-JSON data: fall through to message check
    }
  }
  return /\bbusy\b/i.test(err.rpcMessage);
}

function isRpcRefusal(err: unknown): err is GooseProtocolError {
  return err instanceof GooseProtocolError && err.code !== -1;
}

function formatNonHonkListFallback(current: string | undefined): string {
  return (
    `Current model: \`${current ?? "unknown"}\`.\n`
    + "Listing available models requires honkd. Switch with `/model <id>`."
  );
}

function formatModelList(res: GooseModelListResult, fallbackCurrent: string | undefined): string {
  const current = res.current ?? fallbackCurrent ?? "unknown";
  const lines: string[] = [
    `Current model: \`${current}\`${res.provider ? ` (${res.provider})` : ""}`,
  ];

  if (res.models.length === 0) {
    lines.push("(No models returned by honkd.)");
  } else {
    const groups = new Map<string, Set<string>>();
    for (const entry of res.models) {
      const prov = entry.provider ?? "default";
      let ids = groups.get(prov);
      if (!ids) {
        ids = new Set<string>();
        groups.set(prov, ids);
      }
      ids.add(entry.id);
    }
    for (const [prov, ids] of groups) {
      lines.push(`${prov}: ${[...ids].map((id) => `\`${id}\``).join(", ")}`);
    }
  }

  if (res.warning) {
    lines.push(`⚠️ ${res.warning}`);
  }
  lines.push("Switch with `/model <id>` (takes effect on the next turn).");
  return lines.join("\n");
}

function formatBusyReply(model: string, err: GooseProtocolError, prevModel: string | undefined): string {
  return (
    `Could not switch model to \`${model}\`: a turn is currently running (${err.rpcMessage}).`
    + (prevModel ? ` Session stays on \`${prevModel}\`.` : "")
  );
}

export async function executeGooseModelList(
  sessionId: string,
  deps: GooseModelControlDeps,
): Promise<void> {
  let replyText: string;
  try {
    const session = deps.storage.sessions.get(sessionId);
    if (!session) {
      await deps.reply("Session not found.");
      return;
    }
    if (!session.backendEndpoint) {
      await deps.reply(`Session \`${sessionId}\` has no backendEndpoint.`);
      return;
    }

    const backendSessionId = backendSessionIdOf(session);
    const totalTimeoutMs = deps.timeoutMs ?? DEFAULT_MODEL_CONTROL_TIMEOUT_MS;
    const deadlineAt = Date.now() + totalTimeoutMs;
    const budgetMs = () => Math.max(1, deadlineAt - Date.now());
    const client = deps.createClient(
      session.backendEndpoint,
      session.backendAuthToken ?? deps.defaultAcpToken,
    );
    try {
      await withDeadline(client.connect(), budgetMs(), "connect");
      if (!client.isHonk) {
        replyText = formatNonHonkListFallback(deps.lookupGooseModel?.(backendSessionId));
      } else {
        let res: GooseModelListResult | undefined;
        try {
          res = await withDeadline(
            client.listModels(backendSessionId, { allProviders: true }),
            budgetMs(),
            "list models",
          );
        } catch (err) {
          if (isMethodNotFound(err)) {
            replyText = formatNonHonkListFallback(deps.lookupGooseModel?.(backendSessionId));
          } else {
            throw err;
          }
        }
        if (res) {
          replyText = formatModelList(res, deps.lookupGooseModel?.(backendSessionId));
        } else {
          replyText = formatNonHonkListFallback(deps.lookupGooseModel?.(backendSessionId));
        }
      }
    } finally {
      client.close();
    }
  } catch (err) {
    replyText = `Could not list models: ${errorMessage(err)}`;
  }

  await deps.reply(replyText);
}

export async function executeGooseModelSet(
  sessionId: string,
  rawModel: string,
  deps: GooseModelControlDeps,
): Promise<void> {
  const model = rawModel.trim();
  if (!model) {
    await deps.reply("Usage: /model [<session-id>] [<model-id>]");
    return;
  }
  if (model.includes("/")) {
    await deps.reply(
      `Could not switch model: \`${model}\` looks like a provider/model id. `
      + "Goose takes a bare model id such as `gemini-4-neon` or `claude-opus-5-6`. "
      + "Run `/model` to list available ids.",
    );
    return;
  }

  let replyText: string;
  try {
    const session = deps.storage.sessions.get(sessionId);
    if (!session) {
      await deps.reply("Session not found.");
      return;
    }
    if (!session.backendEndpoint) {
      await deps.reply(`Session \`${sessionId}\` has no backendEndpoint.`);
      return;
    }

    const backendSessionId = backendSessionIdOf(session);
    const totalTimeoutMs = deps.timeoutMs ?? DEFAULT_MODEL_CONTROL_TIMEOUT_MS;
    const deadlineAt = Date.now() + totalTimeoutMs;
    const budgetMs = () => Math.max(1, deadlineAt - Date.now());
    const client = deps.createClient(
      session.backendEndpoint,
      session.backendAuthToken ?? deps.defaultAcpToken,
    );
    try {
      replyText = await runModelSet(client, backendSessionId, model, budgetMs, deps);
    } finally {
      client.close();
    }
  } catch (err) {
    replyText = `Could not switch model to \`${model}\`: ${errorMessage(err)}`;
  }

  await deps.reply(replyText);
}

async function runModelSet(
  client: GooseModelClient,
  backendSessionId: string,
  model: string,
  budgetMs: () => number,
  deps: GooseModelControlDeps,
): Promise<string> {
  await withDeadline(client.connect(), budgetMs(), "connect");

  // Step 1: Resolve available models and previous model (if honkd supports it).
  let list: GooseModelListResult | undefined;
  let listModelsSupported = false;
  if (client.isHonk) {
    try {
      list = await withDeadline(
        client.listModels(backendSessionId, { allProviders: true }),
        budgetMs(),
        "list models",
      );
      listModelsSupported = true;
    } catch (err) {
      if (!isMethodNotFound(err)) throw err;
    }
  }

  const prevModel = list?.current ?? deps.lookupGooseModel?.(backendSessionId);
  let targetProvider: string | undefined;

  if (list && list.models.length > 0) {
    const entry =
      list.models.find((m) => m.id === model && m.provider === list.provider)
      ?? list.models.find((m) => m.id === model);
    if (!entry) {
      return (
        `Unknown model \`${model}\` (not in honkd's model list).`
        + (prevModel ? ` Session stays on \`${prevModel}\`.` : "")
        + " Run `/model` to list available ids."
      );
    }
    targetProvider =
      entry.provider && list.provider && entry.provider !== list.provider
        ? entry.provider
        : undefined;
  }

  // Step 2: Switch provider first when the model belongs to another configured provider.
  if (targetProvider) {
    try {
      await withDeadline(
        client.setProvider(backendSessionId, targetProvider),
        budgetMs(),
        "set provider",
      );
    } catch (err) {
      if (isBusyError(err)) {
        return formatBusyReply(model, err, prevModel);
      }
      if (isRpcRefusal(err)) {
        return (
          `Could not switch provider to \`${targetProvider}\` for \`${model}\`: ${errorMessage(err)}.`
          + (prevModel ? ` Session stays on \`${prevModel}\`.` : "")
        );
      }
      return (
        `Could not switch provider to \`${targetProvider}\` for \`${model}\`: ${errorMessage(err)}. `
        + "Could not confirm whether the provider changed; run `/model` to check."
      );
    }
  }

  // Step 3: Switch model (rolling back provider + model and verifying on cross-provider failure).
  try {
    await withDeadline(client.setModel(backendSessionId, model), budgetMs(), "set model");
  } catch (err) {
    if (targetProvider && list?.provider) {
      let rollbackErr: string | undefined;
      try {
        await withDeadline(
          client.setProvider(backendSessionId, list.provider),
          budgetMs(),
          "restore provider",
        );
        if (prevModel) {
          await withDeadline(
            client.setModel(backendSessionId, prevModel),
            budgetMs(),
            "restore model",
          );
        }
      } catch (rbErr) {
        rollbackErr = errorMessage(rbErr);
      }

      let actual: GooseModelListResult | undefined;
      try {
        actual = await withDeadline(
          client.listModels(backendSessionId, { allProviders: false }),
          budgetMs(),
          "verify rollback",
        );
      } catch (vErr) {
        rollbackErr = rollbackErr ?? errorMessage(vErr);
      }

      let rollbackNote: string;
      const providerMatches = !actual?.provider || actual.provider === list.provider;
      if (actual && prevModel && actual.current === prevModel && providerMatches) {
        rollbackNote = `Restored \`${prevModel}\`.`;
      } else if (actual && actual.current !== null) {
        const mismatchedProvider = Boolean(prevModel && actual.current === prevModel && !providerMatches);
        rollbackNote =
          `⚠️ Session is now on \`${actual.current}\`${actual.provider ? ` (${actual.provider})` : ""}`
          + (mismatchedProvider
            ? `, not provider \`${list.provider}\`.`
            : prevModel ? `, not \`${prevModel}\`.` : ".");
      } else {
        rollbackNote =
          `⚠️ Rollback could not be confirmed${rollbackErr ? ` (${rollbackErr})` : ""}; `
          + "run `/model` to check the session's current model.";
      }

      const reason = isBusyError(err)
        ? `a turn is currently running (${err.rpcMessage})`
        : errorMessage(err);
      return `Could not switch model to \`${model}\`: ${reason}. ${rollbackNote}`;
    }

    if (isBusyError(err)) {
      return formatBusyReply(model, err, prevModel);
    }
    if (isRpcRefusal(err)) {
      return (
        `Could not switch model to \`${model}\`: ${errorMessage(err)}.`
        + (prevModel ? ` Session stays on \`${prevModel}\`.` : "")
      );
    }
    return (
      `Could not switch model to \`${model}\`: ${errorMessage(err)}. `
      + "Could not confirm whether the model changed; run `/model` to check."
    );
  }

  // Step 4: Verify the switch took when honkd supports _honk/model/list.
  let verifyWarning: string | undefined;
  if (client.isHonk && listModelsSupported) {
    try {
      const verified = await withDeadline(
        client.listModels(backendSessionId, { allProviders: false }),
        budgetMs(),
        "verify model",
      );
      if (verified.current !== null && verified.current !== model) {
        return (
          `⚠️ Model switch to \`${model}\` did not take: `
          + `honkd still reports \`${verified.current}\`. Not pinned.`
        );
      }
    } catch (err) {
      verifyWarning = `⚠️ Could not re-verify model after setting: ${errorMessage(err)}`;
    }
  }

  // Step 5: Pin against the fleet model switch (best-effort, loud on failure).
  let holdLine: string | undefined;
  if (deps.holdModel) {
    try {
      const rawHold = await deps.holdModel(`goose:${backendSessionId}`, model);
      if (rawHold) {
        holdLine = rawHold.startsWith("pinned:")
          ? `Pinned against the fleet model switch (undo: \`model-switch unpin goose:${backendSessionId}\`).`
          : rawHold;
      }
    } catch (err) {
      holdLine = `⚠️ not pinned (model-switch pin: ${errorMessage(err)}); the fleet model switch may move it`;
    }
  }

  // Step 6: Build reply.
  const lines: string[] = [];
  if (prevModel && prevModel === model) {
    lines.push(`Model is already \`${model}\` (takes effect on the next turn).`);
  } else if (prevModel) {
    lines.push(`Switched model: \`${prevModel}\` → \`${model}\` (takes effect on the next turn).`);
  } else {
    lines.push(`Switched model to \`${model}\` (takes effect on the next turn).`);
  }
  if (verifyWarning) lines.push(verifyWarning);
  if (holdLine) lines.push(holdLine);
  return lines.join("\n");
}
