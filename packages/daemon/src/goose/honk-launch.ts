import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Invoking `honk launch` to start a headless Goose session on this machine
 * (workstation-i0hi.9).
 *
 * `honk launch` owns the Goose worker launch contract:
 *  - runs `~/.config/honk/default-model-cmd` (model-switch `follow` on cloudbox/Mac)
 *  - opens the session through honkd with swarm tools enabled (`--swarm-default`)
 *  - sets `--effort medium` via `session/set_config_option`
 *  - tags the session in `session-tags` as `goose:<native id>` (or `--tag auto`)
 *  - registers the session with this pigeon daemon (`POST /goose/sessions` -> `gse_…`)
 *  - sends the initial prompt and exits while the turn runs
 *
 * Pigeon shells out to `honk launch` rather than reimplementing those steps over
 * ACP so there is one launch path (and pigeon's ACP client does not need to widen
 * `ALLOWED_ACP_METHODS`).
 */

export const DEFAULT_HONK_LAUNCH_TIMEOUT_MS = 45_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const GSE_ID_RE = /^gse_[A-Za-z0-9_-]{8,128}$/;

export interface ResolveHonkBinOptions {
  /** PIGEON_HONK_BIN, if explicitly configured. */
  configured?: string;
  env?: Record<string, string | undefined>;
  isExecutable?: (p: string) => boolean;
}

function defaultIsExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves the `honk` binary, or returns null if absent.
 *
 * The daemon runs under systemd with a minimal PATH that omits ~/.nix-profile/bin,
 * so well-known profile directories are probed after PATH (same pattern as oc-tags.ts).
 */
export function resolveHonkBin(opts: ResolveHonkBinOptions = {}): string | null {
  const env = opts.env ?? process.env;
  const isExecutable = opts.isExecutable ?? defaultIsExecutable;

  const configured = opts.configured?.trim();
  if (configured) {
    return isExecutable(configured) ? configured : null;
  }

  const home = env.HOME?.trim();
  const dirs = [
    ...(env.PATH ?? "").split(path.delimiter).filter((d) => d !== ""),
    ...(home ? [path.join(home, ".nix-profile/bin")] : []),
    "/run/current-system/sw/bin",
    "/usr/local/bin",
  ];

  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, "honk");
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export interface ParsedHonkLaunchLine {
  nativeId: string | null;
  gseId: string | null;
  tag: string | null;
  prompt: "ok" | "no" | "unknown" | null;
}

/**
 * Parses `honk launch`'s documented stdout summary line:
 *   native=<goose id> gse=<pigeon id or -> tag=<tag or -> prompt=<ok|no|unknown>
 */
export function parseHonkLaunchStdout(stdout: string): ParsedHonkLaunchLine | null {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes("native=") || !line.includes("gse=")) continue;
    const fields = new Map<string, string>();
    for (const token of line.split(/\s+/)) {
      const eq = token.indexOf("=");
      if (eq <= 0) continue;
      fields.set(token.slice(0, eq), token.slice(eq + 1));
    }
    const rawNative = fields.get("native");
    const rawGse = fields.get("gse");
    if (rawNative === undefined || rawGse === undefined) continue;
    const rawTag = fields.get("tag");
    const rawPrompt = fields.get("prompt");

    const nativeId = rawNative && rawNative !== "-" ? rawNative : null;
    const gseId = rawGse && rawGse !== "-" && GSE_ID_RE.test(rawGse) ? rawGse : null;
    const tag = rawTag && rawTag !== "-" ? rawTag : null;
    const prompt =
      rawPrompt === "ok" || rawPrompt === "no" || rawPrompt === "unknown"
        ? rawPrompt
        : null;

    return { nativeId, gseId, tag, prompt };
  }
  return null;
}

export interface HonkExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

export type HonkExecFn = (
  bin: string,
  args: readonly string[],
  stdin: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
) => Promise<HonkExecResult>;

function defaultExecHonk(
  bin: string,
  args: readonly string[],
  stdin: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<HonkExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(bin, args as string[], {
      stdio: ["pipe", "pipe", "pipe"],
      env: env as NodeJS.ProcessEnv,
    });

    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ code, signal, timedOut, stdout, stderr });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch { /* already dead */ }
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already dead */ }
      }, 2_000);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stdout.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stderr.length);
      }
    });

    child.on("error", (err) => {
      stderr += (stderr ? "\n" : "") + err.message;
      finish(1, null);
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });

    child.stdin?.on("error", () => { /* EPIPE if child exits early */ });
    child.stdin?.end(stdin);
  });
}

/**
 * Augments PATH for `honk launch` with profile directories so its subprocesses
 * (`session-tags`, `default-model-cmd`) resolve under systemd's minimal PATH.
 */
export function buildHonkLaunchEnv(
  baseEnv: Record<string, string | undefined>,
  honkdSecret?: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv };
  // Never leak a parent session id into `honk launch`: tag is always passed
  // explicitly (`--tag <tag>` or `--tag auto`).
  delete env.OPENCODE_SESSION_ID;
  delete env.AGENT_SESSION_ID;

  if (honkdSecret) {
    env.HONK_SECRET = honkdSecret;
  }

  const home = env.HOME?.trim();
  const extraDirs = [
    ...(home ? [path.join(home, ".nix-profile/bin")] : []),
    "/run/current-system/sw/bin",
    "/usr/local/bin",
  ];
  const existingDirs = (env.PATH ?? "").split(path.delimiter).filter((d) => d !== "");
  const combined: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...extraDirs, ...existingDirs]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      combined.push(dir);
    }
  }
  env.PATH = combined.join(path.delimiter);
  return env;
}

export interface HonkLaunchInput {
  directory: string;
  prompt: string;
  tag: string | null;
  effort?: string;
  pigeonUrl: string;
  pigeonTokenFile?: string;
  honkdUrl: string;
  honkdSecret?: string;
  honkBin?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  resolveBin?: () => string | null;
  exec?: HonkExecFn;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

export type HonkLaunchOutcome =
  | { outcome: "launched"; sessionId: string; nativeId: string | null; tag: string | null }
  | { outcome: "refused"; reason: string }
  | { outcome: "unconfirmed"; sessionId: string | null; nativeId: string | null };

export async function launchGooseWithHonk(input: HonkLaunchInput): Promise<HonkLaunchOutcome> {
  const log = input.log ?? ((msg, fields) => console.log(`[honk-launch] ${msg}`, fields ?? ""));
  const bin = input.resolveBin
    ? input.resolveBin()
    : resolveHonkBin({ configured: input.honkBin, env: input.env });

  if (!bin) {
    log("honk binary not found; refusing remote launch");
    return { outcome: "refused", reason: "serve_unavailable" };
  }

  const args = [
    "launch",
    "--effort", input.effort ?? "medium",
    "--tag", input.tag ?? "auto",
    "--pigeon-url", input.pigeonUrl,
    "--url", input.honkdUrl,
    "--no-attach",
  ];
  if (input.pigeonTokenFile) {
    args.push("--pigeon-token-file", input.pigeonTokenFile);
  }
  args.push("--", input.directory, "-");

  const env = buildHonkLaunchEnv(input.env ?? process.env, input.honkdSecret);
  const timeoutMs = input.timeoutMs ?? DEFAULT_HONK_LAUNCH_TIMEOUT_MS;
  const execFn = input.exec ?? defaultExecHonk;

  const res = await execFn(bin, args, input.prompt, env, timeoutMs);
  const parsed = parseHonkLaunchStdout(res.stdout);

  if (res.timedOut || res.signal) {
    log("honk launch timed out or killed", {
      timedOut: res.timedOut,
      signal: res.signal,
      gseId: parsed?.gseId ?? null,
      nativeId: parsed?.nativeId ?? null,
    });
    return {
      outcome: "unconfirmed",
      sessionId: parsed?.gseId ?? null,
      nativeId: parsed?.nativeId ?? null,
    };
  }

  if (res.code === 0) {
    if (parsed?.gseId) {
      return {
        outcome: "launched",
        sessionId: parsed.gseId,
        nativeId: parsed.nativeId,
        tag: parsed.tag,
      };
    }
    log("honk launch exited 0 without valid gse_ id on stdout", {
      stdout: res.stdout.slice(0, 300),
    });
    return {
      outcome: "unconfirmed",
      sessionId: null,
      nativeId: parsed?.nativeId ?? null,
    };
  }

  if (res.code === 3) {
    // Exit 3: session exists, a step failed. If gse_ was registered and prompt
    // was accepted (e.g. only tagging failed), treat as launched.
    if (parsed?.gseId && parsed.prompt === "ok") {
      log("honk launch exited 3 with prompt=ok (non-fatal step failed)", {
        gseId: parsed.gseId,
        nativeId: parsed.nativeId,
        stderr: res.stderr.slice(0, 300),
      });
      return {
        outcome: "launched",
        sessionId: parsed.gseId,
        nativeId: parsed.nativeId,
        tag: parsed.tag,
      };
    }
    if (parsed?.gseId) {
      log("honk launch exited 3 after pigeon registration", {
        gseId: parsed.gseId,
        prompt: parsed.prompt,
        stderr: res.stderr.slice(0, 300),
      });
      return {
        outcome: "unconfirmed",
        sessionId: parsed.gseId,
        nativeId: parsed.nativeId,
      };
    }
    log("honk launch exited 3 before pigeon registration", {
      nativeId: parsed?.nativeId ?? null,
      stderr: res.stderr.slice(0, 300),
    });
    return { outcome: "refused", reason: "launch_failed" };
  }

  if (res.code === 4) {
    log("honk launch exited 4 (prompt unknown)", {
      gseId: parsed?.gseId ?? null,
      nativeId: parsed?.nativeId ?? null,
      stderr: res.stderr.slice(0, 300),
    });
    return {
      outcome: "unconfirmed",
      sessionId: parsed?.gseId ?? null,
      nativeId: parsed?.nativeId ?? null,
    };
  }

  const lower = res.stderr.toLowerCase();
  const reason =
    lower.includes("unreachable") ||
    lower.includes("connection refused") ||
    lower.includes("econnrefused")
      ? "serve_unavailable"
      : "launch_failed";
  log("honk launch refused", {
    code: res.code,
    reason,
    stderr: res.stderr.slice(0, 300),
  });
  return { outcome: "refused", reason };
}
