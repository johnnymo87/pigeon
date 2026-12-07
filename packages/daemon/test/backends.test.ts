import { describe, it, expect } from "vitest";
import {
  advertisedBackends,
  checkLaunchServable,
  BACKENDS_HEADER,
  NO_BACKENDS_SENTINEL,
  DEFAULT_BACKEND,
} from "../src/worker/backends";

describe("advertisedBackends", () => {
  it("advertises goose when goose is configured", () => {
    expect(advertisedBackends({ goose: true })).toBe("goose");
  });

  /**
   * The case the sentinel exists for. A daemon with no launchable backend must
   * not render an empty value, because the worker distinguishes an absent
   * header from an empty one and intermediaries may normalise an empty header.
   */
  it("never renders an empty value", () => {
    const value = advertisedBackends({ goose: false });
    expect(value).toBe(NO_BACKENDS_SENTINEL);
    expect(value.length).toBeGreaterThan(0);
  });

  /**
   * Pinned byte-exact. The worker parses this same literal in its seam test; if
   * either side is renamed, one of the two suites fails.
   */
  it("pins the header name and the wire spelling", () => {
    expect(BACKENDS_HEADER).toBe("X-Pigeon-Backends");
    expect(DEFAULT_BACKEND).toBe("goose");
    expect(advertisedBackends({ goose: true })).toBe("goose");
  });
});

describe("checkLaunchServable", () => {
  const gooseReady = { goose: true };
  const noGoose = { goose: false };

  it("treats an absent backend as goose", () => {
    expect(checkLaunchServable(undefined, gooseReady)).toEqual({ ok: true, backend: "goose" });
  });

  it("allows explicit goose when configured (case-insensitive)", () => {
    expect(checkLaunchServable("goose", gooseReady)).toEqual({ ok: true, backend: "goose" });
    expect(checkLaunchServable("GOOSE", gooseReady)).toEqual({ ok: true, backend: "goose" });
  });

  it("refuses --backend opencode as retired even when goose is configured", () => {
    const res = checkLaunchServable("opencode", gooseReady);
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.message).toMatch(/opencode.*retired/i);
  });

  it("refuses opencode case-insensitively", () => {
    const res = checkLaunchServable("OPENCODE", gooseReady);
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.message).toMatch(/opencode.*retired/i);
  });

  it("refuses goose when goose cannot be launched", () => {
    const res = checkLaunchServable("goose", noGoose);
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.message).toContain("cannot launch goose");
  });

  it("refuses bare /launch when goose cannot be launched", () => {
    const res = checkLaunchServable(undefined, noGoose);
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.message).toContain("cannot launch goose");
  });

  it("refuses a backend it has never heard of", () => {
    const res = checkLaunchServable("claude-code", gooseReady);
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.message).toContain("claude-code");
  });
});
