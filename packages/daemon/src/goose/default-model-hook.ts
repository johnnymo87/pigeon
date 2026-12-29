import { execFile as nodeExecFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { truncate } from "../worker/tag-ingest.js";

const execFileAsync = promisify(nodeExecFile);

/**
 * Bound on running the host's default-model hook (`model-switch target`).
 * Matches `honk launch`'s 3s bound: the poller dispatches serially, and the
 * hook normally finishes in <100ms, so a hung hook should not stall `/kill`
 * or `/interrupt` for 10s.
 */
export const DEFAULT_MODEL_HOOK_TIMEOUT_MS = 3_000;

export type ResolvedDefaultModelHook =
  | { kind: "absent" }
  | { kind: "path"; path: string; explicit: boolean };

export type DefaultModelHookOutcome =
  | { kind: "absent" }
  | { kind: "ok"; model: string; note?: string }
  | { kind: "failed"; reason: string };

export type DefaultModelHookExec = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Resolves the host's default-model hook using the same contract as
 * `honk launch`:
 *   1. `$HONK_DEFAULT_MODEL_CMD` (present and empty disables it)
 *   2. `$XDG_CONFIG_HOME/honk/default-model-cmd`, or
 *      `$HOME/.config/honk/default-model-cmd`
 *
 * Uses `lstatSync` for the default path so a broken symlink counts as present
 * and fails loudly at exec time rather than silently masquerading as missing.
 */
export function resolveDefaultModelHookPath(opts?: {
  env?: Record<string, string | undefined>;
}): ResolvedDefaultModelHook {
  const env = opts?.env ?? process.env;
  if (Object.prototype.hasOwnProperty.call(env, "HONK_DEFAULT_MODEL_CMD") && env.HONK_DEFAULT_MODEL_CMD !== undefined) {
    const raw = env.HONK_DEFAULT_MODEL_CMD.trim();
    if (raw === "") return { kind: "absent" };
    return { kind: "path", path: raw, explicit: true };
  }

  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  const home = env.HOME?.trim() || os.homedir();
  const configDir = xdgConfig || path.join(home, ".config");
  const candidate = path.join(configDir, "honk", "default-model-cmd");

  try {
    fs.lstatSync(candidate);
    return { kind: "path", path: candidate, explicit: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "absent" };
    }
    // Any other stat error (e.g. EACCES on parent dir) should surface loudly.
    return { kind: "path", path: candidate, explicit: false };
  }
}

async function defaultExec(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(file, [...args], {
    timeout: timeoutMs,
    encoding: "utf8",
  });
  return {
    stdout: typeof res.stdout === "string" ? res.stdout : String(res.stdout ?? ""),
    stderr: typeof res.stderr === "string" ? res.stderr : String(res.stderr ?? ""),
  };
}

function lastNonEmptyLine(...candidates: Array<unknown>): string {
  for (const candidate of candidates) {
    const text = typeof candidate === "string" ? candidate : "";
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length > 0) return truncate(lines[lines.length - 1]!, 300);
  }
  return "";
}

function describeHookError(err: unknown, hookPath: string, timeoutMs: number): string {
  const e = err as NodeJS.ErrnoException & {
    killed?: boolean;
    signal?: string | null;
    stdout?: unknown;
    stderr?: unknown;
  };
  if (e?.killed && e?.signal === "SIGTERM") {
    return `timed out after ${timeoutMs}ms`;
  }
  if (e?.code === "ENOENT") {
    return `hook not found (${hookPath})`;
  }
  if (e?.code === "EACCES") {
    return `hook is not executable (${hookPath})`;
  }
  const outputLine = lastNonEmptyLine(e?.stderr, e?.stdout);
  if (outputLine) return outputLine;
  if (typeof e?.code === "number") return `exited ${e.code}`;
  if (e?.signal) return `killed by ${e.signal}`;
  return truncate(err instanceof Error ? err.message : String(err), 300);
}

/**
 * Runs the host's default-model hook (if configured) and returns the first
 * stdout line as the model id. NEVER throws.
 */
export async function runDefaultModelHook(opts?: {
  tag?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  exec?: DefaultModelHookExec;
}): Promise<DefaultModelHookOutcome> {
  const resolved = resolveDefaultModelHookPath({ env: opts?.env });
  if (resolved.kind === "absent") return { kind: "absent" };

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_MODEL_HOOK_TIMEOUT_MS;
  const exec = opts?.exec ?? defaultExec;
  const normalizedTag = opts?.tag?.trim().toLowerCase();
  const args = normalizedTag ? ["--tag", normalizedTag] : [];

  try {
    const { stdout, stderr } = await exec(resolved.path, args, timeoutMs);
    const firstLine = stdout.split(/\r?\n/)[0]?.trim() ?? "";
    if (!firstLine) {
      return { kind: "failed", reason: "hook produced no model on stdout" };
    }
    if (firstLine.includes("/")) {
      return {
        kind: "failed",
        reason: `hook returned invalid goose model id ${truncate(firstLine, 80)} (contains "/")`,
      };
    }
    const note = lastNonEmptyLine(stderr);
    return note ? { kind: "ok", model: firstLine, note } : { kind: "ok", model: firstLine };
  } catch (err) {
    return { kind: "failed", reason: describeHookError(err, resolved.path, timeoutMs) };
  }
}

export interface DefaultModelResolver {
  /** Whether a hook is configured (false on devbox or when HONK_DEFAULT_MODEL_CMD=""). */
  hasHook(): boolean;
  /** Runs the hook with optional tag; never throws. */
  resolve(tag?: string): Promise<DefaultModelHookOutcome>;
}

/** Production resolver, re-checking the path per launch so changes need no restart. */
export function createDefaultModelResolver(opts?: {
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  exec?: DefaultModelHookExec;
}): DefaultModelResolver {
  return {
    hasHook: () => resolveDefaultModelHookPath({ env: opts?.env }).kind === "path",
    resolve: (tag?: string) =>
      runDefaultModelHook({
        ...(tag !== undefined ? { tag } : {}),
        ...(opts?.env !== undefined ? { env: opts.env } : {}),
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts?.exec !== undefined ? { exec: opts.exec } : {}),
      }),
  };
}
