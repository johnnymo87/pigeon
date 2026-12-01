import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveDefaultModelCmdPath,
  runDefaultModelCmd,
  resolveModelTarget,
} from "../src/goose/default-model";

describe("goose/default-model", () => {
  describe("resolveDefaultModelCmdPath", () => {
    it("disables hook when HONK_DEFAULT_MODEL_CMD is empty", () => {
      expect(resolveDefaultModelCmdPath({ HONK_DEFAULT_MODEL_CMD: "" }, () => true)).toBeNull();
      expect(resolveDefaultModelCmdPath({ HONK_DEFAULT_MODEL_CMD: "   " }, () => true)).toBeNull();
    });

    it("uses HONK_DEFAULT_MODEL_CMD when non-empty", () => {
      expect(
        resolveDefaultModelCmdPath({ HONK_DEFAULT_MODEL_CMD: "/custom/hook.sh" }, () => false),
      ).toBe("/custom/hook.sh");
    });

    it("falls back to $XDG_CONFIG_HOME/honk/default-model-cmd when executable", () => {
      expect(
        resolveDefaultModelCmdPath(
          { XDG_CONFIG_HOME: "/xdg" },
          (p) => p === "/xdg/honk/default-model-cmd",
        ),
      ).toBe("/xdg/honk/default-model-cmd");
      expect(resolveDefaultModelCmdPath({ XDG_CONFIG_HOME: "/xdg" }, () => false)).toBeNull();
    });
  });

  describe("runDefaultModelCmd", () => {
    it("passes --tag <lowercased> and returns trimmed first line", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dmc-"));
      try {
        const script = join(dir, "hook.sh");
        writeFileSync(script, "#!/bin/sh\necho \"model-$1-$2\"\necho ignored\n");
        chmodSync(script, 0o755);

        const out = await runDefaultModelCmd(script, "Goose", { log: () => {} });
        expect(out).toBe("model---tag-goose");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails open (returns null) on non-zero exit, empty output, or timeout", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dmc-"));
      try {
        const failScript = join(dir, "fail.sh");
        writeFileSync(failScript, "#!/bin/sh\nexit 1\n");
        chmodSync(failScript, 0o755);
        expect(await runDefaultModelCmd(failScript, null, { log: () => {} })).toBeNull();

        const emptyScript = join(dir, "empty.sh");
        writeFileSync(emptyScript, "#!/bin/sh\nexit 0\n");
        chmodSync(emptyScript, 0o755);
        expect(await runDefaultModelCmd(emptyScript, null, { log: () => {} })).toBeNull();

        const slowScript = join(dir, "slow.sh");
        writeFileSync(slowScript, "#!/bin/sh\nsleep 5\n");
        chmodSync(slowScript, 0o755);
        expect(
          await runDefaultModelCmd(slowScript, null, { timeoutMs: 50, log: () => {} }),
        ).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("resolveModelTarget", () => {
    const list = {
      provider: "gcp_vertex_ai",
      models: [
        { id: "claude-opus-5-5", provider: "gcp_vertex_ai" },
        { id: "gemini-4-neon", provider: "gcp_vertex_ai" },
        { id: "gpt-5.5", provider: "openai" },
      ],
    };

    it("keeps provider null when model is on current provider", () => {
      expect(resolveModelTarget("gemini-4-neon", list)).toEqual({
        ok: true,
        provider: null,
        model: "gemini-4-neon",
      });
    });

    it("returns target provider when model is on a different provider", () => {
      expect(resolveModelTarget("gpt-5.5", list)).toEqual({
        ok: true,
        provider: "openai",
        model: "gpt-5.5",
      });
    });

    it("handles <provider>/<id> syntax", () => {
      expect(resolveModelTarget("openai/gpt-5.5", list)).toEqual({
        ok: true,
        provider: "openai",
        model: "gpt-5.5",
      });
    });

    it("rejects unknown models when catalog is non-empty", () => {
      const res = resolveModelTarget("nonexistent-model", list);
      expect(res.ok).toBe(false);
    });

    it("passes through unchanged when model list is unavailable", () => {
      expect(resolveModelTarget("gemini-4-neon", null)).toEqual({
        ok: true,
        provider: null,
        model: "gemini-4-neon",
      });
    });
  });
});
