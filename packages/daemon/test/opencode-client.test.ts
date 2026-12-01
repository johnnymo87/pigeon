import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { OpencodeClient, OpencodeHttpError } from "../src/opencode-client";
import { invalidateServeAuthHeader } from "../src/serve-auth";
import { openStorageDb } from "../src/storage/database";
import { hashPrompt } from "../src/hash-prompt";

describe("OpencodeClient", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Unconditional: a test that throws before its own useRealTimers() would
    // otherwise leak fake timers into every subsequent test in this file.
    vi.useRealTimers();
  });

  describe("healthCheck", () => {
    it("returns true when GET /global/health responds with 200", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const result = await client.healthCheck();

      expect(result).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/global/health",
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("returns false when fetch throws a network error", async () => {
      fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const result = await client.healthCheck();

      expect(result).toBe(false);
    });

    it("returns false when response is non-200", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const result = await client.healthCheck();

      expect(result).toBe(false);
    });
  });

  describe("createSession", () => {
    it("sends POST to /session with x-opencode-directory header and returns parsed id", async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: "sess-abc" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const result = await client.createSession("/home/user/project");

      expect(result).toEqual({ id: "sess-abc" });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/session",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "x-opencode-directory": "/home/user/project",
          }),
        }),
      );
    });

    it("throws when response is non-OK", async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "bad" }), {
        status: 400,
      }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await expect(client.createSession("/home/user/project")).rejects.toThrow();
    });
  });

  describe("sendPrompt", () => {
    it("sends POST to /session/:id/prompt_async with directory header and text body", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.sendPrompt("sess-abc", "/home/user/project", "Hello, world!");

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/session/sess-abc/prompt_async",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "x-opencode-directory": "/home/user/project",
          }),
          body: JSON.stringify({ parts: [{ type: "text", text: "Hello, world!" }] }),
        }),
      );
    });

    it("sends a provider/model split at the first slash when given a model", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
      const client = new OpencodeClient({ baseUrl: "http://localhost:4320", fetchFn: fetchMock as unknown as typeof fetch });

      await client.sendPrompt("sess-abc", "/p", "Hi", { model: "google-vertex-anthropic/claude-opus-5-5@default" });

      const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
      expect(body.model).toEqual({ providerID: "google-vertex-anthropic", modelID: "claude-opus-5-5@default" });
    });

    it("throws when response is non-OK", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 500, statusText: "Internal Server Error" }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await expect(client.sendPrompt("sess-abc", "/home/user/project", "Hello")).rejects.toThrow(
        "sendPrompt failed: 500 Internal Server Error",
      );
    });

    // pigeon-h21. A serve that ACCEPTS the connection but never responds used to
    // leave this promise pending forever. The SwarmArbiter is at-most-one-in-flight
    // per target and releases the slot in a `.finally()` (swarm/arbiter.ts:76-77),
    // so a promise that never settles wedges ALL swarm delivery to that session --
    // with no rejection to retry on and no failure to observe.
    it("aborts and rejects when the serve accepts but never responds", async () => {
      vi.useFakeTimers();

      // Mimic real fetch: stay pending until the caller's AbortSignal fires.
      // A stub that ignores the signal would hang here rather than fail, which is
      // the point -- this test can only pass if sendPrompt actually wires one up.
      const hangingFetch = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("The operation was aborted.", "AbortError"));
            });
          }),
      );

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: hangingFetch as unknown as typeof fetch,
        requestTimeoutMs: 30_000,
      });

      const pending = client.sendPrompt("sess-abc", "/home/user/project", "Hello");
      // Assert rejection before advancing, so an unhandled rejection can't escape.
      const assertion = expect(pending).rejects.toThrow(/timed out after 30000ms/);

      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;

    });

    it("passes an AbortSignal to fetch and clears the timer on success", async () => {
      vi.useFakeTimers();
      const clearSpy = vi.spyOn(globalThis, "clearTimeout");
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
        requestTimeoutMs: 30_000,
      });

      await client.sendPrompt("sess-abc", "/home/user/project", "Hello");

      // Without this the abort would be unobservable to a stub that ignores signals.
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/session/sess-abc/prompt_async",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      // A leaked timer would keep the daemon's event loop referenced per send.
      expect(clearSpy).toHaveBeenCalled();

    });

    it("records the prompt before the request is issued", async () => {
      const db = openStorageDb(":memory:");
      let recordedAtCallTime = false;
      fetchMock.mockImplementationOnce(async () => {
        recordedAtCallTime = db.injectedPrompts.has("sess-abc", hashPrompt("Hello, world!"));
        throw new Error("timeout");
      });

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
        injectedPrompts: db.injectedPrompts,
      });

      await client.sendPrompt("sess-abc", "/home/user/project", "Hello, world!").catch(() => {});

      expect(recordedAtCallTime).toBe(true);
      expect(db.injectedPrompts.has("sess-abc", hashPrompt("Hello, world!"))).toBe(true);
    });
  });

  describe("setSessionTitle", () => {
    it("sends PATCH to /session/:id with directory header and title body", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.setSessionTitle("sess-abc", "/home/user/project", "New Session Title");

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/session/sess-abc",
        expect.objectContaining({
          method: "PATCH",
          headers: expect.objectContaining({
            "x-opencode-directory": "/home/user/project",
            "Content-Type": "application/json",
          }),
          body: JSON.stringify({ title: "New Session Title" }),
        }),
      );
    });

    it("throws OpencodeHttpError when response is non-OK", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 500, statusText: "Internal Server Error" }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await expect(client.setSessionTitle("sess-abc", "/home/user/project", "New Title")).rejects.toThrow(
        OpencodeHttpError,
      );
    });
  });

  describe("deleteSession", () => {
    it("sends DELETE to /session/:id and resolves on success", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.deleteSession("sess-abc");

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/session/sess-abc",
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    it("throws when response is non-OK", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404, statusText: "Not Found" }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await expect(client.deleteSession("sess-abc")).rejects.toThrow(
        "deleteSession failed: 404 Not Found",
      );
    });

    it("throws an OpencodeHttpError carrying the status, so /kill can tell a gone session (404)", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404, statusText: "Not Found" }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const err = await client.deleteSession("sess-abc").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpencodeHttpError);
      expect((err as OpencodeHttpError).status).toBe(404);
    });
  });

  describe("abortSession", () => {
    it("sends POST to /session/:id/abort and resolves on success", async () => {
      fetchMock.mockResolvedValueOnce(new Response("true", { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.abortSession("sess-abc");

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/session/sess-abc/abort",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("throws when response is non-OK", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404, statusText: "Not Found" }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await expect(client.abortSession("sess-abc")).rejects.toThrow(
        "abortSession failed: 404 Not Found",
      );
    });
  });

  // pigeon-hfsj: the bounded read the watchdog pages with.
  describe("getSessionMessagesPage", () => {
    const client = () =>
      new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

    it("sends limit (and before, encoded) and returns the page plus X-Next-Cursor", async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([{ a: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json", "X-Next-Cursor": "eyJ+/=" },
      }));

      const result = await client().getSessionMessagesPage("sess-abc", { limit: 50, before: "c+/=" });

      expect(result).toEqual({ messages: [{ a: 1 }], nextCursor: "eyJ+/=" });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/session/sess-abc/message?limit=50&before=c%2B%2F%3D",
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("returns nextCursor null on the oldest page, and omits before on the first", async () => {
      fetchMock.mockResolvedValueOnce(new Response("[]", { status: 200 }));

      const result = await client().getSessionMessagesPage("sess-abc", { limit: 50 });

      expect(result).toEqual({ messages: [], nextCursor: null });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/session/sess-abc/message?limit=50",
        expect.anything(),
      );
    });

    it("keeps getSessionMessages' error text, which callers parse for the status", async () => {
      fetchMock.mockResolvedValueOnce(new Response("session not found", { status: 404 }));

      await expect(client().getSessionMessagesPage("sess-abc", { limit: 50 })).rejects.toThrow(
        "getSessionMessages failed (404): session not found",
      );
    });
  });

  // pigeon-wfj1. The h21 timeout bounded only the HEADER phase: the abort was
  // disarmed in a `finally` the instant the fetch promise resolved, and every
  // caller then read the body unbounded. A serve that accepts the connection,
  // returns 200 headers, and then stalls mid-body left `res.json()` pending
  // with nothing to reject on -- the exact never-settling promise h21 exists to
  // prevent, one phase later. Verified against real Node 22 fetch, not just
  // these stubs: headers landed in 15ms and the body read was still pending
  // minutes later (see the PR description for the undici bodyTimeout nuance).
  describe("request deadline covers the response BODY, not just the headers", () => {
    /** Headers resolve immediately; the body never settles. */
    const stalledBody = (status: number): Response =>
      ({
        ok: status >= 200 && status < 300,
        status,
        statusText: "OK",
        headers: new Headers(),
        json: () => new Promise<never>(() => {}),
        text: () => new Promise<never>(() => {}),
      }) as unknown as Response;

    it("rejects when the body never arrives on a 200", async () => {
      vi.useFakeTimers();
      fetchMock.mockResolvedValueOnce(stalledBody(200));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
        requestTimeoutMs: 30_000,
      });

      const pending = client.getSessionMessagesPage("sess-abc", { limit: 50 });
      const assertion = expect(pending).rejects.toThrow(/timed out after 30000ms/);
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    });

    // The ERROR body is read too (`await res.text()` before throwing), and it is
    // just as unbounded. Easy to miss precisely because it is on the sad path.
    it("rejects when the error body never arrives on a non-ok response", async () => {
      vi.useFakeTimers();
      fetchMock.mockResolvedValueOnce(stalledBody(500));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
        requestTimeoutMs: 30_000,
      });

      const pending = client.getSessionMessagesPage("sess-abc", { limit: 50 });
      const assertion = expect(pending).rejects.toThrow(/timed out after 30000ms/);
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    });

    // MISCLASSIFICATION GUARD. DeliveryWatchdog.extractStatus() recovers a status
    // by matching /\((\d+)\)/ against the message, and a status of 404 drives a
    // TERMINAL state. If a body-phase timeout ever produced a message containing
    // a parenthesised number, a hung serve would be recorded as "session gone".
    // Assert the shape directly rather than trusting that it happens to hold.
    it("produces a timeout message with no parenthesised digits to misread as a status", async () => {
      vi.useFakeTimers();
      fetchMock.mockResolvedValueOnce(stalledBody(200));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
        requestTimeoutMs: 30_000,
      });

      const pending = client.getSessionMessagesPage("sess-abc", { limit: 50 }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      const err = (await pending) as Error;

      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe("RequestTimeoutError");
      expect(err.message).not.toMatch(/\(\d+\)/);
    });

    // A body read that fails for a NON-timeout reason must pass through
    // untouched. Wrapping it would rewrite `getSessionMessages failed (404)`
    // and silently disable the 404-terminal path in the watchdog.
    it("does not rewrite a genuine non-ok error into a timeout", async () => {
      fetchMock.mockResolvedValueOnce(new Response("gone", { status: 404 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
        requestTimeoutMs: 30_000,
      });

      await expect(client.getSessionMessagesPage("sess-abc", { limit: 50 })).rejects.toThrow(
        "getSessionMessages failed (404): gone",
      );
    });

    // REAL undici does not merely hang a body read when the signal aborts -- it
    // REJECTS it with AbortError, which then races the deadline's own rejection.
    //
    // WHICH ONE WINS DEPENDS ON MICROTASK COUNT, so it must not be relied on.
    // Every `consume` in this file is an `async` function, and that internal hop
    // happens to let the deadline's rejection land first. A `consume` that
    // returns the body promise DIRECTLY -- which the signature allows, and which
    // is the obvious way to write a future one-liner -- has no hop, and then the
    // AbortError wins. Without the abort->timeout conversion in `withDeadline`
    // the caller then gets a bare "The operation was aborted."
    //
    // That is not cosmetic: RequestTimeoutError is what keeps a hung serve out
    // of the health verdict and off the watchdog's 404-terminal path. This test
    // drives the private `request` on purpose, because it is the only way to
    // exercise the no-hop shape -- and without it the conversion is DEAD CODE
    // that merely looks protective.
    it("reports a timeout even when the abort rejection wins the race (no-hop consume)", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) =>
        Promise.resolve({
          ok: true,
          status: 200,
          statusText: "OK",
          json: () =>
            new Promise<never>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(new DOMException("The operation was aborted.", "AbortError"));
              });
            }),
        } as unknown as Response),
      );

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
        requestTimeoutMs: 30_000,
      });

      const request = (
        client as unknown as {
          request: (
            url: string,
            init: RequestInit,
            consume: (res: Response) => unknown,
          ) => Promise<unknown>;
        }
      ).request.bind(client);

      // No `async`, no `await`: the body promise IS the consume result.
      const pending = request("http://localhost:4320/x", { method: "GET" }, (res) =>
        res.json(),
      ).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      const err = (await pending) as Error;

      expect(err.name).toBe("RequestTimeoutError");
      expect(err.message).toMatch(/timed out after 30000ms/);
    });

    // `onOutcome` is documented "fires once per request", and it feeds the
    // shadow serve-health tally. A hung-body request could contribute BOTH a
    // success (status observed when the headers landed) and a timeout (observed
    // when the body aborted) -- one request, two observations. Neither counts
    // toward the verdict, so nothing broke visibly; the tally was quietly wrong.
    //
    // Uses the no-hop consume for the same reason as the test above: with an
    // `async` consume the deadline's rejection wins and the second observation
    // never happens, so a test written that way passes no matter what the code
    // does. It is the shape, not the assertion, that does the detecting here.
    it("observes a hung-body request exactly once", async () => {
      vi.useFakeTimers();
      const onOutcome = vi.fn();
      fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) =>
        Promise.resolve({
          ok: true,
          status: 200,
          statusText: "OK",
          json: () =>
            new Promise<never>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(new DOMException("The operation was aborted.", "AbortError"));
              });
            }),
        } as unknown as Response),
      );

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
        requestTimeoutMs: 30_000,
        onOutcome,
      });

      const request = (
        client as unknown as {
          request: (
            url: string,
            init: RequestInit,
            consume: (res: Response) => unknown,
          ) => Promise<unknown>;
        }
      ).request.bind(client);

      const pending = request("http://localhost:4320/x", { method: "GET" }, (res) =>
        res.json(),
      ).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      await pending;

      expect(onOutcome).toHaveBeenCalledTimes(1);
    });

    // The deadline must cover the body for EVERY method, not just the one that
    // motivated the bead -- otherwise the next caller re-opens the hole.
    it("bounds the body read on getSession too", async () => {
      vi.useFakeTimers();
      fetchMock.mockResolvedValueOnce(stalledBody(200));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
        requestTimeoutMs: 30_000,
      });

      const pending = client.getSession("sess-abc");
      const assertion = expect(pending).rejects.toThrow(/timed out after 30000ms/);
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    });
  });

  describe("summarize", () => {
    it("calls POST /session/:id/summarize with correct body", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.summarize("sess-abc", "anthropic", "claude-3-5-sonnet");

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/session/sess-abc/summarize",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ "Content-Type": "application/json" }),
          body: JSON.stringify({ providerID: "anthropic", modelID: "claude-3-5-sonnet", auto: false }),
        }),
      );
    });

    it("throws on non-ok response", async () => {
      fetchMock.mockResolvedValueOnce(new Response("summarize error", { status: 500 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await expect(client.summarize("sess-abc", "anthropic", "claude-3-5-sonnet")).rejects.toThrow(
        "summarize failed (500): summarize error",
      );
    });
  });

  describe("mcpStatus", () => {
    it("calls GET /mcp and returns parsed status map", async () => {
      const statusMap = {
        "filesystem": { status: "connected" },
        "github": { status: "error", error: "auth failed" },
      };
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(statusMap), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const result = await client.mcpStatus();

      expect(result).toEqual(statusMap);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/mcp",
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("sends x-opencode-directory header when directory is provided", async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.mcpStatus("/home/dev/projects/eternal-machinery");

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/mcp",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({
            "x-opencode-directory": "/home/dev/projects/eternal-machinery",
          }),
        }),
      );
    });

    it("throws on non-ok response", async () => {
      fetchMock.mockResolvedValueOnce(new Response("internal error", { status: 500 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await expect(client.mcpStatus()).rejects.toThrow("mcpStatus failed (500): internal error");
    });
  });

  describe("mcpConnect", () => {
    it("calls POST /mcp/:name/connect and returns true on success", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const result = await client.mcpConnect("filesystem");

      expect(result).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/mcp/filesystem/connect",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("URL-encodes the server name", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.mcpConnect("my server");

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/mcp/my%20server/connect",
        expect.anything(),
      );
    });

    it("sends x-opencode-directory header when directory is provided", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.mcpConnect("tec", "/home/dev/projects/eternal-machinery");

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/mcp/tec/connect",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "x-opencode-directory": "/home/dev/projects/eternal-machinery",
          }),
        }),
      );
    });

    it("returns false on non-ok response", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const result = await client.mcpConnect("filesystem");

      expect(result).toBe(false);
    });
  });

  describe("mcpDisconnect", () => {
    it("calls POST /mcp/:name/disconnect and returns true on success", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const result = await client.mcpDisconnect("filesystem");

      expect(result).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/mcp/filesystem/disconnect",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("URL-encodes the server name", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.mcpDisconnect("my server");

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/mcp/my%20server/disconnect",
        expect.anything(),
      );
    });

    it("sends x-opencode-directory header when directory is provided", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.mcpDisconnect("tec", "/home/dev/projects/eternal-machinery");

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/mcp/tec/disconnect",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "x-opencode-directory": "/home/dev/projects/eternal-machinery",
          }),
        }),
      );
    });

    it("returns false on non-ok response", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const result = await client.mcpDisconnect("filesystem");

      expect(result).toBe(false);
    });
  });

  describe("listProviders", () => {
    it("calls GET /provider and returns parsed provider list", async () => {
      const providerData = {
        all: [
          { id: "anthropic", models: { "claude-3-5-sonnet": {} } },
          { id: "openai", models: { "gpt-4": {} } },
        ],
        default: { anthropic: "claude-3-5-sonnet" },
        connected: ["anthropic"],
      };
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(providerData), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const result = await client.listProviders();

      expect(result).toEqual(providerData);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/provider",
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("throws on non-ok response", async () => {
      fetchMock.mockResolvedValue(new Response("not authorized", { status: 401 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await expect(client.listProviders()).rejects.toThrow("listProviders failed (401): not authorized");
    });
  });
  describe("getSession", () => {
    it("returns session when opencode-serve responds 200 with a directory", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ id: "ses_abc", directory: "/home/dev/projects/pigeon" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      const result = await client.getSession("ses_abc");

      expect(result).toEqual({ id: "ses_abc", directory: "/home/dev/projects/pigeon" });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4096/session/ses_abc",
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("returns null when opencode-serve responds 404", async () => {
      const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      expect(await client.getSession("ses_gone")).toBeNull();
    });

    it("throws on other non-OK statuses (so caller can distinguish from 404)", async () => {
      const fetchMock = vi.fn(async () => new Response("oops", { status: 500 }));
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      await expect(client.getSession("ses_x")).rejects.toThrow(/getSession failed.*500/);
    });

    it("throws on network error (so caller can distinguish from 404)", async () => {
      const fetchMock = vi.fn(async () => { throw new Error("ECONNREFUSED"); });
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      await expect(client.getSession("ses_x")).rejects.toThrow(/ECONNREFUSED/);
    });

    it("returns the directory even when other fields are missing", async () => {
      // Defensive: opencode-serve's response shape isn't formally pinned by us;
      // we only depend on { id, directory } being present.
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ id: "ses_x", directory: "/tmp", extra: "stuff" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      expect((await client.getSession("ses_x"))?.directory).toBe("/tmp");
    });

    it("throws when 200 response is missing id or directory", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ id: "ses_x" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      await expect(client.getSession("ses_x")).rejects.toThrow(/missing id or directory/);
    });
  });

  describe("getSessionInfo", () => {
    it("returns session info when opencode-serve responds 200 with directory, title, and times", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({
          id: "ses_abc",
          title: "My Session",
          directory: "/home/dev/projects/pigeon",
          time: { created: 12345678, updated: 12345679 }
        }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      const result = await client.getSessionInfo("ses_abc");

      expect(result).toEqual({
        id: "ses_abc",
        title: "My Session",
        directory: "/home/dev/projects/pigeon",
        time: { created: 12345678, updated: 12345679 }
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4096/session/ses_abc",
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("returns null when response is 404", async () => {
      const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      expect(await client.getSessionInfo("ses_gone")).toBeNull();
    });

    it("throws on other non-OK statuses", async () => {
      const fetchMock = vi.fn(async () => new Response("oops", { status: 500 }));
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      await expect(client.getSessionInfo("ses_x")).rejects.toThrow(/getSessionInfo failed.*500/);
    });

    it("defaults missing title and times", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({
          id: "ses_abc",
          directory: "/home/dev/projects/pigeon"
        }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      const result = await client.getSessionInfo("ses_abc");

      expect(result).toEqual({
        id: "ses_abc",
        title: "",
        directory: "/home/dev/projects/pigeon",
        time: { created: 0, updated: 0 }
      });
    });

    it("throws when response is missing id or directory", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ id: "ses_abc" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const client = new OpencodeClient({ baseUrl: "http://localhost:4096", fetchFn: fetchMock as unknown as typeof fetch });

      await expect(client.getSessionInfo("ses_abc")).rejects.toThrow(/missing id or directory/);
    });
  });

  describe("authentication and 401 retry", () => {
    const origEnv = process.env;

    beforeEach(() => {
      process.env = { ...origEnv };
      delete process.env.OPENCODE_SERVER_PASSWORD;
      delete process.env.OPENCODE_SERVER_PASSWORD_FILE;
      delete process.env.OPENCODE_SERVER_USERNAME;
      invalidateServeAuthHeader();
    });

    afterEach(() => {
      process.env = origEnv;
      invalidateServeAuthHeader();
    });

    it("omits Authorization header entirely when password is unset", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.healthCheck();

      const callInit = fetchMock.mock.calls[0]![1];
      // Assert the KEY IS ABSENT, not merely undefined-valued: { Authorization:
      // undefined } would satisfy a value check while still altering the request.
      expect(callInit.headers).not.toHaveProperty("Authorization");
    });

    it("injects Authorization header when OPENCODE_SERVER_PASSWORD is set", async () => {
      process.env.OPENCODE_SERVER_PASSWORD = "testpassword";
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.healthCheck();

      const expectedHeader = `Basic ${Buffer.from("opencode:testpassword").toString("base64")}`;
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/global/health",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: expectedHeader,
          }),
        }),
      );
    });

    it("preserves caller-supplied headers alongside Authorization", async () => {
      process.env.OPENCODE_SERVER_PASSWORD = "testpassword";
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "s1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.createSession("/my/dir");

      const expectedHeader = `Basic ${Buffer.from("opencode:testpassword").toString("base64")}`;
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/session",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "x-opencode-directory": "/my/dir",
            Authorization: expectedHeader,
          }),
        }),
      );
    });

    it("mcpStatus receives Authorization header when no directory is provided (conditional-spread path)", async () => {
      process.env.OPENCODE_SERVER_PASSWORD = "testpassword";
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({}), { status: 200 }),
      );
      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      await client.mcpStatus();

      const expectedHeader = `Basic ${Buffer.from("opencode:testpassword").toString("base64")}`;
      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4320/mcp",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({
            Authorization: expectedHeader,
          }),
        }),
      );
    });

    it("on 401 response: invalidates header, re-resolves, and retries request once", async () => {
      process.env.OPENCODE_SERVER_PASSWORD = "oldpassword";
      const oldHeader = `Basic ${Buffer.from("opencode:oldpassword").toString("base64")}`;
      const newHeader = `Basic ${Buffer.from("opencode:newpassword").toString("base64")}`;

      fetchMock
        .mockImplementationOnce(async (_url, init) => {
          expect(init.headers.Authorization).toBe(oldHeader);
          process.env.OPENCODE_SERVER_PASSWORD = "newpassword";
          return new Response("unauthorized", { status: 401 });
        })
        .mockImplementationOnce(async (_url, init) => {
          expect(init.headers.Authorization).toBe(newHeader);
          return new Response(null, { status: 200 });
        });

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const ok = await client.healthCheck();

      expect(ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("does NOT retry on 401 when re-resolution yields the SAME credential", async () => {
      // A retry with an identical credential is guaranteed to 401 again; it would
      // only double the request rate at the exact moment the pool is rejecting us.
      process.env.OPENCODE_SERVER_PASSWORD = "badpassword";
      fetchMock.mockResolvedValue(new Response("unauthorized", { status: 401 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const ok = await client.healthCheck();

      expect(ok).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("does NOT retry on 401 when auth is off (no credential to refresh)", async () => {
      // With no password configured there is nothing to re-resolve, so a 401 from
      // some other cause must not be amplified into two requests.
      delete process.env.OPENCODE_SERVER_PASSWORD;
      fetchMock.mockResolvedValue(new Response("unauthorized", { status: 401 }));

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const ok = await client.healthCheck();

      expect(ok).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("retries at most ONCE even if the retry also returns 401", async () => {
      // First attempt 401s and the credential legitimately changes underneath us,
      // so the retry is warranted -- but it must stop there, never loop.
      process.env.OPENCODE_SERVER_PASSWORD = "oldpassword";
      let calls = 0;
      fetchMock.mockImplementation(async () => {
        calls += 1;
        if (calls === 1) process.env.OPENCODE_SERVER_PASSWORD = "newpassword";
        return new Response("unauthorized", { status: 401 });
      });

      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const ok = await client.healthCheck();

      expect(ok).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("per-call timeoutMs", () => {
    it("createSession with timeoutMs: 50 against a never-answering fetch rejects with RequestTimeoutError mentioning 50ms", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(() => new Promise(() => {}));
      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const pending = client.createSession("/test/dir", { timeoutMs: 50 }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(50);
      const err = (await pending) as Error;

      expect(err.name).toBe("RequestTimeoutError");
      expect(err.message).toMatch(/timed out after 50ms/);
    });

    it("healthCheck honours timeoutMs", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(() => new Promise(() => {}));
      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const pending = client.healthCheck({ timeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(50);
      const result = await pending;

      expect(result).toBe(false);
    });

    it("sendPrompt honours timeoutMs", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(() => new Promise(() => {}));
      const client = new OpencodeClient({
        baseUrl: "http://localhost:4320",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const pending = client.sendPrompt("sess-1", "/test/dir", "hi", { timeoutMs: 50 }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(50);
      const err = (await pending) as Error;

      expect(err.name).toBe("RequestTimeoutError");
      expect(err.message).toMatch(/timed out after 50ms/);
    });
  });

  describe("guard: prompt_async call site restriction", () => {
    it("has no prompt_async call sites outside opencode-client", () => {
      const srcDir = resolve(__dirname, "../src");
      function findTsFiles(dir: string): string[] {
        const entries = readdirSync(dir, { withFileTypes: true });
        const files: string[] = [];
        for (const entry of entries) {
          const fullPath = join(dir, entry.name);
          if (entry.isDirectory()) {
            files.push(...findTsFiles(fullPath));
          } else if (entry.isFile() && entry.name.endsWith(".ts")) {
            files.push(fullPath);
          }
        }
        return files;
      }

      const tsFiles = findTsFiles(srcDir);
      const promptAsyncFiles = tsFiles.filter((file) => {
        const content = readFileSync(file, "utf8");
        // Remove single-line and multi-line comments
        const codeNoComments = content
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/\/\/.*/g, "");
        return codeNoComments.includes("prompt_async");
      });

      const relativeFiles = promptAsyncFiles.map((f) => relative(resolve(__dirname, ".."), f));
      expect(
        relativeFiles,
        "sendPrompt in opencode-client.ts must be the ONLY daemon-side prompt_async call site so all daemon-injected prompts are recorded to suppress the chat echo",
      ).toEqual(["src/opencode-client.ts"]);
    });
  });
});
