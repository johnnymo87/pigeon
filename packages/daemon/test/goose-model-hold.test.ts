import { describe, expect, it } from "vitest";
import { createModelHolder, resolveModelSwitchBin } from "../src/goose/model-hold";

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
  it("applies a hold pin (no model argument) to the goose session", async () => {
    const seen: string[][] = [];
    const hold = createModelHolder(async (args) => { seen.push(args); return { code: 0, stdout: "", stderr: "" }; });
    expect(await hold("goose:20261130_1", "claude-opus-5-5")).toContain("held");
    expect(seen).toEqual([["pin", "goose:20261130_1", "--note", "pigeon /launch --model claude-opus-5-5", "--by", "pigeon"]]);
  });

  it("reports a failed pin instead of throwing", async () => {
    const hold = createModelHolder(async () => ({ code: 2, stdout: "", stderr: "Traceback\nError: state corrupt" }));
    expect(await hold("goose:x", "m")).toContain("not held (model-switch pin: Error: state corrupt)");
    const holdThrows = createModelHolder(async () => { throw new Error("ENOENT"); });
    expect(await holdThrows("goose:x", "m")).toContain("not held (model-switch pin: ENOENT)");
  });
});
