import { describe, expect, it, vi, beforeEach } from "vitest";
import { openStorageDb, type StorageDb } from "../src/storage/database";
import type { HonkLaunchOutcome } from "../src/goose/honk-launch";
import {
  processLaunchItems,
  retryLaunchAcks,
  isValidLaunchAckItem,
  REQUESTER_ID,
  type LaunchReceiverDeps,
  type LaunchAckItem,
} from "../src/swarm/remote-launch-receiver";

const LAUNCHED_GSE_ID = "gse_remote12345";
const LAUNCHED_NATIVE_ID = "20261201_42";

describe("remote-launch-receiver", () => {
  let storage: StorageDb;
  let launchGooseMock: ReturnType<typeof vi.fn>;
  let markRemoteReachableMock: { grant: ReturnType<typeof vi.fn> };
  let ackMock: ReturnType<typeof vi.fn>;
  let statDirMock: ReturnType<typeof vi.fn>;
  let now = 1_000_000;

  beforeEach(() => {
    storage = openStorageDb(":memory:");
    now = 1_000_000;
    launchGooseMock = vi.fn().mockResolvedValue({
      outcome: "launched",
      sessionId: LAUNCHED_GSE_ID,
      nativeId: LAUNCHED_NATIVE_ID,
      tag: null,
    } satisfies HonkLaunchOutcome);
    markRemoteReachableMock = {
      grant: vi.fn().mockResolvedValue({ marked: true, registered: true }),
    };
    ackMock = vi.fn().mockResolvedValue(true);
    statDirMock = vi.fn().mockReturnValue(true);
  });

  function makeDeps(overrides: Partial<LaunchReceiverDeps> = {}): LaunchReceiverDeps {
    return {
      storage,
      selfMachineId: "cloudbox",
      launchFrom: ["devbox", "macbook"],
      relaySendEnabled: true,
      launchGoose: launchGooseMock,
      markRemoteReachable: markRemoteReachableMock,
      ack: ackMock,
      statDirectory: statDirMock,
      nowFn: () => now,
      ...overrides,
    };
  }

  describe("happy path", () => {
    it("processes launch item, frames prompt, grants remote reachability, settles launched and acks", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_001",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: "goose",
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(launchGooseMock).toHaveBeenCalledWith({
        directory: "/home/dev/projects/pigeon",
        prompt: "[Remote launch requested by ses_sender12345 on devbox; report back with swarm_send to ses_sender12345.]\n\necho hello",
        tag: "goose",
      });
      expect(markRemoteReachableMock.grant).toHaveBeenCalledWith(LAUNCHED_GSE_ID);

      expect(ackMock).toHaveBeenCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_001",
          outcome: "launched",
          session_id: LAUNCHED_GSE_ID,
        },
      ]);

      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_001");
      expect(record).not.toBeNull();
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("launched");
      expect(record?.sessionId).toBe(LAUNCHED_GSE_ID);
      expect(record?.reason).toBeNull();
      expect(record?.ackDone).toBe(true);
    });

    it("resamples now after launchGoose returns for settle and backoff", async () => {
      ackMock.mockResolvedValueOnce(false); // ack fails so next_ack_at is set
      launchGooseMock.mockImplementation(async () => {
        now += 15_000; // time advances 15s during launch
        return {
          outcome: "launched",
          sessionId: LAUNCHED_GSE_ID,
          nativeId: LAUNCHED_NATIVE_ID,
          tag: null,
        };
      });

      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_advance_clock",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_advance_clock");
      expect(record?.state).toBe("settled");
      expect(record?.nextAckAt).toBe(now + 5000);
      expect(record?.updatedAt).toBe(now);
    });
  });

  describe("step 1: missing or invalid from_machine or launch_id", () => {
    it("skips and does not ack when from_machine is missing or invalid", async () => {
      const deps = makeDeps();
      const invalidItems = [
        { item: "launch", launch_id: "l1", from: "ses_s1", directory: "/a", prompt: "p", expires_at: now + 1000 },
        { item: "launch", from_machine: "invalid machine with spaces", launch_id: "l1", from: "ses_s1", directory: "/a", prompt: "p", expires_at: now + 1000 },
        { item: "launch", from_machine: 123, launch_id: "l1", from: "ses_s1", directory: "/a", prompt: "p", expires_at: now + 1000 },
      ];

      await processLaunchItems(deps, invalidItems);

      expect(ackMock).not.toHaveBeenCalled();
      expect(launchGooseMock).not.toHaveBeenCalled();
    });

    it("skips and does not ack when launch_id is missing or invalid", async () => {
      const deps = makeDeps();
      const invalidItems = [
        { item: "launch", from_machine: "devbox", from: "ses_s1", directory: "/a", prompt: "p", expires_at: now + 1000 },
        { item: "launch", from_machine: "devbox", launch_id: "has:colon", from: "ses_s1", directory: "/a", prompt: "p", expires_at: now + 1000 },
        { item: "launch", from_machine: "devbox", launch_id: "has space", from: "ses_s1", directory: "/a", prompt: "p", expires_at: now + 1000 },
      ];

      await processLaunchItems(deps, invalidItems);

      expect(ackMock).not.toHaveBeenCalled();
      expect(launchGooseMock).not.toHaveBeenCalled();
    });
  });

  describe("step 2: shape invalid and expired", () => {
    it("refuses invalid when from is not a valid ses_ id", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "not-a-ses-id",
        directory: "/a",
        prompt: "p",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "invalid" },
      ]);
      const record = storage.remoteLaunch.inbound.get("devbox", "l1");
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("refused");
      expect(record?.reason).toBe("invalid");
    });

    it("refuses invalid when directory is not a string", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: 123,
        prompt: "p",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "invalid" },
      ]);
    });

    it("refuses invalid when prompt is not a string", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/a",
        prompt: null,
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "invalid" },
      ]);
    });

    it("refuses invalid when tag is invalid", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/a",
        prompt: "p",
        tag: "auto:mono",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "invalid" },
      ]);
    });

    it("refuses invalid when expires_at is not a number", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/a",
        prompt: "p",
        expires_at: "not-a-number",
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "invalid" },
      ]);
    });

    it("refuses expired when expires_at <= now", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/a",
        prompt: "p",
        expires_at: now,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "expired" },
      ]);
      const record = storage.remoteLaunch.inbound.get("devbox", "l1");
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("refused");
      expect(record?.reason).toBe("expired");
    });
  });

  describe("step 4: from_machine acceptance", () => {
    it("refuses not_accepted if from_machine is not in launchFrom", async () => {
      const deps = makeDeps({ launchFrom: ["macbook"] });
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/a",
        prompt: "p",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "not_accepted" },
      ]);
      const record = storage.remoteLaunch.inbound.get("devbox", "l1");
      expect(record?.reason).toBe("not_accepted");
    });

    it("refuses not_accepted even when item is expired if from_machine is not in launchFrom", async () => {
      const deps = makeDeps({ launchFrom: ["devbox"] });
      const item = {
        item: "launch",
        from_machine: "untrusted_machine",
        launch_id: "l_expired_untrusted",
        from: "ses_valid12345",
        directory: "/a",
        prompt: "p",
        expires_at: now - 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "untrusted_machine", launch_id: "l_expired_untrusted", outcome: "refused", reason: "not_accepted" },
      ]);
      const record = storage.remoteLaunch.inbound.get("untrusted_machine", "l_expired_untrusted");
      expect(record?.reason).toBe("not_accepted");
    });

    it("refuses not_accepted if from_machine equals selfMachineId", async () => {
      const deps = makeDeps({ selfMachineId: "devbox", launchFrom: ["devbox"] });
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/a",
        prompt: "p",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "not_accepted" },
      ]);
    });
  });

  describe("step 5: relaySendEnabled", () => {
    it("refuses no_return_path when relaySendEnabled is false", async () => {
      const deps = makeDeps({ relaySendEnabled: false });
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/a",
        prompt: "p",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "no_return_path" },
      ]);
      const record = storage.remoteLaunch.inbound.get("devbox", "l1");
      expect(record?.reason).toBe("no_return_path");
    });
  });

  describe("step 6: launchGoose availability", () => {
    it("refuses serve_unavailable when launchGoose is undefined", async () => {
      const deps = makeDeps({ launchGoose: undefined });
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/a",
        prompt: "p",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "serve_unavailable" },
      ]);
      const record = storage.remoteLaunch.inbound.get("devbox", "l1");
      expect(record?.reason).toBe("serve_unavailable");
    });
  });

  describe("step 7: directory validation", () => {
    it("refuses invalid_directory when directory contains a character above U+00FF", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/home/dev/projects/dir_\u0101",
        prompt: "p",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "invalid_directory" },
      ]);
      const record = storage.remoteLaunch.inbound.get("devbox", "l1");
      expect(record?.reason).toBe("invalid_directory");
    });

    it("refuses no_such_directory when resolved directory is not absolute", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "foo/bar",
        prompt: "p",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "no_such_directory" },
      ]);
      const record = storage.remoteLaunch.inbound.get("devbox", "l1");
      expect(record?.reason).toBe("no_such_directory");
    });

    it("refuses no_such_directory when statDirectory returns false", async () => {
      const deps = makeDeps({ statDirectory: vi.fn().mockReturnValue(false) });
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/home/dev/projects/missing",
        prompt: "p",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "no_such_directory" },
      ]);
      const record = storage.remoteLaunch.inbound.get("devbox", "l1");
      expect(record?.reason).toBe("no_such_directory");
    });
  });

  describe("step 8: launchGoose outcome mapping", () => {
    it("refuses with launchGoose reason when honkd is unavailable (serve_unavailable)", async () => {
      launchGooseMock.mockResolvedValueOnce({ outcome: "refused", reason: "serve_unavailable" });
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "l1",
        from: "ses_valid12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "p",
        expires_at: now + 1000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "l1", outcome: "refused", reason: "serve_unavailable" },
      ]);
      const record = storage.remoteLaunch.inbound.get("devbox", "l1");
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("refused");
      expect(record?.reason).toBe("serve_unavailable");
    });
  });

  describe("step 3: re-handout of existing rows", () => {
    it("re-handout of settled row acks without calling createSession again", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_rehandout",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      // First handout
      await processLaunchItems(deps, [item]);
      expect(launchGooseMock).toHaveBeenCalledTimes(1);
      expect(ackMock).toHaveBeenCalledTimes(1);

      // Re-handout
      await processLaunchItems(deps, [item]);
      expect(launchGooseMock).toHaveBeenCalledTimes(1); // not called again
      expect(ackMock).toHaveBeenCalledTimes(2);
      expect(ackMock).toHaveBeenLastCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_rehandout",
          outcome: "launched",
          session_id: LAUNCHED_GSE_ID,
        },
      ]);
    });

    it("re-handout of created row acks unconfirmed with session id", async () => {
      // Pre-populate DB with a row in 'created' state
      storage.remoteLaunch.inbound.insertReceived(
        { fromMachine: "devbox", launchId: "lnch_created", fromSession: "ses_sender12345" },
        now,
      );
      storage.remoteLaunch.inbound.markCreated("devbox", "lnch_created", "ses_partial999", now);

      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_created",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(launchGooseMock).not.toHaveBeenCalled();
      expect(ackMock).toHaveBeenCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_created",
          outcome: "unconfirmed",
          session_id: "ses_partial999",
        },
      ]);
    });

    it("re-handout of received row acks unconfirmed without session id", async () => {
      // Pre-populate DB with a row in 'received' state
      storage.remoteLaunch.inbound.insertReceived(
        { fromMachine: "devbox", launchId: "lnch_received", fromSession: "ses_sender12345" },
        now,
      );

      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_received",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(launchGooseMock).not.toHaveBeenCalled();
      expect(ackMock).toHaveBeenCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_received",
          outcome: "unconfirmed",
        },
      ]);
    });

    it("settles created row as unconfirmed so a failed ack allows retryLaunchAcks to retry it", async () => {
      storage.remoteLaunch.inbound.insertReceived(
        { fromMachine: "devbox", launchId: "lnch_crash_created", fromSession: "ses_sender12345" },
        now,
      );
      storage.remoteLaunch.inbound.markCreated("devbox", "lnch_crash_created", "ses_partial123", now);

      ackMock.mockResolvedValueOnce(false); // First ack fails

      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_crash_created",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_crash_created");
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("unconfirmed");
      expect(record?.sessionId).toBe("ses_partial123");
      expect(record?.ackDone).toBe(false);

      // Advance time to nextAckAt and test retryLaunchAcks
      now += 5000;
      ackMock.mockResolvedValueOnce(true);
      await retryLaunchAcks(deps);

      expect(ackMock).toHaveBeenLastCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_crash_created",
          outcome: "unconfirmed",
          session_id: "ses_partial123",
        },
      ]);
      const updated = storage.remoteLaunch.inbound.get("devbox", "lnch_crash_created");
      expect(updated?.ackDone).toBe(true);
    });

    it("settles received row as unconfirmed so a failed ack allows retryLaunchAcks to retry it", async () => {
      storage.remoteLaunch.inbound.insertReceived(
        { fromMachine: "devbox", launchId: "lnch_crash_received", fromSession: "ses_sender12345" },
        now,
      );

      ackMock.mockResolvedValueOnce(false); // First ack fails

      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_crash_received",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_crash_received");
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("unconfirmed");
      expect(record?.sessionId).toBeNull();
      expect(record?.ackDone).toBe(false);

      // Advance time to nextAckAt and test retryLaunchAcks
      now += 5000;
      ackMock.mockResolvedValueOnce(true);
      await retryLaunchAcks(deps);

      expect(ackMock).toHaveBeenLastCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_crash_received",
          outcome: "unconfirmed",
        },
      ]);
      const updated = storage.remoteLaunch.inbound.get("devbox", "lnch_crash_received");
      expect(updated?.ackDone).toBe(true);
    });
  });

  describe("prompt timeout outcome", () => {
    it("acks unconfirmed with session id and grants reachability when prompt is unconfirmed", async () => {
      launchGooseMock.mockResolvedValueOnce({
        outcome: "unconfirmed",
        sessionId: LAUNCHED_GSE_ID,
        nativeId: LAUNCHED_NATIVE_ID,
      });

      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_timeout",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(markRemoteReachableMock.grant).toHaveBeenCalledWith(LAUNCHED_GSE_ID);
      expect(ackMock).toHaveBeenCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_timeout",
          outcome: "unconfirmed",
          session_id: LAUNCHED_GSE_ID,
        },
      ]);

      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_timeout");
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("unconfirmed");
      expect(record?.sessionId).toBe(LAUNCHED_GSE_ID);

      // Alert should include '(prompt may not have arrived)'
      const alert = storage.alerts.nextDrainable(now);
      expect(alert?.text).toContain(LAUNCHED_GSE_ID);
      expect(alert?.text).toContain("(prompt may not have arrived)");
    });
  });

  describe("ack failure and retryLaunchAcks", () => {
    it("marks retry on ack failure, and retryLaunchAcks later sends the same item", async () => {
      ackMock.mockResolvedValueOnce(false); // First ack fails

      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_ackfail",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_ackfail");
      expect(record?.state).toBe("settled");
      expect(record?.ackDone).toBe(false);
      expect(record?.ackAttempts).toBe(1);
      expect(record?.nextAckAt).toBe(now + 5000); // 5s backoff

      // Advance clock before nextAckAt: listAcksDue should be empty
      expect(storage.remoteLaunch.inbound.listAcksDue(now + 1000)).toHaveLength(0);

      // Now advance clock to nextAckAt
      now += 5000;
      expect(storage.remoteLaunch.inbound.listAcksDue(now)).toHaveLength(1);

      // Sockets/worker are now healthy: ack returns true
      ackMock.mockResolvedValueOnce(true);

      await retryLaunchAcks(deps);

      expect(ackMock).toHaveBeenLastCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_ackfail",
          outcome: "launched",
          session_id: LAUNCHED_GSE_ID,
        },
      ]);

      const updated = storage.remoteLaunch.inbound.get("devbox", "lnch_ackfail");
      expect(updated?.ackDone).toBe(true);
    });

    it("marks ack done when ack item fails wire regexes (does not send invalid item)", async () => {
      // Settle a row with an invalid reason (e.g. uppercase letters or spaces not matching ^[a-z0-9_]{1,64}$)
      storage.remoteLaunch.inbound.insertReceived(
        { fromMachine: "devbox", launchId: "lnch_badack", fromSession: "ses_sender12345" },
        now,
      );
      storage.remoteLaunch.inbound.settle("devbox", "lnch_badack", "refused", null, "INVALID REASON!", now);

      const deps = makeDeps();
      await retryLaunchAcks(deps);

      expect(ackMock).not.toHaveBeenCalled();
      const updated = storage.remoteLaunch.inbound.get("devbox", "lnch_badack");
      expect(updated?.ackDone).toBe(true);
    });

    it("stops retryLaunchAcks loop at first failed send, but skips invalid items without stopping", async () => {
      // Row 1: invalid item in DB (reason has uppercase/space), marked done without calling ack, counts as success
      storage.remoteLaunch.inbound.insertReceived(
        { fromMachine: "devbox", launchId: "lnch_r1", fromSession: "ses_sender12345" },
        now,
      );
      storage.remoteLaunch.inbound.settle("devbox", "lnch_r1", "refused", null, "INVALID REASON", now);

      // Row 2: valid row, but ack will return false
      storage.remoteLaunch.inbound.insertReceived(
        { fromMachine: "devbox", launchId: "lnch_r2", fromSession: "ses_sender12345" },
        now,
      );
      storage.remoteLaunch.inbound.settle("devbox", "lnch_r2", "launched", "ses_r2_12345", null, now);

      // Row 3: valid row, should NOT be attempted because Row 2 failed
      storage.remoteLaunch.inbound.insertReceived(
        { fromMachine: "devbox", launchId: "lnch_r3", fromSession: "ses_sender12345" },
        now,
      );
      storage.remoteLaunch.inbound.settle("devbox", "lnch_r3", "launched", "ses_r3_12345", null, now);

      ackMock.mockResolvedValueOnce(false); // Row 2's ack fails

      const deps = makeDeps();
      await retryLaunchAcks(deps);

      // ackMock should only have been called ONCE (for Row 2, not Row 3)
      expect(ackMock).toHaveBeenCalledTimes(1);
      expect(ackMock).toHaveBeenCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_r2",
          outcome: "launched",
          session_id: "ses_r2_12345",
        },
      ]);

      // Row 1 should be marked done
      expect(storage.remoteLaunch.inbound.get("devbox", "lnch_r1")?.ackDone).toBe(true);
      // Row 2 should be marked retry (not done)
      expect(storage.remoteLaunch.inbound.get("devbox", "lnch_r2")?.ackDone).toBe(false);
      expect(storage.remoteLaunch.inbound.get("devbox", "lnch_r2")?.ackAttempts).toBe(1);
      // Row 3 should not have been attempted yet (ack_attempts = 0)
      expect(storage.remoteLaunch.inbound.get("devbox", "lnch_r3")?.ackDone).toBe(false);
      expect(storage.remoteLaunch.inbound.get("devbox", "lnch_r3")?.ackAttempts).toBe(0);
    });

    it("never throws if storage or ack throws", async () => {
      const throwingDeps = makeDeps({
        ack: vi.fn().mockRejectedValue(new Error("network explode")),
      });
      await expect(retryLaunchAcks(throwingDeps)).resolves.not.toThrow();
    });
  });

  describe("resilience", () => {
    it("processLaunchItems never throws even when items array is invalid or unexpected error occurs", async () => {
      const deps = makeDeps();
      await expect(processLaunchItems(deps, null as unknown as unknown[])).resolves.not.toThrow();
      await expect(processLaunchItems(deps, [undefined, 123, "string", {}])).resolves.not.toThrow();
    });
  });

  describe("step 10 side-effects: alerts, autoAttach, tagging", () => {
    it("enqueues alert once even when processed twice (refMsgId dedup)", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_dedup",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);
      await processLaunchItems(deps, [item]);

      expect(storage.alerts.countDrainable(now)).toBe(1);
      const alert = storage.alerts.nextDrainable(now);
      expect(alert?.refMsgId).toBe("rl:devbox:lnch_dedup");
      expect(alert?.text).toBe(
        `🚀 Remote launch from devbox (ses_sender12345): session ${LAUNCHED_GSE_ID} in /home/dev/projects/pigeon\necho hello`,
      );
    });

    it("refreshes tag cache via onTagged when tag is provided", async () => {
      const onTaggedMock = vi.fn();

      const deps = makeDeps({
        onTagged: onTaggedMock,
      });

      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_tag",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: "my-tag",
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      // Allow background microtasks to finish
      await vi.waitFor(() => {
        expect(onTaggedMock).toHaveBeenCalledWith(LAUNCHED_GSE_ID);
      });
    });

    it("calls autoAttach with goose:<nativeId> via spawn test seam", async () => {
      const spawnMock = vi.fn(() => ({
        unref: vi.fn(),
        on: vi.fn(),
      } as unknown as ReturnType<typeof import("child_process").spawn>));

      const deps = makeDeps({ spawn: spawnMock });

      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_attach",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(spawnMock).toHaveBeenCalledWith(
        expect.any(String),
        [`goose:${LAUNCHED_NATIVE_ID}`],
        expect.objectContaining({ detached: true }),
      );
    });
  });

  describe("gse_ requester (Task P4, design D1)", () => {
    it("processes launch item from gse_ requester, frames prompt naming the gse_ id, settles launched and acks", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_gse_001",
        from: "gse_requester12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello from goose",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(launchGooseMock).toHaveBeenCalledWith({
        directory: "/home/dev/projects/pigeon",
        prompt: "[Remote launch requested by gse_requester12345 on devbox; report back with swarm_send to gse_requester12345.]\n\necho hello from goose",
        tag: null,
      });

      expect(ackMock).toHaveBeenCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_gse_001",
          outcome: "launched",
          session_id: LAUNCHED_GSE_ID,
        },
      ]);

      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_gse_001");
      expect(record).not.toBeNull();
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("launched");
      expect(record?.sessionId).toBe(LAUNCHED_GSE_ID);
      expect(record?.fromSession).toBe("gse_requester12345");
      expect(record?.ackDone).toBe(true);
    });

    it("refuses invalid when from is malformed (not ses_ or gse_ id, or too short/long)", async () => {
      const deps = makeDeps();
      const malformedFroms = [
        "pigeon",
        "usr_12345678",
        "ses_short", // 5 chars
        "gse_short", // 5 chars
        "ses_" + "a".repeat(129),
        "gse_" + "a".repeat(129),
        "invalid with spaces",
      ];

      for (let i = 0; i < malformedFroms.length; i++) {
        const launchId = `lnch_malformed_${i}`;
        const item = {
          item: "launch",
          from_machine: "devbox",
          launch_id: launchId,
          from: malformedFroms[i],
          directory: "/home/dev/projects/pigeon",
          prompt: "echo hello",
          tag: null,
          expires_at: now + 60_000,
        };

        await processLaunchItems(deps, [item]);

        expect(ackMock).toHaveBeenLastCalledWith([
          {
            kind: "launch",
            from_machine: "devbox",
            launch_id: launchId,
            outcome: "refused",
            reason: "invalid",
          },
        ]);

        const record = storage.remoteLaunch.inbound.get("devbox", launchId);
        expect(record?.state).toBe("settled");
        expect(record?.outcome).toBe("refused");
        expect(record?.reason).toBe("invalid");
      }
    });

    it("accepts both ses_ and gse_ session_id on launched and unconfirmed acks, rejects other prefixes", () => {
      expect(
        isValidLaunchAckItem({
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_ack_1",
          outcome: "launched",
          session_id: "ses_valid12345",
        }),
      ).toBe(true);

      expect(
        isValidLaunchAckItem({
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_ack_2",
          outcome: "launched",
          session_id: "gse_valid12345",
        }),
      ).toBe(true);

      expect(
        isValidLaunchAckItem({
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_ack_3",
          outcome: "unconfirmed",
          session_id: "gse_valid12345",
        }),
      ).toBe(true);

      expect(
        isValidLaunchAckItem({
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_ack_4",
          outcome: "unconfirmed",
          session_id: "ses_valid12345",
        }),
      ).toBe(true);

      expect(
        isValidLaunchAckItem({
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_ack_5",
          outcome: "launched",
          session_id: "xyz_invalid12345",
        }),
      ).toBe(false);
    });

    it("REQUESTER_ID regex accepts ses_ and gse_ but rejects other prefixes and bad lengths", () => {
      expect(REQUESTER_ID.test("ses_12345678")).toBe(true);
      expect(REQUESTER_ID.test("gse_12345678")).toBe(true);
      expect(REQUESTER_ID.test("ses_" + "a".repeat(128))).toBe(true);
      expect(REQUESTER_ID.test("gse_" + "a".repeat(128))).toBe(true);
      expect(REQUESTER_ID.test("gse_abc-123_xyz")).toBe(true);

      expect(REQUESTER_ID.test("usr_12345678")).toBe(false);
      expect(REQUESTER_ID.test("pigeon")).toBe(false);
      expect(REQUESTER_ID.test("ses_short")).toBe(false);
      expect(REQUESTER_ID.test("gse_short")).toBe(false);
      expect(REQUESTER_ID.test("ses_" + "a".repeat(129))).toBe(false);
      expect(REQUESTER_ID.test("gse_" + "a".repeat(129))).toBe(false);
    });
  });
});
