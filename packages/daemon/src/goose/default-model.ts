/**
 * Default model hook resolution for Goose launches (mirrors `honk launch`).
 *
 * When a host has `$HONK_DEFAULT_MODEL_CMD` (non-empty) or
 * `$XDG_CONFIG_HOME/honk/default-model-cmd` (`~/.config/honk/default-model-cmd`),
 * runs it with optional `--tag <lowercased-tag>` before/during session creation
 * and applies its first stdout line as the session's model.
 *
 * Every failure (missing binary, non-zero exit, timeout, control characters,
 * disallowed model) fails open to the server default and logs a warning.
 */

import { accessSync, constants } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_MODEL_CMD_TIMEOUT_MS = 3_000;
export const MAX_HOOK_OUTPUT_BYTES = 8 * 1024;

export interface ModelListResult {
  provider: string | null;
  models: Array<{ id: string; provider?: string }>;
}

export type ResolvedModelTarget =
  | { ok: true; provider: string | null; model: string }
  | { ok: false; reason: string };

/**
 * Resolves the default-model-cmd executable path, or `null` when disabled/absent.
 *
 * Precedence (matching `honk launch`):
 * 1. `HONK_DEFAULT_MODEL_CMD` env var: empty string disables; non-empty uses that path.
 * 2. `$XDG_CONFIG_HOME/honk/default-model-cmd` (default `~/.config/honk/default-model-cmd`),
 *    if present and executable.
 */
export function resolveDefaultModelCmdPath(
  env: NodeJS.ProcessEnv = process.env,
  isExecutable: (p: string) => boolean = defaultIsExecutable,
): string | null {
  if ("HONK_DEFAULT_MODEL_CMD" in env && env.HONK_DEFAULT_MODEL_CMD !== undefined) {
    const trimmed = env.HONK_DEFAULT_MODEL_CMD.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  const candidate = join(xdg, "honk", "default-model-cmd");
  return isExecutable(candidate) ? candidate : null;
}

function defaultIsExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Runs the default-model-cmd hook with a bounded timeout and output cap.
 * Never throws; returns `null` on any failure (fail-open).
 */
export async function runDefaultModelCmd(
  cmdPath: string,
  tag: string | null | undefined,
  opts?: {
    timeoutMs?: number;
    log?: (msg: string, fields?: Record<string, unknown>) => void;
  },
): Promise<string | null> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_MODEL_CMD_TIMEOUT_MS;
  const log = opts?.log ?? ((msg, fields) => console.warn(`[goose-default-model] ${msg}`, fields ?? ""));
  const args = tag ? ["--tag", tag.toLowerCase()] : [];

  return new Promise<string | null>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(val);
    };

    let child;
    try {
      child = spawn(cmdPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      log("default-model-cmd failed to spawn; using server default", {
        cmdPath,
        err: String(err),
      });
      finish(null);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes < MAX_HOOK_OUTPUT_BYTES) {
        const remaining = MAX_HOOK_OUTPUT_BYTES - stdoutBytes;
        stdoutChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes < MAX_HOOK_OUTPUT_BYTES) {
        const remaining = MAX_HOOK_OUTPUT_BYTES - stderrBytes;
        stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        stderrBytes += chunk.length;
      }
    });

    const killChild = () => {
      try {
        if (child.pid && process.platform !== "win32") {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // already exited
      }
    };

    timer = setTimeout(() => {
      killChild();
      log("default-model-cmd timed out; using server default", { cmdPath, timeoutMs });
      finish(null);
    }, timeoutMs);

    child.on("error", (err) => {
      log("default-model-cmd error; using server default", { cmdPath, err: String(err) });
      finish(null);
    });

    child.on("close", (code, signal) => {
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim().slice(0, 512);
      if (code !== 0) {
        log("default-model-cmd exited non-zero; using server default", {
          cmdPath,
          code,
          signal,
          ...(stderrText ? { stderr: stderrText } : {}),
        });
        finish(null);
        return;
      }
      if (stderrText) {
        log("default-model-cmd stderr", { cmdPath, stderr: stderrText });
      }
      const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
      const firstLine = (stdoutText.split(/\r?\n/, 1)[0] ?? "").trim();
      if (!firstLine) {
        finish(null);
        return;
      }
      if (hasControlChar(firstLine)) {
        log("default-model-cmd output contained control characters; using server default", { cmdPath });
        finish(null);
        return;
      }
      finish(firstLine);
    });
  });
}

/**
 * Matches a requested model name against honkd's `_honk/model/list` response,
 * returning the optional provider switch and canonical model id.
 * Mirrors `check_model_allowed` in `honk/crates/honk/src/launch.rs`.
 */
export function resolveModelTarget(
  requestedModel: string,
  modelList: ModelListResult | null,
): ResolvedModelTarget {
  if (!modelList || modelList.models.length === 0) {
    return { ok: true, provider: null, model: requestedModel };
  }

  const { provider: sessionProvider, models } = modelList;

  const exactMatch =
    models.find((m) => m.id === requestedModel && m.provider === sessionProvider) ??
    models.find((m) => m.id === requestedModel);

  if (exactMatch) {
    const targetProvider =
      sessionProvider !== null &&
      exactMatch.provider !== undefined &&
      exactMatch.provider !== sessionProvider
        ? exactMatch.provider
        : null;
    return { ok: true, provider: targetProvider, model: requestedModel };
  }

  const slashIdx = requestedModel.indexOf("/");
  if (slashIdx > 0) {
    const prov = requestedModel.slice(0, slashIdx);
    const modelId = requestedModel.slice(slashIdx + 1);
    const hasProvider = models.some((m) => m.provider === prov);
    if (hasProvider) {
      const found = models.some((m) => m.id === modelId && m.provider === prov);
      if (!found) {
        return {
          ok: false,
          reason: `${requestedModel} is not in honkd's model list`,
        };
      }
      const targetProvider =
        sessionProvider !== null && sessionProvider !== prov ? prov : null;
      return { ok: true, provider: targetProvider, model: modelId };
    }
  }

  return {
    ok: false,
    reason: `${requestedModel} is not in honkd's model list`,
  };
}
