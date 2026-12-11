import { describe, expect, it } from "vitest";
import { loadConfig, parsePort } from "../src/config";

describe("parsePort", () => {
  it("uses default when unset", () => {
    expect(parsePort(undefined)).toBe(4731);
    expect(parsePort("")).toBe(4731);
  });

  it("accepts valid integer ports", () => {
    expect(parsePort("3000")).toBe(3000);
    expect(parsePort("65535")).toBe(65535);
  });

  it("rejects invalid ports", () => {
    expect(() => parsePort("0")).toThrow("Invalid PIGEON_DAEMON_PORT");
    expect(() => parsePort("65536")).toThrow("Invalid PIGEON_DAEMON_PORT");
    expect(() => parsePort("nope")).toThrow("Invalid PIGEON_DAEMON_PORT");
  });
});

describe("loadConfig", () => {
  it("launchDefaultBackend: unset, empty, or goose resolves to goose; opencode is rejected (workstation-i0hi.11)", () => {
    expect(loadConfig({}).launchDefaultBackend).toBe("goose");
    expect(loadConfig({ PIGEON_LAUNCH_DEFAULT_BACKEND: " " }).launchDefaultBackend).toBe("goose");
    expect(loadConfig({ PIGEON_LAUNCH_DEFAULT_BACKEND: "goose" }).launchDefaultBackend).toBe("goose");
    expect(loadConfig({ PIGEON_LAUNCH_DEFAULT_BACKEND: " goose " }).launchDefaultBackend).toBe("goose");
    expect(() => loadConfig({ PIGEON_LAUNCH_DEFAULT_BACKEND: "opencode" })).toThrow("Invalid PIGEON_LAUNCH_DEFAULT_BACKEND");
  });

  it("launchDefaultBackend: any other value fails loudly at startup", () => {
    expect(() => loadConfig({ PIGEON_LAUNCH_DEFAULT_BACKEND: "Goose" })).toThrow("Invalid PIGEON_LAUNCH_DEFAULT_BACKEND");
  });

  it("loads port from env", () => {
    const config = loadConfig({ PIGEON_DAEMON_PORT: "6123" });
    expect(config.port).toBe(6123);
    expect(config.dbPath).toContain("data/pigeon-daemon.db");
  });

  it("loads db path override from env", () => {
    const config = loadConfig({ PIGEON_DAEMON_DB_PATH: "/tmp/daemon.db" });
    expect(config.dbPath).toBe("/tmp/daemon.db");
  });

  it("ignores leftover TELEGRAM_* env vars (Telegram was deleted, pigeon-4ogz.13): no field, no throw", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "bot",
      TELEGRAM_CHAT_ID: "123",
      TELEGRAM_GROUP_ID: "456",
    });
    expect(config).not.toHaveProperty("telegramBotToken");
    expect(config).not.toHaveProperty("telegramChatId");
    expect(JSON.stringify(config)).not.toMatch(/bot|123|456/);
  });
});

describe("ocTagsBin", () => {
  it("is undefined when PIGEON_OC_TAGS_BIN is unset or blank", () => {
    expect(loadConfig({}).ocTagsBin).toBeUndefined();
    expect(loadConfig({ PIGEON_OC_TAGS_BIN: "   " }).ocTagsBin).toBeUndefined();
  });

  it("is trimmed when set", () => {
    expect(loadConfig({ PIGEON_OC_TAGS_BIN: " /opt/oc-tags " }).ocTagsBin).toBe("/opt/oc-tags");
  });
});

describe("remoteLaunch config", () => {
  it("defaults remoteLaunchFrom to empty and remoteLaunchSend to false", () => {
    const config = loadConfig({});
    expect(config.remoteLaunchFrom).toEqual([]);
    expect(config.remoteLaunchSend).toBe(false);
  });

  it("parses remoteLaunchFrom excluding self", () => {
    const config = loadConfig({
      CCR_MACHINE_ID: "devbox",
      PIGEON_REMOTE_LAUNCH_FROM: "cloudbox, devbox, macbook, cloudbox",
    });
    expect(config.remoteLaunchFrom).toEqual(["cloudbox", "macbook"]);
  });

  it("parses empty remoteLaunchFrom", () => {
    const config = loadConfig({
      CCR_MACHINE_ID: "devbox",
      PIGEON_REMOTE_LAUNCH_FROM: "   ",
    });
    expect(config.remoteLaunchFrom).toEqual([]);
  });

  it("parses remoteLaunchSend when 1 (including trimmed), 0, or absent", () => {
    expect(loadConfig({ PIGEON_REMOTE_LAUNCH_SEND: "1" }).remoteLaunchSend).toBe(true);
    expect(loadConfig({ PIGEON_REMOTE_LAUNCH_SEND: " 1 " }).remoteLaunchSend).toBe(true);
    expect(loadConfig({ PIGEON_REMOTE_LAUNCH_SEND: "0" }).remoteLaunchSend).toBe(false);
    expect(loadConfig({ PIGEON_REMOTE_LAUNCH_SEND: "true" }).remoteLaunchSend).toBe(false);
    expect(loadConfig({}).remoteLaunchSend).toBe(false);
  });
});
