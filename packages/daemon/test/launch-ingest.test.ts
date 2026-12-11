import { describe, expect, it, vi } from "vitest";
import os from "node:os";
import {
  expandShorthand,
  resolveHome,
  applyTag,
  tagLaunchedSession,
  autoAttach,
} from "../src/worker/launch-ingest";

describe("launch-ingest shared helpers", () => {
  it("expandShorthand expands bare words and leaves paths alone", () => {
    const expectedPrefix = os.platform() === "darwin" ? "~/Code/" : "~/projects/";
    expect(expandShorthand("pigeon")).toBe(`${expectedPrefix}pigeon`);
    expect(expandShorthand("~/custom/dir")).toBe("~/custom/dir");
    expect(expandShorthand("/abs/path")).toBe("/abs/path");
  });

  it("resolveHome expands leading tilde", () => {
    expect(resolveHome("~")).toBe(os.homedir());
    expect(resolveHome("~/projects/pigeon")).toBe(`${os.homedir()}/projects/pigeon`);
    expect(resolveHome("/abs/path")).toBe("/abs/path");
  });

  it("applyTag reports when oc-tags is not installed", async () => {
    const line = await applyTag("work", "goose:123", null, " on devbox");
    expect(line).toBe("Tag not applied: oc-tags is not installed on devbox.");
  });

  it("applyTag validates tag and calls oc-tags with -- separator", async () => {
    const runner = vi.fn(async () => ({ code: 0, stdout: "Tagged goose:123 as work\n", stderr: "" }));
    const onTagged = vi.fn();
    const line = await applyTag("work", "goose:123", runner, "", onTagged);
    expect(runner).toHaveBeenCalledWith(["set", "--", "work", "goose:123"]);
    expect(onTagged).toHaveBeenCalledWith("goose:123");
    expect(line).toBe("Tagged goose:123 as work");
  });

  it("applyTag rejects invalid tags without invoking oc-tags", async () => {
    const runner = vi.fn();
    const line = await applyTag("--flag", "goose:123", runner, "");
    expect(runner).not.toHaveBeenCalled();
    expect(line).toContain("invalid tag");
  });

  it("tagLaunchedSession returns null when neither tag nor inheritFromSessionId is provided", async () => {
    const line = await tagLaunchedSession({ commandId: "c1" }, "goose:123", "");
    expect(line).toBeNull();
  });

  it("autoAttach spawns oc-auto-attach detached and tolerates ENOENT", () => {
    const unref = vi.fn();
    const on = vi.fn();
    const spawn = vi.fn((_cmd: string, _args: ReadonlyArray<string>, _opts?: unknown) => ({ on, unref } as any));
    autoAttach("goose:123", spawn);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]![1]).toEqual(["goose:123"]);
    expect(unref).toHaveBeenCalled();
  });
});
