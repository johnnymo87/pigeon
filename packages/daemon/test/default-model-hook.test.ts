import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveDefaultModelHookPath,
  runDefaultModelHook,
  type DefaultModelHookExec,
} from "../src/goose/default-model-hook.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pigeon-default-model-hook-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveDefaultModelHookPath", () => {
  it("returns absent when HONK_DEFAULT_MODEL_CMD is unset and default path does not exist", () => {
    const home = makeTmpDir();
    expect(resolveDefaultModelHookPath({ env: { HOME: home } })).toEqual({ kind: "absent" });
  });

  it("returns absent when HONK_DEFAULT_MODEL_CMD is empty even if default path exists", () => {
    const home = makeTmpDir();
    const defaultHook = path.join(home, ".config", "honk", "default-model-cmd");
    fs.mkdirSync(path.dirname(defaultHook), { recursive: true });
    fs.writeFileSync(defaultHook, "#!/bin/sh\necho gemini-4-neon\n", { mode: 0o755 });

    expect(resolveDefaultModelHookPath({ env: { HOME: home, HONK_DEFAULT_MODEL_CMD: "" } })).toEqual({
      kind: "absent",
    });
    expect(resolveDefaultModelHookPath({ env: { HOME: home, HONK_DEFAULT_MODEL_CMD: "   " } })).toEqual({
      kind: "absent",
    });
  });

  it("uses HONK_DEFAULT_MODEL_CMD literally when non-empty, even if file is missing", () => {
    const home = makeTmpDir();
    expect(
      resolveDefaultModelHookPath({
        env: { HOME: home, HONK_DEFAULT_MODEL_CMD: "/nonexistent/hook" },
      }),
    ).toEqual({
      kind: "path",
      path: "/nonexistent/hook",
      explicit: true,
    });
  });

  it("uses XDG_CONFIG_HOME/honk/default-model-cmd when set", () => {
    const xdg = makeTmpDir();
    const hook = path.join(xdg, "honk", "default-model-cmd");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\necho gemini-4-neon\n", { mode: 0o755 });

    expect(
      resolveDefaultModelHookPath({
        env: { HOME: "/ignored", XDG_CONFIG_HOME: xdg },
      }),
    ).toEqual({
      kind: "path",
      path: hook,
      explicit: false,
    });
  });

  it("falls back to HOME/.config/honk/default-model-cmd when XDG_CONFIG_HOME is unset or empty", () => {
    const home = makeTmpDir();
    const hook = path.join(home, ".config", "honk", "default-model-cmd");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\necho gemini-4-neon\n", { mode: 0o755 });

    expect(
      resolveDefaultModelHookPath({
        env: { HOME: home, XDG_CONFIG_HOME: "" },
      }),
    ).toEqual({
      kind: "path",
      path: hook,
      explicit: false,
    });
  });

  it("treats a broken symlink at the default path as present so execution fails loudly", () => {
    const home = makeTmpDir();
    const hook = path.join(home, ".config", "honk", "default-model-cmd");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.symlinkSync("/does/not/exist", hook);

    expect(resolveDefaultModelHookPath({ env: { HOME: home } })).toEqual({
      kind: "path",
      path: hook,
      explicit: false,
    });
  });
});

describe("runDefaultModelHook", () => {
  it("returns absent when no hook is configured", async () => {
    const home = makeTmpDir();
    const exec: DefaultModelHookExec = async () => {
      throw new Error("should not run");
    };
    const res = await runDefaultModelHook({ env: { HOME: home }, exec });
    expect(res).toEqual({ kind: "absent" });
  });

  it("invokes hook with no args when untagged and returns first trimmed stdout line", async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const exec: DefaultModelHookExec = async (file, args) => {
      calls.push({ file, args });
      return { stdout: "  gemini-4-neon \nextra line ignored\n", stderr: "" };
    };
    const res = await runDefaultModelHook({
      env: { HONK_DEFAULT_MODEL_CMD: "/usr/local/bin/hook" },
      exec,
    });
    expect(res).toEqual({ kind: "ok", model: "gemini-4-neon" });
    expect(calls).toEqual([{ file: "/usr/local/bin/hook", args: [] }]);
  });

  it("passes --tag with lowercased tag when tag is provided", async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const exec: DefaultModelHookExec = async (file, args) => {
      calls.push({ file, args });
      return { stdout: "gemini-4-neon\n", stderr: "" };
    };
    const res = await runDefaultModelHook({
      tag: "Mono-CI",
      env: { HONK_DEFAULT_MODEL_CMD: "/usr/local/bin/hook" },
      exec,
    });
    expect(res).toEqual({ kind: "ok", model: "gemini-4-neon" });
    expect(calls).toEqual([{ file: "/usr/local/bin/hook", args: ["--tag", "mono-ci"] }]);
  });

  it("fails loudly when hook exits non-zero", async () => {
    const exec: DefaultModelHookExec = async () => {
      const err = Object.assign(new Error("Command failed"), {
        code: 2,
        stderr: "traceback line 1\nstate file corrupt\n",
        stdout: "",
      });
      throw err;
    };
    const res = await runDefaultModelHook({
      env: { HONK_DEFAULT_MODEL_CMD: "/usr/local/bin/hook" },
      exec,
    });
    expect(res).toEqual({ kind: "failed", reason: "state file corrupt" });
  });

  it("fails loudly when hook returns empty stdout or blank first line", async () => {
    const exec: DefaultModelHookExec = async () => ({ stdout: "\ngemini-4-neon\n", stderr: "" });
    const res = await runDefaultModelHook({
      env: { HONK_DEFAULT_MODEL_CMD: "/usr/local/bin/hook" },
      exec,
    });
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") {
      expect(res.reason).toContain("no model");
    }
  });

  it("fails loudly when hook returns a provider/model id containing a slash", async () => {
    const exec: DefaultModelHookExec = async () => ({ stdout: "google-vertex/gemini-4-neon\n", stderr: "" });
    const res = await runDefaultModelHook({
      env: { HONK_DEFAULT_MODEL_CMD: "/usr/local/bin/hook" },
      exec,
    });
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") {
      expect(res.reason).toContain("google-vertex/gemini-4-neon");
    }
  });

  it("fails loudly on timeout", async () => {
    const exec: DefaultModelHookExec = async () => {
      const err = Object.assign(new Error("Command failed"), {
        killed: true,
        signal: "SIGTERM",
      });
      throw err;
    };
    const res = await runDefaultModelHook({
      env: { HONK_DEFAULT_MODEL_CMD: "/usr/local/bin/hook" },
      timeoutMs: 2500,
      exec,
    });
    expect(res).toEqual({ kind: "failed", reason: "timed out after 2500ms" });
  });

  it("executes a real script via execFile and passes --tag", async () => {
    const home = makeTmpDir();
    const hook = path.join(home, ".config", "honk", "default-model-cmd");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(
      hook,
      "#!/bin/sh\nif [ \"$1\" = \"--tag\" ] && [ \"$2\" = \"pigeon\" ]; then echo gemini-4-neon; else echo other-model; fi\n",
      { mode: 0o755 },
    );

    const tagged = await runDefaultModelHook({ env: { HOME: home }, tag: "Pigeon" });
    expect(tagged).toEqual({ kind: "ok", model: "gemini-4-neon" });

    const untagged = await runDefaultModelHook({ env: { HOME: home } });
    expect(untagged).toEqual({ kind: "ok", model: "other-model" });
  });

  it("captures last non-empty stderr line as note when hook exits 0 with warning", async () => {
    const exec: DefaultModelHookExec = async () => ({
      stdout: "claude-opus-5-6\n",
      stderr: "warning line 1\nfollower state stale; launching on Opus\n",
    });
    const res = await runDefaultModelHook({
      env: { HONK_DEFAULT_MODEL_CMD: "/usr/local/bin/hook" },
      exec,
    });
    expect(res).toEqual({
      kind: "ok",
      model: "claude-opus-5-6",
      note: "follower state stale; launching on Opus",
    });
  });

  it("reports EACCES loudly when default hook exists but is not executable", async () => {
    const home = makeTmpDir();
    const hook = path.join(home, ".config", "honk", "default-model-cmd");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\necho gemini-4-neon\n", { mode: 0o644 });

    const res = await runDefaultModelHook({ env: { HOME: home } });
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") {
      expect(res.reason).toContain("not executable");
    }
  });
});
