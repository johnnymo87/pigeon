import fs from "node:fs";
import path from "node:path";
import { createOcTagsRunner, type OcTagsRunner } from "../worker/oc-tags";
import type { GooseModelHolder } from "./launch-ingest";

/**
 * Pinning a `/launch --model` goose session to the model it was launched with.
 *
 * Where eng-agent-platform's fleet model switch runs (cloudbox as leader, the
 * Mac as follower), its controller moves idle goose WORKER sessions between
 * its pair, Opus and Neon, toward the fleet default at a cold-cache boundary.
 * A session launched with `--model claude-opus-5-5` on a Neon-default host
 * would be moved within minutes, so the flag would mean "for the first turn".
 *
 * The pin names the model (`model-switch pin <session> opus|neon`), the same
 * pin stall-watch's coordinators apply after `honk launch`
 * (`model-switch pin-launch`). NOT a hold (`pin <session>` with no model): a
 * hold also takes the session out of the switch's error and tool-cap reverts
 * and out of the Neon daily cap, which rewrites only pins naming neon.
 *
 * A model outside the pair needs no pin: the controller and the on-load hook
 * already skip such sessions (`off_pair`). A machine without `model-switch`
 * has no controller, so the holder is absent there and the launch says nothing.
 *
 * `fleetPairChoice` mirrors `normalize` in eng-agent-platform
 * stallwatch/modelswitch.py; if the pair changes there, change it here.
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

/** The fleet switch's name for a goose model id, or null if it is outside the pair. */
export function fleetPairChoice(model: string): "opus" | "neon" | null {
  let raw = model.trim();
  if (raw.includes("/")) raw = raw.slice(raw.lastIndexOf("/") + 1);
  if (raw.includes("@")) raw = raw.slice(0, raw.indexOf("@"));
  raw = raw.toLowerCase();
  if (raw === "claude-opus-5-6" || raw === "claude-opus-5-5") return "opus";
  if (raw === "gemini-4-neon") return "neon";
  return null;
}

/** Builds the holder from a runner; split out so tests need no binary. */
export function createModelHolder(
  run: OcTagsRunner,
  opts?: { notePrefix?: string },
): GooseModelHolder {
  const notePrefix = opts?.notePrefix ?? "pigeon /launch --model";
  return async (target, model) => {
    const choice = fleetPairChoice(model);
    // Outside the pair the switch never moves the session, so there is nothing to pin.
    if (choice === null) return null;
    const failed = (why: string) => `\u26A0\uFE0F not pinned (model-switch pin: ${why}); the fleet model switch may move it`;
    try {
      const res = await run(["pin", target, choice, "--note", `${notePrefix} ${model}`, "--by", "pigeon"]);
      if (res.code === 0) return "pinned: the fleet model switch will not move it";
      return failed((res.stderr || res.stdout).trim().split("\n").pop() || `exit ${res.code}`);
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
  };
}

/** The production holder, resolved per launch; null where model-switch is absent. */
export function resolveModelHolder(
  configured?: string,
  opts?: { notePrefix?: string },
): GooseModelHolder | null {
  const bin = resolveModelSwitchBin({ ...(configured !== undefined ? { configured } : {}) });
  return bin ? createModelHolder(createOcTagsRunner(bin, PIN_TIMEOUT_MS), opts) : null;
}
