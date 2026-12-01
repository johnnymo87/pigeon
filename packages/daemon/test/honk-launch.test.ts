import { describe, it, expect, vi } from "vitest";
import {
  resolveHonkBin,
  parseHonkLaunchStdout,
  buildHonkLaunchEnv,
  launchGooseWithHonk,
  type HonkExecFn,
} from "../src/goose/honk-launch";

describe("resolveHonkBin", () => {
  it("returns configured path when executable, null when not (no fallback)", () => {
    const execSet = new Set(["/custom/honk", "/usr/local/bin/honk"]);
    expect(
      resolveHonkBin({
        configured: "/custom/honk",
        isExecutable: (p) => execSet.has(p),
      }),
    ).toBe("/custom/honk");

    expect(
      resolveHonkBin({
        configured: "/missing/honk",
        isExecutable: (p) => execSet.has(p),
      }),
    ).toBeNull();
  });

  it("probes PATH then ~/.nix-profile/bin, /run/current-system/sw/bin, /usr/local/bin", () => {
    expect(
      resolveHonkBin({
        env: { PATH: "/bin", HOME: "/home/dev" },
        isExecutable: (p) => p === "/home/dev/.nix-profile/bin/honk",
      }),
    ).toBe("/home/dev/.nix-profile/bin/honk");

    expect(
      resolveHonkBin({
        env: { PATH: "/bin", HOME: "/home/dev" },
        isExecutable: () => false,
      }),
    ).toBeNull();
  });
});

describe("parseHonkLaunchStdout", () => {
  it("parses standard stdout line with gse_ id, tag, and prompt=ok", () => {
    const line = "native=20261201_12 gse=gse_11111111-2222-5333-8444-555555555555 tag=goose prompt=ok\n";
    expect(parseHonkLaunchStdout(line)).toEqual({
      nativeId: "20261201_12",
      gseId: "gse_11111111-2222-5333-8444-555555555555",
      tag: "goose",
      prompt: "ok",
    });
  });

  it("treats '-' fields as null and rejects malformed gse_ ids", () => {
    expect(parseHonkLaunchStdout("native=20261201_12 gse=- tag=- prompt=no\n")).toEqual({
      nativeId: "20261201_12",
      gseId: null,
      tag: null,
      prompt: "no",
    });

    expect(parseHonkLaunchStdout("native=20261201_12 gse=ses_notgoose123 tag=- prompt=ok\n")).toEqual({
      nativeId: "20261201_12",
      gseId: null,
      tag: null,
      prompt: "ok",
    });
  });

  it("returns null on empty or unrelated output", () => {
    expect(parseHonkLaunchStdout("")).toBeNull();
    expect(parseHonkLaunchStdout("some unrelated line\n")).toBeNull();
  });
});

describe("buildHonkLaunchEnv", () => {
  it("strips parent session ids, sets HONK_SECRET, and prepends nix profile to PATH", () => {
    const env = buildHonkLaunchEnv(
      {
        HOME: "/home/dev",
        PATH: "/nix/store/node/bin",
        OPENCODE_SESSION_ID: "ses_parent",
        AGENT_SESSION_ID: "20261201_1",
      },
      "secret-tok",
    );
    expect(env.OPENCODE_SESSION_ID).toBeUndefined();
    expect(env.AGENT_SESSION_ID).toBeUndefined();
    expect(env.HONK_SECRET).toBe("secret-tok");
    expect(env.PATH).toBe("/home/dev/.nix-profile/bin:/run/current-system/sw/bin:/usr/local/bin:/nix/store/node/bin");
  });
});

describe("launchGooseWithHonk", () => {
  const baseInput = {
    directory: "/home/dev/projects/pigeon",
    prompt: "say hello",
    tag: "goose",
    pigeonUrl: "http://127.0.0.1:4731",
    honkdUrl: "ws://127.0.0.1:4280/acp",
    honkdSecret: "tok-123",
    resolveBin: () => "/home/dev/.nix-profile/bin/honk",
    log: () => {},
  };

  it("invokes honk launch with --effort medium, --tag, --no-attach, stdin prompt, and returns launched", async () => {
    const exec = vi.fn<HonkExecFn>().mockResolvedValue({
      code: 0,
      signal: null,
      timedOut: false,
      stdout: "native=20261201_42 gse=gse_aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee tag=goose prompt=ok\n",
      stderr: "",
    });

    const outcome = await launchGooseWithHonk({ ...baseInput, exec });
    expect(outcome).toEqual({
      outcome: "launched",
      sessionId: "gse_aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee",
      nativeId: "20261201_42",
      tag: "goose",
    });

    expect(exec).toHaveBeenCalledTimes(1);
    const [bin, args, stdin, env] = exec.mock.calls[0]!;
    expect(bin).toBe("/home/dev/.nix-profile/bin/honk");
    expect(args).toEqual([
      "launch",
      "--effort", "medium",
      "--tag", "goose",
      "--pigeon-url", "http://127.0.0.1:4731",
      "--url", "ws://127.0.0.1:4280/acp",
      "--no-attach",
      "--",
      "/home/dev/projects/pigeon",
      "-",
    ]);
    expect(stdin).toBe("say hello");
    expect(env.HONK_SECRET).toBe("tok-123");
    // Secret must never appear in argv
    expect(args).not.toContain("tok-123");
  });

  it("passes --tag auto when tag is null", async () => {
    const exec = vi.fn<HonkExecFn>().mockResolvedValue({
      code: 0,
      signal: null,
      timedOut: false,
      stdout: "native=20261201_42 gse=gse_aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee tag=- prompt=ok\n",
      stderr: "",
    });

    await launchGooseWithHonk({ ...baseInput, tag: null, exec });
    expect(exec.mock.calls[0]![1]).toContain("--tag");
    const tagIdx = exec.mock.calls[0]![1].indexOf("--tag");
    expect(exec.mock.calls[0]![1][tagIdx + 1]).toBe("auto");
  });

  it("refuses serve_unavailable when honk binary is not found", async () => {
    const exec = vi.fn<HonkExecFn>();
    const outcome = await launchGooseWithHonk({
      ...baseInput,
      resolveBin: () => null,
      exec,
    });
    expect(outcome).toEqual({ outcome: "refused", reason: "serve_unavailable" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("treats exit 3 with gse_ id and prompt=ok (e.g. tag failure) as launched", async () => {
    const exec = vi.fn<HonkExecFn>().mockResolvedValue({
      code: 3,
      signal: null,
      timedOut: false,
      stdout: "native=20261201_42 gse=gse_aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee tag=- prompt=ok\n",
      stderr: "session-tags failed",
    });

    const outcome = await launchGooseWithHonk({ ...baseInput, exec });
    expect(outcome).toEqual({
      outcome: "launched",
      sessionId: "gse_aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee",
      nativeId: "20261201_42",
      tag: null,
    });
  });

  it("treats exit 3 with gse_ id and prompt=no as unconfirmed with sessionId", async () => {
    const exec = vi.fn<HonkExecFn>().mockResolvedValue({
      code: 3,
      signal: null,
      timedOut: false,
      stdout: "native=20261201_42 gse=gse_aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee tag=goose prompt=no\n",
      stderr: "prompt refused",
    });

    const outcome = await launchGooseWithHonk({ ...baseInput, exec });
    expect(outcome).toEqual({
      outcome: "unconfirmed",
      sessionId: "gse_aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee",
      nativeId: "20261201_42",
    });
  });

  it("treats exit 4 (prompt=unknown) as unconfirmed with sessionId", async () => {
    const exec = vi.fn<HonkExecFn>().mockResolvedValue({
      code: 4,
      signal: null,
      timedOut: false,
      stdout: "native=20261201_42 gse=gse_aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee tag=goose prompt=unknown\n",
      stderr: "",
    });

    const outcome = await launchGooseWithHonk({ ...baseInput, exec });
    expect(outcome).toEqual({
      outcome: "unconfirmed",
      sessionId: "gse_aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee",
      nativeId: "20261201_42",
    });
  });

  it("treats timeout as unconfirmed", async () => {
    const exec = vi.fn<HonkExecFn>().mockResolvedValue({
      code: null,
      signal: "SIGTERM",
      timedOut: true,
      stdout: "",
      stderr: "",
    });

    const outcome = await launchGooseWithHonk({ ...baseInput, exec });
    expect(outcome).toEqual({
      outcome: "unconfirmed",
      sessionId: null,
      nativeId: null,
    });
  });

  it("classifies exit 1 with connection refused as serve_unavailable and other exit 1 as launch_failed", async () => {
    const execUnreachable = vi.fn<HonkExecFn>().mockResolvedValue({
      code: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "honkd unreachable: Connection refused",
    });
    expect(await launchGooseWithHonk({ ...baseInput, exec: execUnreachable })).toEqual({
      outcome: "refused",
      reason: "serve_unavailable",
    });

    const execOther = vi.fn<HonkExecFn>().mockResolvedValue({
      code: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "bad argument",
    });
    expect(await launchGooseWithHonk({ ...baseInput, exec: execOther })).toEqual({
      outcome: "refused",
      reason: "launch_failed",
    });
  });
});
