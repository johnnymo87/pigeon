import fs from "node:fs";
import path from "node:path";
import { createOcTagsRunner, type OcTagsRunner } from "../worker/oc-tags";
import type { GooseModelHolder } from "./launch-ingest";

/**
 * Holding a `/launch --model` goose session on the model it was launched with.
 *
 * Where eng-agent-platform's fleet model switch runs (cloudbox as leader, the
 * Mac as follower), its controller moves idle goose WORKER sessions to the
 * fleet default (Opus <-> Neon) at a cold-cache boundary. A session launched
 * with an explicit `--model` would therefore drift back to the default within
 * minutes, and the flag would mean "for the first turn or two". A hold
 * (`model-switch pin <session>` with no model) tells the controller and the
 * on-load hook to leave the session alone -- for any model, not only the
 * Opus/Neon pair. It is the same pin stall-watch's coordinators apply after
 * `honk launch` (`model-switch pin-launch`).
 *
 * A machine without `model-switch` has no controller to hold against, so the
 * holder is simply absent there and the launch says nothing about it.
 */

const BIN_NAME = "model-switch";
/** `pin` writes one small JSON file under a lock; 10s is generous. */
const PIN_TIMEOUT_MS = 10_000;

function defaultIsExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export interface ResolveModelSwitchBinOptions {
  /** PIGEON_MODEL_SWITCH_BIN, if set. */
  configured?: string;
  env?: Record<string, string | undefined>;
  isExecutable?: (p: string) => boolean;
}

/**
 * The model-switch CLI, or null if this machine has none. Probes the same
 * profile directories as session-tags, because the daemon's service PATH is
 * minimal (launchd and systemd alike). A configured path is taken literally,
 * with no fallback: an operator who names a path meant that path.
 */
export function resolveModelSwitchBin(opts: ResolveModelSwitchBinOptions = {}): string | null {
  const env = opts.env ?? process.env;
  const isExecutable = opts.isExecutable ?? defaultIsExecutable;
  const configured = opts.configured?.trim();
  if (configured) return isExecutable(configured) ? configured : null;

  const home = env.HOME?.trim();
  const dirs = [
    ...(env.PATH ?? "").split(path.delimiter).filter((d) => d !== ""),
    ...(home ? [path.join(home, ".nix-profile/bin")] : []),
    "/run/current-system/sw/bin",
    "/usr/local/bin",
    "/opt/homebrew/bin",
  ];
  for (const dir of dirs) {
    const candidate = path.join(dir, BIN_NAME);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** Builds the holder from a runner; split out so tests need no binary. */
export function createModelHolder(run: OcTagsRunner): GooseModelHolder {
  return async (target, model) => {
    try {
      const res = await run(["pin", target, "--note", `pigeon /launch --model ${model}`, "--by", "pigeon"]);
      if (res.code === 0) return "held: the fleet model switch will not move it";
      const why = (res.stderr || res.stdout).trim().split("\n").pop() || `exit ${res.code}`;
      return `\u26A0\uFE0F not held (model-switch pin: ${why}); the fleet model switch may move it`;
    } catch (err) {
      return `\u26A0\uFE0F not held (model-switch pin: ${err instanceof Error ? err.message : String(err)}); the fleet model switch may move it`;
    }
  };
}

/** The production holder, resolved per launch; null where model-switch is absent. */
export function resolveModelHolder(configured?: string): GooseModelHolder | null {
  const bin = resolveModelSwitchBin({ ...(configured !== undefined ? { configured } : {}) });
  return bin ? createModelHolder(createOcTagsRunner(bin, PIN_TIMEOUT_MS)) : null;
}
