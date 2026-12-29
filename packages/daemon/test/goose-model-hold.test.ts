import { describe, expect, it } from "vitest";
import { createModelHolder, fleetPairChoice, resolveModelSwitchBin } from "../src/goose/model-hold";

describe("resolveModelSwitchBin", () => {
  it("finds model-switch in the nix profile even when the service PATH lacks it", () => {
    const bin = resolveModelSwitchBin({
      env: { HOME: "/Users/me", PATH: "/usr/bin:/bin" },
      isExecutable: (p) => p === "/Users/me/.nix-profile/bin/model-switch",
    });
    expect(bin).toBe("/Users/me/.nix-profile/bin/model-switch");
  });

  it("returns null where the machine has no model-switch", () => {
    expect(resolveModelSwitchBin({ env: { HOME: "/home/dev", PATH: "/usr/bin" }, isExecutable: () => false })).toBeNull();
  });

  it("takes a configured path literally, with no fallback", () => {
    expect(resolveModelSwitchBin({ configured: "/opt/ms", env: { HOME: "/h" }, isExecutable: (p) => p === "/opt/ms" })).toBe("/opt/ms");
    expect(resolveModelSwitchBin({ configured: "/opt/ms", env: { HOME: "/h" }, isExecutable: (p) => p !== "/opt/ms" })).toBeNull();
  });
});

describe("createModelHolder", () => {
  it("pins an Opus/Neon launch to that model, not a hold", async () => {
    const seen: string[][] = [];
    const hold = createModelHolder(async (args) => { seen.push(args); return { code: 0, stdout: "", stderr: "" }; });
    expect(await hold("goose:20261130_1", "claude-opus-5-5")).toContain("pinned");
    expect(await hold("goose:20261130_2", "gemini-4-neon")).toContain("pinned");
    expect(seen).toEqual([
      ["pin", "goose:20261130_1", "opus", "--note", "pigeon /launch --model claude-opus-5-5", "--by", "pigeon"],
      ["pin", "goose:20261130_2", "neon", "--note", "pigeon /launch --model gemini-4-neon", "--by", "pigeon"],
    ]);
  });

  it("uses a custom notePrefix when provided", async () => {
    const seen: string[][] = [];
    const hold = createModelHolder(
      async (args) => { seen.push(args); return { code: 0, stdout: "", stderr: "" }; },
      { notePrefix: "pigeon /model" },
    );
    expect(await hold("goose:20261229_1", "claude-opus-5-5")).toContain("pinned");
    expect(seen).toEqual([
      ["pin", "goose:20261229_1", "opus", "--note", "pigeon /model claude-opus-5-5", "--by", "pigeon"],
    ]);
  });

  it("does not pin a model outside the fleet pair, which the switch never moves", async () => {
    const seen: string[][] = [];
    const hold = createModelHolder(async (args) => { seen.push(args); return { code: 0, stdout: "", stderr: "" }; });
    expect(await hold("goose:x", "claude-fable-5-2")).toBeNull();
    expect(seen).toEqual([]);
  });

  it("reports a failed pin instead of throwing", async () => {
    const hold = createModelHolder(async () => ({ code: 2, stdout: "", stderr: "Traceback\nError: state corrupt" }));
    expect(await hold("goose:x", "gemini-4-neon")).toContain("not pinned (model-switch pin: Error: state corrupt)");
    const holdThrows = createModelHolder(async () => { throw new Error("ENOENT"); });
    expect(await holdThrows("goose:x", "claude-opus-5-5")).toContain("not pinned (model-switch pin: ENOENT)");
  });
});

describe("fleetPairChoice", () => {
  it("mirrors modelswitch.normalize", () => {
    expect(fleetPairChoice("claude-opus-5-6")).toBe("opus");
    expect(fleetPairChoice("claude-opus-5-5")).toBe("opus");
    expect(fleetPairChoice("google-vertex-anthropic/claude-opus-5-6@default")).toBe("opus");
    expect(fleetPairChoice("google-vertex-anthropic/claude-opus-5-5@default")).toBe("opus");
    expect(fleetPairChoice("Gemini-4-Neon")).toBe("neon");
    expect(fleetPairChoice("claude-opus-5")).toBeNull();
  });
});
