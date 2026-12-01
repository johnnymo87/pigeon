import { describe, expect, it, vi, beforeEach } from "vitest";
import { openStorageDb, type StorageDb } from "../src/storage/database";
import {
  processLaunchItems,
  retryLaunchAcks,
  isValidLaunchAckItem,
  REQUESTER_ID,
  type LaunchReceiverDeps,
  type LaunchAckItem,
  type GooseRemoteLaunchDeps,
} from "../src/swarm/remote-launch-receiver";

describe("remote-launch-receiver", () => {
  let storage: StorageDb;
  let connectMock: ReturnType<typeof vi.fn>;
  let newSessionMock: ReturnType<typeof vi.fn>;
  let setConfigOptionMock: ReturnType<typeof vi.fn>;
  let listModelsMock: ReturnType<typeof vi.fn>;
  let closeMock: ReturnType<typeof vi.fn>;
  let deliverMock: ReturnType<typeof vi.fn>;
  let reachabilityMock: ReturnType<typeof vi.fn>;
  let resolveDefaultModelMock: ReturnType<typeof vi.fn>;
  let markRemoteReachableMock: ReturnType<typeof vi.fn>;
  let ackMock: ReturnType<typeof vi.fn>;
  let statDirMock: ReturnType<typeof vi.fn>;
  let now = 1_000_000;

  beforeEach(() => {
    storage = openStorageDb(":memory:");
    now = 1_000_000;
    connectMock = vi.fn().mockResolvedValue(undefined);
    newSessionMock = vi.fn().mockResolvedValue("20261130_42");
    setConfigOptionMock = vi.fn().mockResolvedValue(undefined);
    listModelsMock = vi.fn().mockResolvedValue({
      provider: "gcp_vertex_ai",
      models: [
        { id: "claude-opus-5-5", provider: "gcp_vertex_ai" },
        { id: "gemini-4-neon", provider: "gcp_vertex_ai" },
        { id: "gpt-5.5", provider: "openai" },
      ],
    });
    closeMock = vi.fn();
    deliverMock = vi.fn().mockResolvedValue({ ok: true });
    reachabilityMock = vi.fn().mockResolvedValue({ kind: "ok" });
    resolveDefaultModelMock = vi.fn().mockResolvedValue(null);
    markRemoteReachableMock = vi.fn().mockResolvedValue({ marked: true, registered: true });
    ackMock = vi.fn().mockResolvedValue(true);
    statDirMock = vi.fn().mockReturnValue(true);
  });

  function makeGooseDeps(overrides: Partial<GooseRemoteLaunchDeps> = {}): GooseRemoteLaunchDeps {
    return {
      acpUrl: "ws://127.0.0.1:4280/acp",
      acpToken: "test-token",
      reachability: reachabilityMock,
      resolveDefaultModel: resolveDefaultModelMock,
      markRemoteReachable: markRemoteReachableMock,
      createMintClient: () => ({
        connect: connectMock,
        newSession: newSessionMock,
        setConfigOption: setConfigOptionMock,
        listModels: listModelsMock,
        close: closeMock,
      }),
      runnerFor: () => ({ deliver: deliverMock }),
      mintPigeonId: () => "gse_remote12345",
      ...overrides,
    };
  }

  function makeDeps(overrides: Partial<LaunchReceiverDeps> = {}): LaunchReceiverDeps {
    return {
      storage,
      selfMachineId: "cloudbox",
      launchFrom: ["devbox", "macbook"],
      relaySendEnabled: true,
      gooseLaunch: makeGooseDeps(),
      ack: ackMock,
      statDirectory: statDirMock,
      nowFn: () => now,
      ...overrides,
    };
  }

  describe("happy path", () => {
    it("processes launch item, frames prompt, sets effort medium, marks remote-reachable, settles launched and acks gse_ id", async () => {
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_001",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: null,
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(newSessionMock).toHaveBeenCalledWith("/home/dev/projects/pigeon");
      expect(setConfigOptionMock).toHaveBeenCalledWith("20261130_42", "thinking_effort", "medium");
      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(markRemoteReachableMock).toHaveBeenCalledWith("gse_remote12345", { grant: true });
      expect(deliverMock).toHaveBeenCalledWith(
        "rl:devbox:lnch_001",
        "[Remote launch requested by ses_sender12345 on devbox; report back with swarm_send to ses_sender12345.]\n\necho hello",
      );

      expect(ackMock).toHaveBeenCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_001",
          outcome: "launched",
          session_id: "gse_remote12345",
        },
      ]);

      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_001");
      expect(record).not.toBeNull();
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("launched");
      expect(record?.sessionId).toBe("gse_remote12345");
      expect(record?.reason).toBeNull();
      expect(record?.ackDone).toBe(true);
    });

    it("resamples now after session creation returns for settle and backoff", async () => {
      ackMock.mockResolvedValueOnce(false); // ack fails so next_ack_at is set
      newSessionMock.mockImplementation(async () => {
        now += 15_000; // time advances 15s during session/new
        return "20261130_42";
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
      expect(newSessionMock).not.toHaveBeenCalled();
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
      expect(newSessionMock).not.toHaveBeenCalled();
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

  describe("step 6: gooseLaunch availability", () => {
    it("refuses serve_unavailable when gooseLaunch is undefined", async () => {
      const deps = makeDeps({ gooseLaunch: undefined });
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

  describe("step 8: goose launch outcome mapping", () => {
    it("refuses serve_unavailable when goose preflight fails", async () => {
      reachabilityMock.mockResolvedValue({ kind: "unreachable", cause: "ECONNREFUSED" });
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

    it("applies default-model-cmd hook model (with provider switch) and thinking_effort medium", async () => {
      resolveDefaultModelMock.mockResolvedValue("gpt-5.5");
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_model",
        from: "gse_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "p",
        tag: "goose",
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(resolveDefaultModelMock).toHaveBeenCalledWith("goose");
      expect(setConfigOptionMock).toHaveBeenNthCalledWith(1, "20261130_42", "provider", "openai");
      expect(setConfigOptionMock).toHaveBeenNthCalledWith(2, "20261130_42", "model", "gpt-5.5");
      expect(setConfigOptionMock).toHaveBeenNthCalledWith(3, "20261130_42", "thinking_effort", "medium");
      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "lnch_model", outcome: "launched", session_id: "gse_remote12345" },
      ]);
    });

    it("fails open when hook model or thinking_effort fails and still launches", async () => {
      resolveDefaultModelMock.mockResolvedValue("gemini-4-neon");
      setConfigOptionMock.mockRejectedValue(new Error("unsupported config option"));
      const deps = makeDeps();
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_failopen",
        from: "gse_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "p",
        tag: "goose",
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "lnch_failopen", outcome: "launched", session_id: "gse_remote12345" },
      ]);
    });

    it("refuses swarm_unavailable without prompting when honkd does not enable swarm tools", async () => {
      const deps = makeDeps({
        gooseLaunch: makeGooseDeps({
          createMintClient: () => ({
            connect: connectMock,
            newSession: newSessionMock,
            newSessionWithMeta: vi.fn().mockResolvedValue({
              sessionId: "20261130_99",
              swarmEnabled: false,
              swarmError: "swarm mcp failed to start",
            }),
            setConfigOption: setConfigOptionMock,
            listModels: listModelsMock,
            close: closeMock,
          }),
        }),
      });
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_no_swarm",
        from: "gse_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "p",
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(deliverMock).not.toHaveBeenCalled();
      expect(markRemoteReachableMock).not.toHaveBeenCalled();
      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "lnch_no_swarm", outcome: "refused", reason: "swarm_unavailable" },
      ]);
      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_no_swarm");
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("refused");
      expect(record?.reason).toBe("swarm_unavailable");
    });

    it("reports unconfirmed (no session_id) when session/new times out", async () => {
      newSessionMock.mockImplementation(() => new Promise(() => {}));
      const deps = makeDeps({
        gooseLaunch: makeGooseDeps({ budgets: { createMs: 25 } }),
      });
      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_new_timeout",
        from: "gse_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "p",
        expires_at: now + 60_000,
      };

      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalledWith([
        { kind: "launch", from_machine: "devbox", launch_id: "lnch_new_timeout", outcome: "unconfirmed" },
      ]);
      expect(closeMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("step 3: re-handout of existing rows", () => {
    it("re-handout of settled row acks without calling newSession again", async () => {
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
      expect(newSessionMock).toHaveBeenCalledTimes(1);
      expect(ackMock).toHaveBeenCalledTimes(1);

      // Re-handout
      await processLaunchItems(deps, [item]);
      expect(newSessionMock).toHaveBeenCalledTimes(1); // not called again
      expect(ackMock).toHaveBeenCalledTimes(2);
      expect(ackMock).toHaveBeenLastCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_rehandout",
          outcome: "launched",
          session_id: "gse_remote12345",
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

      expect(newSessionMock).not.toHaveBeenCalled();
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

      expect(newSessionMock).not.toHaveBeenCalled();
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
    it("acks unconfirmed with gse_ session id when prompt delivery fails", async () => {
      deliverMock.mockRejectedValue(new Error("goose deliver timed out"));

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

      expect(ackMock).toHaveBeenCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_timeout",
          outcome: "unconfirmed",
          session_id: "gse_remote12345",
        },
      ]);

      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_timeout");
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("unconfirmed");
      expect(record?.sessionId).toBe("gse_remote12345");

      // Alert should include '(prompt may not have arrived)'
      const alert = storage.alerts.nextDrainable(now);
      expect(alert?.text).toContain("gse_remote12345");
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
          session_id: "gse_remote12345",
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
        "🚀 Remote launch from devbox (ses_sender12345): session gse_remote12345 (goose:20261130_42) in /home/dev/projects/pigeon\necho hello",
      );
    });

    it("applies tag via fake runner and calls onTagged", async () => {
      const runOcTagsMock = vi.fn().mockResolvedValue({ code: 0, stdout: "Tagged", stderr: "" });
      const onTaggedMock = vi.fn();

      const deps = makeDeps({
        runOcTags: () => runOcTagsMock,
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
        expect(runOcTagsMock).toHaveBeenCalledWith(["set", "--", "my-tag", "goose:20261130_42"]);
        expect(onTaggedMock).toHaveBeenCalledWith("gse_remote12345");
      });
    });

    it("nothing awaits the tag (a never-resolving runner does not block processLaunchItems)", async () => {
      const neverResolvingRunner = vi.fn().mockImplementation(() => new Promise(() => {}));

      const deps = makeDeps({
        runOcTags: () => neverResolvingRunner,
      });

      const item = {
        item: "launch",
        from_machine: "devbox",
        launch_id: "lnch_never_resolve",
        from: "ses_sender12345",
        directory: "/home/dev/projects/pigeon",
        prompt: "echo hello",
        tag: "my-tag",
        expires_at: now + 60_000,
      };

      // processLaunchItems should resolve immediately without hanging on the runner
      await processLaunchItems(deps, [item]);

      expect(ackMock).toHaveBeenCalled();
      expect(neverResolvingRunner).toHaveBeenCalled();
    });

    it("calls autoAttach with spawn test seam", async () => {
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
        ["goose:20261130_42"],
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

      expect(newSessionMock).toHaveBeenCalledWith("/home/dev/projects/pigeon");
      expect(deliverMock).toHaveBeenCalledWith(
        "rl:devbox:lnch_gse_001",
        "[Remote launch requested by gse_requester12345 on devbox; report back with swarm_send to gse_requester12345.]\n\necho hello from goose",
      );

      expect(ackMock).toHaveBeenCalledWith([
        {
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_gse_001",
          outcome: "launched",
          session_id: "gse_remote12345",
        },
      ]);

      const record = storage.remoteLaunch.inbound.get("devbox", "lnch_gse_001");
      expect(record).not.toBeNull();
      expect(record?.state).toBe("settled");
      expect(record?.outcome).toBe("launched");
      expect(record?.sessionId).toBe("gse_remote12345");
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

    it("accepts both ses_ and gse_ session_id in ack validation and rejects other prefixes", () => {
      // Valid launched ack with ses_ session_id (rolling deploy compatibility)
      expect(
        isValidLaunchAckItem({
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_ack_1",
          outcome: "launched",
          session_id: "ses_valid12345",
        }),
      ).toBe(true);

      // Valid launched ack with gse_ session_id (Goose receiver)
      expect(
        isValidLaunchAckItem({
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_ack_2",
          outcome: "launched",
          session_id: "gse_valid12345",
        }),
      ).toBe(true);

      // Valid unconfirmed ack with gse_ session_id
      expect(
        isValidLaunchAckItem({
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_ack_3",
          outcome: "unconfirmed",
          session_id: "gse_valid12345",
        }),
      ).toBe(true);

      // Invalid prefix must still be rejected
      expect(
        isValidLaunchAckItem({
          kind: "launch",
          from_machine: "devbox",
          launch_id: "lnch_ack_4",
          outcome: "launched",
          session_id: "bad_invalid12345",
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
