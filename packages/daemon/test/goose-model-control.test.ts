import { describe, it, expect, vi } from "vitest";
import {
  executeGooseModelList,
  executeGooseModelSet,
  type GooseModelClient,
  type GooseModelControlDeps,
} from "../src/goose/model-control.js";
import { GooseProtocolError, type GooseModelListResult } from "../src/goose/acp-client.js";
import type { SessionRecord } from "../src/storage/types.js";

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: "gse_abc12345",
    backendKind: "goose-acp",
    backendSessionId: "goose-native-1",
    backendEndpoint: "ws://127.0.0.1:9999/acp",
    backendAuthToken: "tok-session",
    cwd: "/home/dev/projects/pigeon",
    state: "active",
    createdAt: 1000,
    lastSeen: 1000,
    expiresAt: 100_000,
    ...overrides,
  } as SessionRecord;
}

function makeFakeClient(overrides: Partial<GooseModelClient> = {}): GooseModelClient {
  return {
    isHonk: true,
    connect: vi.fn(async () => {}),
    listModels: vi.fn(async () => ({
      provider: "gcp_vertex_ai",
      current: "gemini-4-neon",
      models: [
        { id: "gemini-4-neon", name: "Neon", source: "file", provider: "gcp_vertex_ai" },
        { id: "claude-opus-5-6", name: "Opus 5.6", source: "file", provider: "gcp_vertex_ai" },
        { id: "gpt-6-astra", name: "Astra", source: "file", provider: "codex_lb" },
      ],
    })),
    setModel: vi.fn(async () => {}),
    setProvider: vi.fn(async () => {}),
    close: vi.fn(),
    ...overrides,
  };
}

function makeDeps(opts: {
  session?: SessionRecord | null;
  client?: GooseModelClient;
  defaultAcpToken?: string;
  holdModel?: GooseModelControlDeps["holdModel"];
  lookupGooseModel?: GooseModelControlDeps["lookupGooseModel"];
  timeoutMs?: number;
} = {}) {
  const replies: string[] = [];
  const client = opts.client ?? makeFakeClient();
  const createClient = vi.fn(() => client);
  const session = opts.session === undefined ? makeSession() : opts.session;
  const deps: GooseModelControlDeps = {
    storage: {
      sessions: {
        get: vi.fn(() => session),
      },
    },
    createClient,
    defaultAcpToken: opts.defaultAcpToken,
    holdModel: opts.holdModel,
    lookupGooseModel: opts.lookupGooseModel,
    reply: vi.fn(async (text: string) => {
      replies.push(text);
    }),
    timeoutMs: opts.timeoutMs,
  };
  return { deps, replies, client, createClient };
}

describe("executeGooseModelList", () => {
  it("groups models by provider, deduplicates ids, shows current model, and closes client", async () => {
    const client = makeFakeClient({
      listModels: vi.fn(async (): Promise<GooseModelListResult> => ({
        provider: "gcp_vertex_ai",
        current: "gemini-4-neon",
        models: [
          { id: "gemini-4-neon", name: "Neon", source: "file", provider: "gcp_vertex_ai" },
          { id: "claude-opus-5-6", name: "Opus", source: "file", provider: "gcp_vertex_ai" },
          { id: "gemini-4-neon", name: "Neon dup", source: "file", provider: "gcp_vertex_ai" },
          { id: "gpt-6-astra", name: "Astra", source: "file", provider: "codex_lb" },
          { id: "local-m", name: "Local", source: "file", provider: null },
        ],
      })),
    });
    const { deps, replies, createClient } = makeDeps({ client });

    await executeGooseModelList("gse_abc12345", deps);

    expect(createClient).toHaveBeenCalledWith("ws://127.0.0.1:9999/acp", "tok-session");
    expect(client.connect).toHaveBeenCalledOnce();
    expect(client.listModels).toHaveBeenCalledWith("goose-native-1", { allProviders: true });
    expect(client.close).toHaveBeenCalledOnce();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toBe(
      [
        "Current model: `gemini-4-neon` (gcp_vertex_ai)",
        "gcp_vertex_ai: `gemini-4-neon`, `claude-opus-5-6`",
        "codex_lb: `gpt-6-astra`",
        "default: `local-m`",
        "Switch with `/model <id>` (takes effect on the next turn).",
      ].join("\n"),
    );
  });

  it("includes warning and empty-models note when returned by honkd", async () => {
    const client = makeFakeClient({
      listModels: vi.fn(async () => ({
        provider: "gcp_vertex_ai",
        current: null,
        models: [],
        warning: "models-file missing",
      })),
    });
    const lookupGooseModel = vi.fn(() => "claude-opus-5-5");
    const { deps, replies } = makeDeps({ client, lookupGooseModel });

    await executeGooseModelList("gse_abc12345", deps);

    expect(lookupGooseModel).toHaveBeenCalledWith("goose-native-1");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("Current model: `claude-opus-5-5` (gcp_vertex_ai)");
    expect(replies[0]).toContain("(No models returned by honkd.)");
    expect(replies[0]).toContain("⚠️ models-file missing");
    expect(replies[0]).toContain("Switch with `/model <id>` (takes effect on the next turn).");
  });

  it("falls back cleanly when client is not honk", async () => {
    const client = makeFakeClient({ isHonk: false });
    const lookupGooseModel = vi.fn(() => "gemini-4-neon");
    const { deps, replies } = makeDeps({ client, lookupGooseModel });

    await executeGooseModelList("gse_abc12345", deps);

    expect(client.listModels).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
    expect(replies).toEqual([
      "Current model: `gemini-4-neon`.\nListing available models requires honkd. Switch with `/model <id>`.",
    ]);
  });

  it("falls back cleanly with unknown model when honkd returns -32601", async () => {
    const client = makeFakeClient({
      listModels: vi.fn(async () => {
        throw new GooseProtocolError(-32601, "method not found");
      }),
    });
    const { deps, replies } = makeDeps({ client });

    await executeGooseModelList("gse_abc12345", deps);

    expect(client.close).toHaveBeenCalledOnce();
    expect(replies).toEqual([
      "Current model: `unknown`.\nListing available models requires honkd. Switch with `/model <id>`.",
    ]);
  });

  it("handles missing session without throwing", async () => {
    const { deps, replies, createClient } = makeDeps({ session: null });
    await executeGooseModelList("gse_missing", deps);
    expect(createClient).not.toHaveBeenCalled();
    expect(replies).toEqual(["Session not found."]);
  });

  it("handles missing backendEndpoint without throwing", async () => {
    const { deps, replies, createClient } = makeDeps({
      session: makeSession({ backendEndpoint: null }),
    });
    await executeGooseModelList("gse_abc12345", deps);
    expect(createClient).not.toHaveBeenCalled();
    expect(replies).toEqual(["Session `gse_abc12345` has no backendEndpoint."]);
  });

  it("handles connect error without throwing and still closes client", async () => {
    const client = makeFakeClient({
      connect: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    });
    const { deps, replies } = makeDeps({ client, defaultAcpToken: "tok-default" });
    deps.storage.sessions.get = vi.fn(() => makeSession({ backendAuthToken: null }));

    await executeGooseModelList("gse_abc12345", deps);

    expect(deps.createClient).toHaveBeenCalledWith("ws://127.0.0.1:9999/acp", "tok-default");
    expect(client.close).toHaveBeenCalledOnce();
    expect(replies).toEqual(["Could not list models: ECONNREFUSED"]);
  });

  it("falls back to sessionId for legacy rows with null backendSessionId", async () => {
    const client = makeFakeClient();
    const { deps } = makeDeps({
      session: makeSession({ backendSessionId: null }),
      client,
    });

    await executeGooseModelList("gse_abc12345", deps);

    expect(client.listModels).toHaveBeenCalledWith("gse_abc12345", { allProviders: true });
  });
});

describe("executeGooseModelSet", () => {
  it("replies with usage for blank model", async () => {
    const { deps, replies, createClient } = makeDeps();
    await executeGooseModelSet("gse_abc12345", "   ", deps);
    expect(createClient).not.toHaveBeenCalled();
    expect(replies).toEqual(["Usage: /model [<session-id>] [<model-id>]"]);
  });

  it("refuses provider/model ids before connecting", async () => {
    const { deps, replies, createClient } = makeDeps();
    await executeGooseModelSet("gse_abc12345", "anthropic/claude-opus-5-6", deps);
    expect(createClient).not.toHaveBeenCalled();
    expect(replies).toEqual([
      "Could not switch model: `anthropic/claude-opus-5-6` looks like a provider/model id. Goose takes a bare model id such as `gemini-4-neon` or `claude-opus-5-6`. Run `/model` to list available ids.",
    ]);
  });

  it("handles missing session and missing backendEndpoint", async () => {
    const a = makeDeps({ session: null });
    await executeGooseModelSet("gse_missing", "gemini-4-neon", a.deps);
    expect(a.replies).toEqual(["Session not found."]);
    expect(a.createClient).not.toHaveBeenCalled();

    const b = makeDeps({ session: makeSession({ backendEndpoint: null }) });
    await executeGooseModelSet("gse_abc12345", "gemini-4-neon", b.deps);
    expect(b.replies).toEqual(["Session `gse_abc12345` has no backendEndpoint."]);
    expect(b.createClient).not.toHaveBeenCalled();
  });

  it("refuses unknown model not in honkd model list without calling setModel or holdModel", async () => {
    const client = makeFakeClient();
    const holdModel = vi.fn(async () => "pinned: the fleet model switch will not move it");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "no-such-model", deps);

    expect(client.setProvider).not.toHaveBeenCalled();
    expect(client.setModel).not.toHaveBeenCalled();
    expect(holdModel).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
    expect(replies).toEqual([
      "Unknown model `no-such-model` (not in honkd's model list). Session stays on `gemini-4-neon`. Run `/model` to list available ids.",
    ]);
  });

  it("performs same-provider switch, verifies, pins, and replies with unpin command", async () => {
    const listModels = vi
      .fn<GooseModelClient["listModels"]>()
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "gemini-4-neon",
        models: [
          { id: "gemini-4-neon", name: "Neon", source: "file", provider: "gcp_vertex_ai" },
          { id: "claude-opus-5-6", name: "Opus", source: "file", provider: "gcp_vertex_ai" },
        ],
      })
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "claude-opus-5-6",
        models: [],
      });
    const client = makeFakeClient({ listModels });
    const holdModel = vi.fn(async () => "pinned: the fleet model switch will not move it");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "  claude-opus-5-6  ", deps);

    expect(client.setProvider).not.toHaveBeenCalled();
    expect(client.setModel).toHaveBeenCalledWith("goose-native-1", "claude-opus-5-6");
    expect(listModels).toHaveBeenNthCalledWith(1, "goose-native-1", { allProviders: true });
    expect(listModels).toHaveBeenNthCalledWith(2, "goose-native-1", { allProviders: false });
    expect(holdModel).toHaveBeenCalledWith("goose:goose-native-1", "claude-opus-5-6");
    expect(client.close).toHaveBeenCalledOnce();
    expect(replies).toEqual([
      [
        "Switched model: `gemini-4-neon` → `claude-opus-5-6` (takes effect on the next turn).",
        "Pinned against the fleet model switch (undo: `model-switch unpin goose:goose-native-1`).",
      ].join("\n"),
    ]);
  });

  it("reports already-on model when switching to the current model", async () => {
    const listModels = vi.fn<GooseModelClient["listModels"]>().mockResolvedValue({
      provider: "gcp_vertex_ai",
      current: "gemini-4-neon",
      models: [{ id: "gemini-4-neon", name: "Neon", source: "file", provider: "gcp_vertex_ai" }],
    });
    const client = makeFakeClient({ listModels });
    const holdModel = vi.fn(async () => null);
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "gemini-4-neon", deps);

    expect(client.setModel).toHaveBeenCalledWith("goose-native-1", "gemini-4-neon");
    expect(replies).toEqual([
      "Model is already `gemini-4-neon` (takes effect on the next turn).",
    ]);
  });

  it("switches provider before model for cross-provider switch and handles null holdModel", async () => {
    const order: string[] = [];
    const listModels = vi
      .fn<GooseModelClient["listModels"]>()
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "gemini-4-neon",
        models: [
          { id: "gemini-4-neon", name: "Neon", source: "file", provider: "gcp_vertex_ai" },
          { id: "gpt-6-astra", name: "Astra", source: "file", provider: "codex_lb" },
        ],
      })
      .mockResolvedValueOnce({
        provider: "codex_lb",
        current: "gpt-6-astra",
        models: [],
      });
    const client = makeFakeClient({
      listModels,
      setProvider: vi.fn(async (_sid: string, prov: string) => {
        order.push(`provider:${prov}`);
      }),
      setModel: vi.fn(async (_sid: string, model: string) => {
        order.push(`model:${model}`);
      }),
    });
    const holdModel = vi.fn(async () => null);
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "gpt-6-astra", deps);

    expect(order).toEqual(["provider:codex_lb", "model:gpt-6-astra"]);
    expect(holdModel).toHaveBeenCalledWith("goose:goose-native-1", "gpt-6-astra");
    expect(replies).toEqual([
      "Switched model: `gemini-4-neon` → `gpt-6-astra` (takes effect on the next turn).",
    ]);
  });

  it("prefers entry matching current provider when duplicate ids exist across providers", async () => {
    const listModels = vi
      .fn<GooseModelClient["listModels"]>()
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "gemini-4-neon",
        models: [
          { id: "claude-opus-5-6", name: "Opus alt", source: "file", provider: "other_provider" },
          { id: "claude-opus-5-6", name: "Opus cur", source: "file", provider: "gcp_vertex_ai" },
        ],
      })
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "claude-opus-5-6",
        models: [],
      });
    const client = makeFakeClient({ listModels });
    const { deps } = makeDeps({ client });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(client.setProvider).not.toHaveBeenCalled();
    expect(client.setModel).toHaveBeenCalledWith("goose-native-1", "claude-opus-5-6");
  });

function makeStatefulCrossProviderClient(opts: {
  initialProvider?: string;
  initialModel?: string;
  failSetModel?: (model: string, provider: string) => Error | undefined;
  failSetProvider?: (provider: string, callIndex: number) => Error | undefined;
  failListModels?: (callIndex: number, allProviders?: boolean) => Error | undefined;
} = {}) {
  let provider = opts.initialProvider ?? "gcp_vertex_ai";
  let current = opts.initialModel ?? "gemini-4-neon";
  let providerCalls = 0;
  let listCalls = 0;
  const order: string[] = [];

  const client: GooseModelClient = {
    isHonk: true,
    connect: vi.fn(async () => {}),
    listModels: vi.fn(async (_sid: string, callOpts?: { allProviders?: boolean }) => {
      const idx = ++listCalls;
      const err = opts.failListModels?.(idx, callOpts?.allProviders);
      if (err) throw err;
      return {
        provider,
        current,
        models: [
          { id: "gemini-4-neon", name: "Neon", source: "file", provider: "gcp_vertex_ai" },
          { id: "claude-opus-5-6", name: "Opus 5.6", source: "file", provider: "gcp_vertex_ai" },
          { id: "gpt-6-astra", name: "Astra", source: "file", provider: "codex_lb" },
        ],
      };
    }),
    setProvider: vi.fn(async (_sid: string, nextProvider: string) => {
      const idx = ++providerCalls;
      order.push(`provider:${nextProvider}`);
      const err = opts.failSetProvider?.(nextProvider, idx);
      if (err) throw err;
      provider = nextProvider;
      current = `${nextProvider}-default`;
    }),
    setModel: vi.fn(async (_sid: string, nextModel: string) => {
      order.push(`model:${nextModel}`);
      const err = opts.failSetModel?.(nextModel, provider);
      if (err) throw err;
      current = nextModel;
    }),
    close: vi.fn(),
  };

  return {
    client,
    order,
    getState: () => ({ provider, current }),
  };
}

  it("rolls back both provider and model and verifies when cross-provider setModel fails", async () => {
    const { client, order, getState } = makeStatefulCrossProviderClient({
      failSetModel: (model) => (model === "gpt-6-astra" ? new GooseProtocolError(-32602, "bad model") : undefined),
    });
    const holdModel = vi.fn(async () => "pinned: ok");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "gpt-6-astra", deps);

    expect(order).toEqual([
      "provider:codex_lb",
      "model:gpt-6-astra",
      "provider:gcp_vertex_ai",
      "model:gemini-4-neon",
    ]);
    expect(client.listModels).toHaveBeenNthCalledWith(2, "goose-native-1", { allProviders: false });
    expect(getState()).toEqual({ provider: "gcp_vertex_ai", current: "gemini-4-neon" });
    expect(holdModel).not.toHaveBeenCalled();
    expect(replies).toEqual([
      "Could not switch model to `gpt-6-astra`: bad model. Restored `gemini-4-neon`.",
    ]);
  });

  it("reports actual model when rollback restore of prevModel fails and verify shows provider default", async () => {
    const { client, order } = makeStatefulCrossProviderClient({
      failSetModel: (model) => {
        if (model === "gpt-6-astra") return new GooseProtocolError(-32602, "bad model");
        if (model === "gemini-4-neon") return new Error("restore model failed");
        return undefined;
      },
    });
    const { deps, replies } = makeDeps({ client });

    await executeGooseModelSet("gse_abc12345", "gpt-6-astra", deps);

    expect(order).toEqual([
      "provider:codex_lb",
      "model:gpt-6-astra",
      "provider:gcp_vertex_ai",
      "model:gemini-4-neon",
    ]);
    expect(replies[0]).not.toContain("Session stays on `gemini-4-neon`");
    expect(replies).toEqual([
      "Could not switch model to `gpt-6-astra`: bad model. ⚠️ Session is now on `gcp_vertex_ai-default` (gcp_vertex_ai), not `gemini-4-neon`.",
    ]);
  });

  it("reports actual model when restoring provider fails and verify shows new provider default", async () => {
    const { client } = makeStatefulCrossProviderClient({
      failSetProvider: (_prov, idx) => (idx === 2 ? new Error("restore failed") : undefined),
      failSetModel: () => new Error("bad model"),
    });
    const { deps, replies } = makeDeps({ client });

    await executeGooseModelSet("gse_abc12345", "gpt-6-astra", deps);

    expect(replies[0]).not.toContain("Session stays on `gemini-4-neon`");
    expect(replies).toEqual([
      "Could not switch model to `gpt-6-astra`: bad model. ⚠️ Session is now on `codex_lb-default` (codex_lb), not `gemini-4-neon`.",
    ]);
  });

  it("reports rollback unconfirmed when both restore and verify fail", async () => {
    const { client } = makeStatefulCrossProviderClient({
      failSetProvider: (_prov, idx) => (idx === 2 ? new Error("restore failed") : undefined),
      failSetModel: () => new Error("bad model"),
      failListModels: (idx) => (idx === 2 ? new Error("verify down") : undefined),
    });
    const { deps, replies } = makeDeps({ client });

    await executeGooseModelSet("gse_abc12345", "gpt-6-astra", deps);

    expect(replies[0]).not.toContain("Session stays on `gemini-4-neon`");
    expect(replies).toEqual([
      "Could not switch model to `gpt-6-astra`: bad model. ⚠️ Rollback could not be confirmed (restore failed); run `/model` to check the session's current model.",
    ]);
  });

  it("reports mid-turn busy error (-32002) with object data cleanly without [object Object]", async () => {
    const client = makeFakeClient({
      setModel: vi.fn(async () => {
        throw new GooseProtocolError(-32002, "session is busy; try after this turn", {
          honk: "busy",
        });
      }),
    });
    const holdModel = vi.fn(async () => "pinned: ok");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(holdModel).not.toHaveBeenCalled();
    expect(replies[0]).not.toContain("[object Object]");
    expect(replies[0]).not.toContain('{"honk":"busy"}');
    expect(replies).toEqual([
      "Could not switch model to `claude-opus-5-6`: a turn is currently running (session is busy; try after this turn). Session stays on `gemini-4-neon`.",
    ]);
  });

  it("does not misclassify -32002 Session not found as a running turn", async () => {
    const client = makeFakeClient({
      setModel: vi.fn(async () => {
        throw new GooseProtocolError(-32002, "Session not found");
      }),
    });
    const holdModel = vi.fn(async () => "pinned: ok");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(holdModel).not.toHaveBeenCalled();
    expect(replies[0]).not.toContain("a turn is currently running");
    expect(replies).toEqual([
      "Could not switch model to `claude-opus-5-6`: Session not found. Session stays on `gemini-4-neon`.",
    ]);
  });

  it("reports mid-turn busy error (-32002) on setProvider clearly without calling setModel or pinning", async () => {
    const client = makeFakeClient({
      setProvider: vi.fn(async () => {
        throw new GooseProtocolError(-32002, "session is busy; try after this turn", {
          honk: "busy",
        });
      }),
    });
    const holdModel = vi.fn(async () => "pinned: ok");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "gpt-6-astra", deps);

    expect(client.setModel).not.toHaveBeenCalled();
    expect(holdModel).not.toHaveBeenCalled();
    expect(replies[0]).not.toContain("[object Object]");
    expect(replies).toEqual([
      "Could not switch model to `gpt-6-astra`: a turn is currently running (session is busy; try after this turn). Session stays on `gemini-4-neon`.",
    ]);
  });

  it("reports explicit setProvider RPC refusal as staying on prevModel", async () => {
    const client = makeFakeClient({
      setProvider: vi.fn(async () => {
        throw new GooseProtocolError(-32602, "provider auth missing");
      }),
    });
    const holdModel = vi.fn(async () => "pinned: ok");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "gpt-6-astra", deps);

    expect(client.setModel).not.toHaveBeenCalled();
    expect(holdModel).not.toHaveBeenCalled();
    expect(replies).toEqual([
      "Could not switch provider to `codex_lb` for `gpt-6-astra`: provider auth missing. Session stays on `gemini-4-neon`.",
    ]);
  });

  it("does not claim Session stays on prevModel when setProvider times out", async () => {
    const client = makeFakeClient({
      setProvider: vi.fn(() => new Promise<void>(() => {})),
    });
    const holdModel = vi.fn(async () => "pinned: ok");
    const { deps, replies } = makeDeps({ client, holdModel, timeoutMs: 25 });

    await executeGooseModelSet("gse_abc12345", "gpt-6-astra", deps);

    expect(client.setModel).not.toHaveBeenCalled();
    expect(holdModel).not.toHaveBeenCalled();
    expect(replies[0]).not.toContain("Session stays on `gemini-4-neon`");
    expect(replies[0]).toContain("Could not switch provider to `codex_lb` for `gpt-6-astra`");
    expect(replies[0]).toContain("Could not confirm whether the provider changed; run `/model` to check.");
  });

  it("does not claim Session stays on prevModel when same-provider setModel times out", async () => {
    const client = makeFakeClient({
      setModel: vi.fn(() => new Promise<void>(() => {})),
    });
    const holdModel = vi.fn(async () => "pinned: ok");
    const { deps, replies } = makeDeps({ client, holdModel, timeoutMs: 25 });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(holdModel).not.toHaveBeenCalled();
    expect(replies[0]).not.toContain("Session stays on `gemini-4-neon`");
    expect(replies[0]).toContain("Could not switch model to `claude-opus-5-6`");
    expect(replies[0]).toContain("Could not confirm whether the model changed; run `/model` to check.");
  });

  it("reports busy cross-provider setModel with rollback verification", async () => {
    const { client, order } = makeStatefulCrossProviderClient({
      failSetModel: (model) =>
        model === "gpt-6-astra"
          ? new GooseProtocolError(-32002, "session is busy; try after this turn", { honk: "busy" })
          : undefined,
    });
    const { deps, replies } = makeDeps({ client });

    await executeGooseModelSet("gse_abc12345", "gpt-6-astra", deps);

    expect(order).toEqual([
      "provider:codex_lb",
      "model:gpt-6-astra",
      "provider:gcp_vertex_ai",
      "model:gemini-4-neon",
    ]);
    expect(replies).toEqual([
      "Could not switch model to `gpt-6-astra`: a turn is currently running (session is busy; try after this turn). Restored `gemini-4-neon`.",
    ]);
  });

  it("does not claim Session stays on prevModel when setProvider rejects with transport error", async () => {
    const client = makeFakeClient({
      setProvider: vi.fn(async () => {
        throw new Error("provider auth missing");
      }),
    });
    const holdModel = vi.fn(async () => "pinned: ok");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "gpt-6-astra", deps);

    expect(client.setModel).not.toHaveBeenCalled();
    expect(holdModel).not.toHaveBeenCalled();
    expect(replies[0]).not.toContain("Session stays on `gemini-4-neon`");
    expect(replies).toEqual([
      "Could not switch provider to `codex_lb` for `gpt-6-astra`: provider auth missing. Could not confirm whether the provider changed; run `/model` to check.",
    ]);
  });

  it("fails loudly and does not pin on post-set verification mismatch", async () => {
    const listModels = vi
      .fn<GooseModelClient["listModels"]>()
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "gemini-4-neon",
        models: [
          { id: "gemini-4-neon", name: "Neon", source: "file", provider: "gcp_vertex_ai" },
          { id: "claude-opus-5-6", name: "Opus", source: "file", provider: "gcp_vertex_ai" },
        ],
      })
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "gemini-4-neon",
        models: [],
      });
    const client = makeFakeClient({ listModels });
    const holdModel = vi.fn(async () => "pinned: ok");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(holdModel).not.toHaveBeenCalled();
    expect(replies).toEqual([
      "⚠️ Model switch to `claude-opus-5-6` did not take: honkd still reports `gemini-4-neon`. Not pinned.",
    ]);
  });

  it("warns loudly when post-set verification call throws, still pins and reports switch", async () => {
    const listModels = vi
      .fn<GooseModelClient["listModels"]>()
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "gemini-4-neon",
        models: [
          { id: "claude-opus-5-6", name: "Opus", source: "file", provider: "gcp_vertex_ai" },
        ],
      })
      .mockRejectedValueOnce(new Error("verify boom"));
    const client = makeFakeClient({ listModels });
    const holdModel = vi.fn(async () => "pinned: the fleet model switch will not move it");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(holdModel).toHaveBeenCalledWith("goose:goose-native-1", "claude-opus-5-6");
    expect(replies).toEqual([
      [
        "Switched model: `gemini-4-neon` → `claude-opus-5-6` (takes effect on the next turn).",
        "⚠️ Could not re-verify model after setting: verify boom",
        "Pinned against the fleet model switch (undo: `model-switch unpin goose:goose-native-1`).",
      ].join("\n"),
    ]);
  });

  it("reports pin warning string verbatim when holdModel returns a warning", async () => {
    const listModels = vi
      .fn<GooseModelClient["listModels"]>()
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "gemini-4-neon",
        models: [
          { id: "claude-opus-5-6", name: "Opus", source: "file", provider: "gcp_vertex_ai" },
        ],
      })
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "claude-opus-5-6",
        models: [],
      });
    const client = makeFakeClient({ listModels });
    const warnMsg = "⚠️ not pinned (model-switch pin: lock timeout); the fleet model switch may move it";
    const holdModel = vi.fn(async () => warnMsg);
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(replies).toEqual([
      [
        "Switched model: `gemini-4-neon` → `claude-opus-5-6` (takes effect on the next turn).",
        warnMsg,
      ].join("\n"),
    ]);
  });

  it("reports pin error loudly when holdModel throws", async () => {
    const listModels = vi
      .fn<GooseModelClient["listModels"]>()
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "gemini-4-neon",
        models: [
          { id: "claude-opus-5-6", name: "Opus", source: "file", provider: "gcp_vertex_ai" },
        ],
      })
      .mockResolvedValueOnce({
        provider: "gcp_vertex_ai",
        current: "claude-opus-5-6",
        models: [],
      });
    const client = makeFakeClient({ listModels });
    const holdModel = vi.fn(async () => {
      throw new Error("spawn ENOENT");
    });
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(replies).toEqual([
      [
        "Switched model: `gemini-4-neon` → `claude-opus-5-6` (takes effect on the next turn).",
        "⚠️ not pinned (model-switch pin: spawn ENOENT); the fleet model switch may move it",
      ].join("\n"),
    ]);
  });

  it("falls back to direct setModel and pins on non-honk client", async () => {
    const client = makeFakeClient({ isHonk: false });
    const holdModel = vi.fn(async () => "pinned: the fleet model switch will not move it");
    const lookupGooseModel = vi.fn(() => "gemini-4-neon");
    const { deps, replies } = makeDeps({ client, holdModel, lookupGooseModel });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(client.listModels).not.toHaveBeenCalled();
    expect(client.setModel).toHaveBeenCalledWith("goose-native-1", "claude-opus-5-6");
    expect(holdModel).toHaveBeenCalledWith("goose:goose-native-1", "claude-opus-5-6");
    expect(replies).toEqual([
      [
        "Switched model: `gemini-4-neon` → `claude-opus-5-6` (takes effect on the next turn).",
        "Pinned against the fleet model switch (undo: `model-switch unpin goose:goose-native-1`).",
      ].join("\n"),
    ]);
  });

  it("falls back to direct setModel and pins when honkd returns -32601", async () => {
    const client = makeFakeClient({
      listModels: vi.fn(async () => {
        throw new GooseProtocolError(-32601, "method not found");
      }),
    });
    const holdModel = vi.fn(async () => "pinned: the fleet model switch will not move it");
    const { deps, replies } = makeDeps({ client, holdModel });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(client.listModels).toHaveBeenCalledOnce();
    expect(client.setModel).toHaveBeenCalledWith("goose-native-1", "claude-opus-5-6");
    expect(holdModel).toHaveBeenCalledWith("goose:goose-native-1", "claude-opus-5-6");
    expect(replies).toEqual([
      [
        "Switched model to `claude-opus-5-6` (takes effect on the next turn).",
        "Pinned against the fleet model switch (undo: `model-switch unpin goose:goose-native-1`).",
      ].join("\n"),
    ]);
  });

  it("catches unexpected connect error without throwing and closes client", async () => {
    const client = makeFakeClient({
      connect: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    const { deps, replies } = makeDeps({ client });

    await executeGooseModelSet("gse_abc12345", "claude-opus-5-6", deps);

    expect(client.close).toHaveBeenCalledOnce();
    expect(replies).toEqual(["Could not switch model to `claude-opus-5-6`: boom"]);
  });
});
