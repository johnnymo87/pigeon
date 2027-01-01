/**
 * HTTP Poller — replaces MachineAgent WebSocket lifecycle.
 *
 * Polls GET /machines/:id/next every N ms, dispatches commands to
 * callbacks, and acks via POST /commands/:id/ack after successful dispatch.
 */

import { SWARM_RELAY_HEADER } from "./relay-client";
import { BACKENDS_HEADER } from "./backends";
import type { WorkerHealthObserver } from "./worker-health";
import type { TopicMap } from "../alert-links";
import type { QuotePick, StoredQuote } from "../goose/quote-types";

export interface SendNotificationInput {
  sessionId: string;
  text: string;
  replyMarkup: unknown;
  media?: Array<{ key: string; mime: string; filename: string }>;
  notificationId?: string;
  entities?: unknown[];
  title?: string;
  dir?: string;
  threaded?: boolean;
  onTopicUnavailable?: "retry" | "general";
  /**
   * Ask the worker to send the WHOLE notification as one rich message (pigeon-p909).
   * `text`/`entities` are still this chunk's plain rendering: the worker falls back to them on
   * a rich rejection, and a worker that predates rich ignores this field and sends them.
   * The dialect is always Slack's markdown.
   */
  rich?: { markdown: string; dialect: "slack" };
  /** Ask for the owner mention (Slack only; pigeon-4ogz.5). Sent only when true. */
  notifyOwner?: boolean;
  /** Stored quote payload for /quote answer button (pigeon-14uk). */
  quote?: StoredQuote;
}

export type WorkerResultSuccess<T = unknown> = {
  ok: true;
  kind: "success";
  status: number;
  body: T;
  retryAfter?: number;
};

export type WorkerResultAppRejection<T = unknown> = {
  ok: false;
  kind: "app_rejection";
  status: number;
  body: T;
  retryAfter?: number;
};

export type WorkerResultHttpError = {
  ok: false;
  kind: "http_error";
  status: number;
  body?: unknown;
  retryAfter?: number;
};

export type WorkerResultTransportError = {
  ok: false;
  kind: "transport_error";
  error: string;
  cause?: unknown;
  retryAfter?: undefined;
};

/** Outcome of `Poller.uploadMedia`. */
export type UploadMediaResult =
  | { ok: true; key: string }
  | { ok: false; key: ""; permanent: boolean; error: string };

/** Default bound on one outbound file upload, when the caller passes no signal of its own. */
export const UPLOAD_MEDIA_TIMEOUT_MS = 30_000;

export type WorkerResult<T = unknown> =
  | WorkerResultSuccess<T>
  | WorkerResultAppRejection<T>
  | WorkerResultHttpError
  | WorkerResultTransportError;

function extractRetryAfter(response: Response, body: unknown): number | undefined {
  if (body && typeof body === "object" && "retryAfter" in body) {
    const val = (body as { retryAfter?: unknown }).retryAfter;
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      return val;
    }
  }
  const headerVal = response.headers?.get?.("retry-after");
  if (headerVal) {
    const parsed = Number(headerVal);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

async function safeExecuteWorkerFetch<T = unknown>(
  fetchCall: () => Promise<Response>,
): Promise<WorkerResult<T>> {
  let response: Response;
  try {
    response = await fetchCall();
  } catch (err) {
    return {
      ok: false,
      kind: "transport_error",
      error: err instanceof Error ? err.message : String(err),
      ...(err instanceof Error && err.cause !== undefined ? { cause: err.cause } : {}),
    };
  }

  let body: unknown;
  try {
    const rawText = await response.text();
    if (rawText.trim().length > 0) {
      try {
        body = JSON.parse(rawText);
      } catch {
        body = rawText;
      }
    }
  } catch {
    body = undefined;
  }

  const retryAfter = extractRetryAfter(response, body);

  if (response.ok) {
    if (body && typeof body === "object" && "ok" in body && (body as { ok?: boolean }).ok === false) {
      return {
        ok: false,
        kind: "app_rejection",
        status: response.status,
        body: body as T,
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      };
    }
    return {
      ok: true,
      kind: "success",
      status: response.status,
      body: body as T,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    };
  }

  return {
    ok: false,
    kind: "http_error",
    status: response.status,
    ...(body !== undefined ? { body } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  };
}

/** The worker's `GET /sessions/remote` body (pigeon-k0qn.9), passed through as-is. */
export interface RemoteSessionsListing {
  machine_id: string;
  sessions: Array<{ session_id: string; machine_id: string; label: string | null; updated_at: number }>;
  /** Stall-watch coordinators on other machines (pigeon-a0o8). Absent from an older worker; passed through as is. */
  coordinators?: Array<{ session_id: string; machine_id: string; program: string; label: string | null; updated_at: number }>;
  machines: Array<{ machine_id: string; relay: string; last_poll_at: number | null }>;
  truncated: boolean;
}

export type RemoteSessionsResult =
  | { ok: true; listing: RemoteSessionsListing }
  | { ok: false; status: number; error: string | null };

export interface PollerConfig {
  workerUrl: string;
  apiKey: string;
  machineId: string;
  /** Default 5000 ms (fallback short-poll interval and error backoff). */
  pollIntervalMs?: number;
  /**
   * Server-side long-poll hold in seconds sent as `?timeout=<N>` (pigeon-xpfl).
   * Defaults to {@link DEFAULT_LONG_POLL_TIMEOUT_S} (25s). Set to 0 to disable.
   */
  longPollTimeoutSec?: number;
  /**
   * What this daemon can launch, as rendered by `advertisedBackends`. Sent on
   * every poll so the worker can refuse a command this daemon cannot serve
   * rather than letting it be silently mishandled; see `backends.ts` for why
   * the wire needs this at all.
   *
   * Optional ONLY so existing callers and tests need not be rewritten. Omitting
   * it makes this daemon indistinguishable from a pre-gate one, which the
   * worker reads as opencode-only -- safe, but it forfeits the gate, so
   * production wiring always sets it.
   */
  backends?: string;
  /**
   * The `X-Pigeon-Swarm-Relay` value to send on every poll (pigeon-k0qn.6), from
   * `relayPollHeader`. Absent: no header, so the worker hands this daemon no relay items.
   */
  relayHeader?: string | null;
  /**
   * Read per poll instead of `relayHeader` when set (pigeon-4ogz.5): launch capability is
   * recomputed each time, so a config change shows in the header without a restart.
   */
  relayHeaderFn?: () => string | null;
}

export interface ExecuteMessage {
  commandId: string;
  commandType: "execute";
  sessionId: string;
  command: string;
  chatId: string;
  messageThreadId?: number;
  media?: { key: string; mime: string; filename: string; size: number };
  metadata?: {
    questionRequestId?: string;
    /** Chat user id of the sender. Absent from older workers and button taps. */
    senderId?: string;
    /** True when the chat message was forwarded from someone else. */
    forwarded?: boolean;
    /** Up to 500 chars of the bot's own message the human swipe-replied to. */
    inReplyTo?: string;
    /** Up to 500 chars of the chat's partial quote when the human highlighted a span. */
    inReplyToQuote?: string;
    /** When the human sent it, epoch ms, from the chat's own message time (pigeon-9dnz). */
    sentAt?: number;
    /** The chat's id for the message itself (Slack ts). */
    messageTs?: string;
    /** The chat's id for the thread the message was typed in (Slack thread_ts), absent at top level. */
    threadTs?: string;
  };
}

export interface LaunchMessage {
  commandId: string;
  commandType: "launch";
  directory: string;
  prompt: string;
  chatId: string;
  /**
   * Optional oc-tags tag from `/launch ... --tag <tag> ...`, carried in the
   * command row's metadata_json. Absent on an ordinary launch, and absent from
   * anything an OLD worker sends -- so the daemon must treat undefined as "no
   * tag asked for", never as an invalid one.
   */
  tag?: string;
  /**
   * Which agent backend to launch, from `/launch --backend <backend>`. Absent
   * means opencode, both because that is the historical behaviour and because
   * an OLD worker cannot send this field at all -- so undefined must read as
   * "the ordinary launch", never as invalid.
   *
   * The worker gates on this before it ever reaches the daemon (see
   * `backends.ts`), so in a correctly-deployed pair an unservable value cannot
   * arrive. The daemon checks it ANYWAY: the gate lives on the other side of a
   * boundary with no shared schema, and the failure it prevents -- launching
   * the WRONG backend while telling the human the right one started -- is
   * silent, so it is worth two independent checks.
   */
  backend?: string;
  /**
   * Tag-inheritance candidate: the session whose forum topic the `/launch` was
   * typed in, or whose notification it swipe-replied to. Set by the worker only
   * when there is no `--tag` and that session is on this machine, for either
   * backend (an older worker also skipped goose launches). May be a goose
   * `gse_…` id. Absent from an OLD worker, in which case the new session just
   * stays on its `auto:` fallback, as before.
   */
  inheritFromSessionId?: string;
  /**
   * The session's starting model, from `/launch --model <model>`, verbatim.
   * Its spelling depends on the backend (goose: a bare id such as
   * `gemini-4-neon`; opencode: `provider/model`), which is why it is checked
   * here and not by the worker. Absent from an ordinary launch and from an OLD
   * worker: the machine's default model.
   */
  model?: string;
  messageThreadId?: number;
}

export interface KillMessage {
  commandId: string;
  commandType: "kill";
  sessionId: string;
  chatId: string;
  messageThreadId?: number;
}

export interface InterruptMessage {
  commandId: string;
  commandType: "interrupt";
  sessionId: string;
  chatId: string;
  messageThreadId?: number;
}

export interface CompactMessage {
  commandId: string;
  commandType: "compact";
  sessionId: string;
  chatId: string;
  messageThreadId?: number;
}

export interface McpListMessage {
  commandId: string;
  commandType: "mcp_list";
  sessionId: string;
  chatId: string;
  messageThreadId?: number;
}

export interface McpEnableMessage {
  commandId: string;
  commandType: "mcp_enable";
  sessionId: string;
  chatId: string;
  serverName: string;
  messageThreadId?: number;
}

export interface McpDisableMessage {
  commandId: string;
  commandType: "mcp_disable";
  sessionId: string;
  chatId: string;
  serverName: string;
  messageThreadId?: number;
}

export interface ModelListMessage {
  commandId: string;
  commandType: "model_list";
  sessionId: string;
  chatId: string;
  messageThreadId?: number;
}

export interface ModelSetMessage {
  commandId: string;
  commandType: "model_set";
  sessionId: string;
  chatId: string;
  model: string;
  messageThreadId?: number;
}

/**
 * /tag messages.
 *
 * `sessionId` is the CONTEXT session — the one whose reply or forum topic the
 * message arrived in. It is what routes the command to a machine, and it is what
 * the unread badge is cleared for. The session actually being tagged is
 * `targetSessionId` on tag_set, which may differ: the backlog view invites
 * tagging a session other than the one you are chatting with.
 *
 * oc-tags' data is per machine (it reads that machine's opencode.db), so the
 * context session is also what decides WHICH machine's backlog is shown.
 */
export interface TagTopMessage {
  commandId: string;
  commandType: "tag_top";
  sessionId: string;
  chatId: string;
  messageThreadId?: number;
}

export interface TagListMessage {
  commandId: string;
  commandType: "tag_list";
  sessionId: string;
  chatId: string;
  messageThreadId?: number;
}

export interface TagSetMessage {
  commandId: string;
  commandType: "tag_set";
  sessionId: string;
  chatId: string;
  targetSessionId: string;
  tag: string;
  messageThreadId?: number;
}

export interface TagSetDirMessage {
  commandId: string;
  commandType: "tag_set_dir";
  sessionId: string;
  chatId: string;
  pattern: string;
  tag: string;
  messageThreadId?: number;
}

export interface QuoteMessage {
  commandId: string;
  commandType: "quote";
  sessionId: string;
  chatId: string;
  command?: string;
  messageThreadId?: number;
  media?: { key: string; mime: string; filename: string; size: number };
  metadata?: {
    pick: QuotePick;
    full: boolean;
    notes?: string;
    parentQuoteId?: string;
  };
}

export type TagMessage = TagTopMessage | TagListMessage | TagSetMessage | TagSetDirMessage;

export type WorkerMessage =
  | ExecuteMessage
  | LaunchMessage
  | KillMessage
  | InterruptMessage
  | CompactMessage
  | McpListMessage
  | McpEnableMessage
  | McpDisableMessage
  | ModelListMessage
  | ModelSetMessage
  | TagTopMessage
  | TagListMessage
  | TagSetMessage
  | TagSetDirMessage
  | QuoteMessage;

export interface PollerCallbacks {
  onCommand: (msg: ExecuteMessage) => Promise<void>;
  onLaunch: (msg: LaunchMessage) => Promise<void>;
  onKill: (msg: KillMessage) => Promise<void>;
  onInterrupt: (msg: InterruptMessage) => Promise<void>;
  onCompact: (msg: CompactMessage) => Promise<void>;
  onMcpList: (msg: McpListMessage) => Promise<void>;
  onMcpEnable: (msg: McpEnableMessage) => Promise<void>;
  onMcpDisable: (msg: McpDisableMessage) => Promise<void>;
  onModelList: (msg: ModelListMessage) => Promise<void>;
  onModelSet: (msg: ModelSetMessage) => Promise<void>;
  onTagTop: (msg: TagTopMessage) => Promise<void>;
  onTagList: (msg: TagListMessage) => Promise<void>;
  onTagSet: (msg: TagSetMessage) => Promise<void>;
  /** Optional handler for stale tag_set_dir commands during deploy skew. */
  onTagSetDir?: (msg: TagSetDirMessage) => Promise<void>;
  onQuote?: (msg: QuoteMessage) => Promise<void>;
  /**
   * Called for every inbound message that names a session, before it is dispatched.
   *
   * This is the "any inbound action" boundary for the unread badge. Clearing here
   * rather than in the reply handler is deliberate: answering a question card is a
   * CALLBACK, not a reply, and it arrives as an execute command like any other. If
   * only replies cleared, the needs-you pin would drop out of the switcher while the
   * badge kept contradicting it -- the most common interaction producing the most
   * confusing state. Slash commands, interrupts and compactions are user actions on
   * a session too, and all of them mean the user is looking at it.
   *
   * Optional so the poller stays usable (and testable) without storage wired in.
   */
  onInboundForSession?: (sessionId: string) => void;
  /**
   * Relay items from a poll response (pigeon-k0qn.6), awaited BEFORE that response's command is
   * dispatched. Must insert AND ack: the tick is serialised, and a slow command (a launch can
   * take 20s+) would otherwise let the items outlive their 60s lease and be handed out again.
   * A throw is logged and does not cost the command.
   */
  onRelayItems?: (items: unknown[]) => Promise<void>;
  /**
   * Remote launch items from a poll response (pigeon-k0qn.17), awaited after `onRelayItems`
   * and before command dispatch. A throw is logged and does not cost the command.
   */
  onLaunchItems?: (items: unknown[]) => Promise<void>;
  /**
   * Remote goose worker turn events from a poll response,
   * awaited after `onLaunchItems` and before command dispatch.
   */
  onTurnEvents?: (items: unknown[]) => Promise<void>;
}

export interface PollerDeps {
  fetchFn?: typeof fetch;
  /**
   * Observes the OUTCOME of the two worker write routes so a sustained failure raises an
   * alarm instead of being retried in silence for six hours (pigeon-n4v).
   *
   * Instrumented here rather than in `OutboxSender` because this is the single choke point
   * every caller passes through — the outbox's send AND its re-register arm, plus the
   * session-start registration in index.ts, which an outbox-side hook would miss entirely.
   */
  healthMonitor?: WorkerHealthObserver;
  /**
   * Called once when polls have been refused (401/403) `POLL_AUTH_ALERT_THRESHOLD` times in a
   * row, and again only after a successful poll has reset the count (pigeon-k0qn.8). A
   * rotated credential that the worker does not know, or one registered to a different
   * machine, otherwise fails every 5s with nothing but a warn line: on an idle machine
   * nobody would notice that chat commands had stopped arriving.
   */
  onPollAuthRejected?: (status: number, consecutive: number) => void;
  /** Bound on `unregisterSession`'s worker call. Defaults to {@link UNREGISTER_TIMEOUT_MS}. */
  unregisterTimeoutMs?: number;
}

/**
 * How long `unregisterSession` waits for the worker (pigeon-4ogz.21). Every caller is
 * best-effort, but `/kill` awaits it before its poller ack: an unbounded hang held the ack until
 * the lease expired, and the redelivered kill then answered "already gone". Well inside the 60s
 * lease, and long enough for the worker's immediate topic close (a Slack archive included).
 */
export const UNREGISTER_TIMEOUT_MS = 15_000;

/** Consecutive refused polls before `onPollAuthRejected` fires: about one minute at 5s. */
export const POLL_AUTH_ALERT_THRESHOLD = 12;

/** Default server-side long-poll hold in seconds (`?timeout=25`, pigeon-xpfl). */
export const DEFAULT_LONG_POLL_TIMEOUT_S = 25;

/** Brief breather before opening the next long poll after a held 204 or delivered work. */
export const LONG_POLL_RECONNECT_DELAY_MS = 100;

/** Extra client-side fetch timeout above the server-side long-poll hold. */
export const LONG_POLL_FETCH_OVERHEAD_MS = 15_000;

/** What the worker says this daemon's credential is (`GET /whoami`, pigeon-k0qn.8). */
export type WorkerIdentity =
  /** `transport` is present only when the worker says the machine is on Slack (pigeon-4ogz.5). */
  | { kind: "machine"; machineId: string; transport?: "slack" }
  | { kind: "shared" }
  | { kind: "rejected"; status: number }
  | { kind: "unsupported" }
  | { kind: "unknown"; error: string };

/**
 * A non-2xx from the worker's `POST /topics/rename`. Keeps the status and the worker's error
 * code apart so a caller can tell a retryable failure (503 storage, 502 the chat) from a
 * terminal one (403 machine_mismatch, 404 unknown_session, 409 bound_session).
 */
export class TopicRenameError extends Error {
  constructor(
    readonly status: number,
    readonly workerError: string,
  ) {
    super(`topics/rename returned ${status}: ${workerError}`);
    this.name = "TopicRenameError";
  }
}

export type EnsureTopicResult =
  | { ok: true; chatId: string; messageThreadId: number; url: string | null; name: string | null }
  | { ok: false; error: string };

export class Poller {
  private readonly fetchFn: typeof fetch;
  private readonly healthMonitor: WorkerHealthObserver | undefined;
  private readonly pollIntervalMs: number;
  private readonly longPollTimeoutSec: number;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlightAbort: AbortController | null = null;
  private polling = false;
  private readonly onPollAuthRejected: ((status: number, consecutive: number) => void) | undefined;
  private pollAuthRejections = 0;
  private readonly unregisterTimeoutMs: number;

  constructor(
    private readonly config: PollerConfig,
    private readonly callbacks: PollerCallbacks,
    deps: PollerDeps = {},
  ) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.healthMonitor = deps.healthMonitor;
    this.onPollAuthRejected = deps.onPollAuthRejected;
    this.pollIntervalMs = config.pollIntervalMs ?? 5000;
    this.longPollTimeoutSec = Math.max(0, Math.floor(config.longPollTimeoutSec ?? DEFAULT_LONG_POLL_TIMEOUT_S));
    this.unregisterTimeoutMs = deps.unregisterTimeoutMs ?? UNREGISTER_TIMEOUT_MS;
  }

  /** Start polling — calls tick() immediately, then self-schedules after each poll completes. */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tick();
  }

  /** Stop polling, clear any pending timer, and abort any in-flight poll request. */
  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightAbort !== null) {
      this.inFlightAbort.abort();
      this.inFlightAbort = null;
    }
  }

  /** Poll once — guarded against overlapping polls, then schedules the next poll. */
  private async tick(): Promise<void> {
    if (this.polling) {
      return;
    }
    this.polling = true;
    const startedAt = Date.now();
    let hadWork = false;
    let hadError = false;
    try {
      const { msg, swarm, launches, turnEvents } = await this.pollNext();
      hadWork = msg !== null || swarm.length > 0 || launches.length > 0 || turnEvents.length > 0;
      if (swarm.length > 0 && this.callbacks.onRelayItems) {
        try {
          await this.callbacks.onRelayItems(swarm);
        } catch (err) {
          console.warn("[poller] relay items failed:", err instanceof Error ? err.message : String(err));
        }
      }
      if (launches.length > 0 && this.callbacks.onLaunchItems) {
        try {
          await this.callbacks.onLaunchItems(launches);
        } catch (err) {
          console.warn("[poller] launch items failed:", err instanceof Error ? err.message : String(err));
        }
      }
      if (turnEvents.length > 0 && this.callbacks.onTurnEvents) {
        try {
          await this.callbacks.onTurnEvents(turnEvents);
        } catch (err) {
          console.warn("[poller] turn events failed:", err instanceof Error ? err.message : String(err));
        }
      }
      if (msg === null) {
        return;
      }
      await this.dispatch(msg);
    } catch (err) {
      hadError = true;
      if (this.running) {
        console.warn("[poller] tick error:", err instanceof Error ? err.message : String(err));
      }
    } finally {
      this.polling = false;
      if (this.running) {
        const elapsed = Date.now() - startedAt;
        let nextDelay: number;
        if (hadError) {
          nextDelay = this.pollIntervalMs;
        } else if (hadWork) {
          nextDelay = this.longPollTimeoutSec > 0 ? LONG_POLL_RECONNECT_DELAY_MS : this.pollIntervalMs;
        } else if (this.longPollTimeoutSec > 0 && elapsed >= this.pollIntervalMs) {
          nextDelay = LONG_POLL_RECONNECT_DELAY_MS;
        } else {
          // Short-poll mode, or an older worker that ignored `?timeout=` and answered 204
          // immediately: wait out the remainder of pollIntervalMs so we never tight-loop.
          nextDelay = Math.max(0, this.pollIntervalMs - elapsed);
        }
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.tick();
        }, nextDelay);
      }
    }
  }

  /** Fetch the next command from the worker. Returns null on 204 (no commands). */
  async poll(): Promise<WorkerMessage | null> {
    return (await this.pollNext()).msg;
  }

  /**
   * One poll: the next command (null for none), any relay items, any remote launch items,
   * and any remote turn events.
   * A relay-aware worker answers a poll with relay, launch, or turn items but no command as 200
   * `{swarm?, launches?, turn_events?}` with no `commandId`.
   */
  async pollNext(): Promise<{
    msg: WorkerMessage | null;
    swarm: unknown[];
    launches: unknown[];
    turnEvents: unknown[];
  }> {
    const baseUrl = `${this.config.workerUrl}/machines/${encodeURIComponent(this.config.machineId)}/next`;
    const url = this.longPollTimeoutSec > 0 ? `${baseUrl}?timeout=${this.longPollTimeoutSec}` : baseUrl;
    const relayHeader = this.config.relayHeaderFn ? this.config.relayHeaderFn() : this.config.relayHeader;
    const controller = new AbortController();
    this.inFlightAbort = controller;
    const fetchTimeoutMs =
      this.longPollTimeoutSec > 0
        ? this.longPollTimeoutSec * 1000 + LONG_POLL_FETCH_OVERHEAD_MS
        : 30_000;
    const timeoutId = setTimeout(() => controller.abort(), fetchTimeoutMs);
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          // Advertise what this daemon can launch. Omitted entirely when not
          // configured, which the worker reads as a pre-gate daemon; sending an
          // empty value instead would be read as "I can serve nothing" and
          // refuse everything.
          ...(this.config.backends ? { [BACKENDS_HEADER]: this.config.backends } : {}),
          ...(relayHeader ? { [SWARM_RELAY_HEADER]: relayHeader } : {}),
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
      if (this.inFlightAbort === controller) {
        this.inFlightAbort = null;
      }
    }

    if (response.status === 401 || response.status === 403) {
      this.pollAuthRejections++;
      if (this.pollAuthRejections === POLL_AUTH_ALERT_THRESHOLD) {
        try {
          this.onPollAuthRejected?.(response.status, this.pollAuthRejections);
        } catch (err) {
          console.warn("[poller] onPollAuthRejected threw:", err instanceof Error ? err.message : String(err));
        }
      }
    } else if (response.ok) {
      this.pollAuthRejections = 0;
    }

    if (response.status === 204) {
      return { msg: null, swarm: [], launches: [], turnEvents: [] };
    }

    if (!response.ok) {
      throw new Error(`Poll failed: ${response.status}`);
    }

    const body = (await response.json()) as Record<string, unknown>;
    const swarm = Array.isArray(body.swarm) ? (body.swarm as unknown[]) : [];
    const launches = Array.isArray(body.launches) ? (body.launches as unknown[]) : [];
    const turnEvents = Array.isArray(body.turn_events) ? (body.turn_events as unknown[]) : [];
    if (typeof body.commandId !== "string") return { msg: null, swarm, launches, turnEvents };
    const { swarm: _swarm, launches: _launches, turn_events: _turnEvents, ...command } = body;
    return { msg: command as unknown as WorkerMessage, swarm, launches, turnEvents };
  }

  /**
   * Ask the worker which principal this daemon's credential resolves to. Never throws. An
   * older worker without the route answers 404, reported as `unsupported`.
   */
  async whoami(signal?: AbortSignal): Promise<WorkerIdentity> {
    try {
      const response = await this.fetchFn(`${this.config.workerUrl}/whoami`, {
        headers: { Authorization: `Bearer ${this.config.apiKey}` },
        ...(signal ? { signal } : {}),
      });
      if (response.status === 404) return { kind: "unsupported" };
      if (response.status === 401 || response.status === 403) {
        return { kind: "rejected", status: response.status };
      }
      if (!response.ok) return { kind: "unknown", error: `status ${response.status}` };
      const body = (await response.json()) as { credential?: unknown; machine_id?: unknown; transport?: unknown };
      if (body.credential === "machine" && typeof body.machine_id === "string") {
        // `transport` is informational only: nothing reads it, and its absence must never be
        // taken to mean any particular transport (Telegram is gone, pigeon-4ogz.13).
        return body.transport === "slack"
          ? { kind: "machine", machineId: body.machine_id, transport: "slack" }
          : { kind: "machine", machineId: body.machine_id };
      }
      if (body.credential === "shared") return { kind: "shared" };
      return { kind: "unknown", error: "unrecognised whoami body" };
    } catch (err) {
      return { kind: "unknown", error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Send a command ack to the worker. */
  async ack(commandId: string): Promise<void> {
    const url = `${this.config.workerUrl}/commands/${encodeURIComponent(commandId)}/ack`;
    const response = await this.fetchFn(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.config.apiKey}` },
    });

    if (!response.ok) {
      throw new Error(`Ack failed for ${commandId}: ${response.status}`);
    }
  }

  /** Dispatch a message to the appropriate callback and ack on success. */
  private static readonly KNOWN_COMMAND_TYPES = new Set([
    "execute", "launch", "kill", "interrupt", "compact",
    "mcp_list", "mcp_enable", "mcp_disable", "model_list", "model_set",
    "tag_top", "tag_list", "tag_set", "tag_set_dir",
    "quote",
  ]);

  private isKnownCommandType(msg: WorkerMessage): boolean {
    return Poller.KNOWN_COMMAND_TYPES.has((msg as { commandType: string }).commandType);
  }

  private async dispatch(msg: WorkerMessage): Promise<void> {
    // Only clear for a command we can actually dispatch. An unrecognised type warns
    // and returns WITHOUT acking, so it is redelivered until the worker's 24h
    // cleanup -- and clearing there would re-clear on every one of those retries.
    // That is the realistic trigger, since version skew (worker deploying a new
    // command type first) produces exactly it.
    if (!this.isKnownCommandType(msg)) {
      console.warn("[poller] unknown commandType:", (msg as WorkerMessage & { commandType: string }).commandType);
      return;
    }

    // Before dispatch, not after: the user has already acted by the time this
    // arrives, so a handler that fails -- leaving the command to retry -- must not
    // also leave the session looking unread.
    //
    // Note what this is NOT: markAllRead advances to the max event id AT CALL TIME,
    // so it is monotone but not idempotent across time. A handler that fails
    // persistently is redispatched roughly once a lease expiry (60s) until the
    // worker's 24h cleanup, and each attempt re-clears at a later mark -- marking
    // read anything delivered in between. That is the over-clear direction, which
    // this feature otherwise avoids. Accepted rather than hidden: it needs a
    // persistently failing handler AND concurrent delivery to the same session, the
    // user is usually still in the topic, and it is bounded by the 24h cleanup.
    // The exact fix (clamp to the command's created_at, which the worker already
    // stores but does not send) is tracked separately.
    const sessionId = (msg as { sessionId?: unknown }).sessionId;
    if (typeof sessionId === "string" && sessionId) {
      try {
        this.callbacks.onInboundForSession?.(sessionId);
      } catch (err) {
        // A badge is never worth dropping a command for.
        console.warn("[poller] onInboundForSession failed:", err instanceof Error ? err.message : String(err));
      }
    }

    try {
      if (msg.commandType === "execute") {
        await this.callbacks.onCommand(msg);
      } else if (msg.commandType === "launch") {
        await this.callbacks.onLaunch(msg);
      } else if (msg.commandType === "kill") {
        await this.callbacks.onKill(msg);
      } else if (msg.commandType === "interrupt") {
        await this.callbacks.onInterrupt(msg);
      } else if (msg.commandType === "compact") {
        await this.callbacks.onCompact(msg);
      } else if (msg.commandType === "mcp_list") {
        await this.callbacks.onMcpList(msg);
      } else if (msg.commandType === "mcp_enable") {
        await this.callbacks.onMcpEnable(msg);
      } else if (msg.commandType === "mcp_disable") {
        await this.callbacks.onMcpDisable(msg);
      } else if (msg.commandType === "model_list") {
        await this.callbacks.onModelList(msg);
      } else if (msg.commandType === "model_set") {
        await this.callbacks.onModelSet(msg);
      } else if (msg.commandType === "tag_top") {
        await this.callbacks.onTagTop(msg);
      } else if (msg.commandType === "tag_list") {
        await this.callbacks.onTagList(msg);
      } else if (msg.commandType === "tag_set") {
        await this.callbacks.onTagSet(msg);
      } else if (msg.commandType === "tag_set_dir") {
        if (this.callbacks.onTagSetDir) {
          await this.callbacks.onTagSetDir(msg);
        }
      } else if (msg.commandType === "quote") {
        if (this.callbacks.onQuote) {
          await this.callbacks.onQuote(msg);
        }
      }
    } catch (err) {
      // Callback threw — skip ack so the lease expires and command retries
      console.warn("[poller] dispatch error (skipping ack) commandId=%s:", msg.commandId, err instanceof Error ? err.message : String(err));
      return;
    }

    // Dispatch succeeded — ack
    try {
      await this.ack(msg.commandId);
    } catch (err) {
      console.warn("[poller] ack error commandId=%s:", msg.commandId, err instanceof Error ? err.message : String(err));
    }
  }

  // -------------------------------------------------------------------------
  // HTTP methods preserved from MachineAgent (already HTTP)
  // -------------------------------------------------------------------------

  async registerSession(sessionId: string, label?: string, signal?: AbortSignal): Promise<WorkerResult> {
    const result = await safeExecuteWorkerFetch(() =>
      this.fetchFn(`${this.config.workerUrl}/sessions/register`, {
        method: "POST",
        ...(signal ? { signal } : {}),
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId,
          machineId: this.config.machineId,
          ...(label ? { label } : {}),
        }),
      }),
    );
    this.healthMonitor?.record("register", result);
    if (result.ok) {
      console.log(`[poller] registerSession sessionId=${sessionId} ok=true`);
    } else {
      const detail = result.kind === "transport_error" ? result.error : `status=${result.status}`;
      console.warn(`[poller] registerSession failed sessionId=${sessionId} kind=${result.kind} ${detail}`);
    }
    return result;
  }

  /**
   * Unregister a session worker-side.
   *
   * Returns a WorkerResult so callers that MUST know whether the row is really gone can check.
   * The outbox's compensating unregister is one such caller: when a lazy re-registration races the
   * reaper, the outbox has just recreated a worker row that nothing else will ever remove (the
   * reaper only unregisters sessions it still holds locally, and the worker has no session TTL
   * cron). A silently-swallowed failure there leaks that row permanently.
   *
   * Existing callers that ignore the return value keep their previous best-effort behaviour.
   *
   * `immediate` asks the worker to close the session's forum topic right now instead of leaving it
   * for the daily close window (pigeon-xehy). Pass it ONLY from an interactive path (`/kill`,
   * explicit session delete) where a human is waiting to see the topic shut. Janitorial callers —
   * the hourly session reaper, dead-session cleanup, the outbox's compensating unregister — must
   * leave it unset so their closes batch into the window instead of trickling unread topics into
   * the sidebar around the clock.
   */
  async unregisterSession(
    sessionId: string,
    opts: { immediate?: boolean } = {},
  ): Promise<WorkerResult> {
    const result = await safeExecuteWorkerFetch(() =>
      this.fetchFn(`${this.config.workerUrl}/sessions/unregister`, {
        method: "POST",
        signal: AbortSignal.timeout(this.unregisterTimeoutMs),
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          opts.immediate ? { sessionId, immediate: true } : { sessionId },
        ),
      }),
    );
    if (result.ok) {
      console.log(`[poller] unregisterSession sessionId=${sessionId} ok=true`);
    } else {
      const detail = result.kind === "transport_error" ? result.error : `status=${result.status}`;
      console.warn(`[poller] unregisterSession failed sessionId=${sessionId} kind=${result.kind} ${detail}`);
    }
    return result;
  }

  /**
   * Batch session -> forum-topic lookup (`POST /topics/lookup`), used only to
   * render optional link buttons on `POST /alert`. Throws on any failure: the
   * single caller (`resolveAlertKeyboard`) fails open, and a throw is the
   * simplest contract for it. Deliberately NOT recorded in the worker-health
   * monitor — a decorative lookup must not be able to raise a worker-down alarm.
   */
  async lookupTopics(sessionIds: string[], signal?: AbortSignal): Promise<TopicMap> {
    const response = await this.fetchFn(`${this.config.workerUrl}/topics/lookup`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionIds }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new Error(`topics/lookup returned ${response.status}`);
    }
    const body = (await response.json()) as { topics?: unknown };
    if (!body || typeof body.topics !== "object" || body.topics === null) {
      throw new Error("topics/lookup returned no topics map");
    }
    return body.topics as TopicMap;
  }

  /**
   * `GET /sessions/:id/owner` (pigeon-k0qn.2): which machine the worker has a
   * session registered to. null on 404 (and on an old worker, which 404s the
   * route). Throws on anything else; the arbiter treats every failure as "owner
   * unknown". Decoration only, so like `lookupTopics` it is not recorded in the
   * worker-health monitor.
   */
  async lookupSessionOwner(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ machineId: string; lastSeen: number } | null> {
    const response = await this.fetchFn(
      `${this.config.workerUrl}/sessions/${encodeURIComponent(sessionId)}/owner`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${this.config.apiKey}` },
        ...(signal ? { signal } : {}),
      },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`sessions/owner returned ${response.status}`);
    const body = (await response.json()) as { machine_id?: unknown; last_seen?: unknown };
    if (typeof body.machine_id !== "string" || typeof body.last_seen !== "number") {
      throw new Error("sessions/owner returned a malformed body");
    }
    return { machineId: body.machine_id, lastSeen: body.last_seen };
  }

  /**
   * `GET /sessions/remote` (pigeon-k0qn.9): sessions registered to OTHER machines, for
   * swarm_list's remote discovery. A non-2xx is returned as `{ok:false}` with the worker's
   * status and error code, so the route can say why (an old worker 404s; a daemon still on the
   * shared key gets 401 `machine_credential_required`). Throws on transport failure and on a
   * malformed 2xx body. Decoration, so it is not recorded in the worker-health monitor.
   */
  async listRemoteSessions(limit: number | undefined, signal?: AbortSignal): Promise<RemoteSessionsResult> {
    const url = new URL(`${this.config.workerUrl}/sessions/remote`);
    if (limit !== undefined) url.searchParams.set("limit", String(limit));
    const response = await this.fetchFn(url.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${this.config.apiKey}` },
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      return { ok: false, status: response.status, error: typeof body?.error === "string" ? body.error : null };
    }
    const body = (await response.json()) as Partial<RemoteSessionsListing> | null;
    if (
      !body ||
      typeof body.machine_id !== "string" ||
      !Array.isArray(body.sessions) ||
      !Array.isArray(body.machines) ||
      typeof body.truncated !== "boolean"
    ) {
      throw new Error("sessions/remote returned a malformed body");
    }
    return { ok: true, listing: body as RemoteSessionsListing };
  }

  /**
   * Find-or-create a caller-keyed forum topic (`POST /topics/named`) in this
   * daemon's chat, for `POST /alert` `topic`. Throws on any failure; the caller
   * (`resolveAlertTopic`) fails open to General. Like `lookupTopics`, not
   * recorded in the worker-health monitor.
   */
  async resolveNamedTopic(
    req: { key: string; name: string; staleThreadId?: number },
    signal?: AbortSignal,
  ): Promise<{ messageThreadId: number; created: boolean; chatId?: string }> {
    const response = await this.fetchFn(`${this.config.workerUrl}/topics/named`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new Error(`topics/named returned ${response.status}`);
    const body = (await response.json()) as { messageThreadId?: unknown; created?: unknown; chatId?: unknown };
    if (typeof body?.messageThreadId !== "number") throw new Error("topics/named returned no thread");
    // The worker resolves the chat itself (the machine's workspace), so the returned one is
    // where the topic is (pigeon-4ogz.5).
    return {
      messageThreadId: body.messageThreadId,
      created: body.created === true,
      // The worker resolves the chat (the machine's workspace); a numeric chat id from an old
      // worker is not an address this daemon can use, so only a Slack one is surfaced.
      ...(typeof body.chatId === "string" && body.chatId.startsWith("slack:") ? { chatId: body.chatId } : {}),
    };
  }

  /**
   * Bind a named topic to a session. POSTs sessionId/key/name (no chat id: the worker resolves it) to
   * `/topics/named/bind`. Throws on any failure (caller reports it).
   * Not recorded in the worker-health monitor (same reasoning as resolveNamedTopic).
   */
  async bindNamedTopic(
    req: { sessionId: string; key: string; name: string },
    signal?: AbortSignal,
  ): Promise<{ messageThreadId: number; chatId?: string }> {
    const response = await this.fetchFn(`${this.config.workerUrl}/topics/named/bind`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      let errDetail = "";
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body?.error === "string") errDetail = `: ${body.error}`;
      } catch {
        // ignore JSON parse failure
      }
      throw new Error(`topics/named/bind returned ${response.status}${errDetail}`);
    }
    const body = (await response.json()) as { messageThreadId?: unknown; bound?: unknown; chatId?: unknown };
    if (typeof body?.messageThreadId !== "number" || body?.bound !== true) {
      throw new Error("topics/named/bind returned invalid response");
    }
    return {
      messageThreadId: body.messageThreadId,
      // The worker resolves the chat (the machine's workspace); a numeric chat id from an old
      // worker is not an address this daemon can use, so only a Slack one is surfaced.
      ...(typeof body.chatId === "string" && body.chatId.startsWith("slack:") ? { chatId: body.chatId } : {}),
    };
  }

  /**
   * Drop a session's named topic binding. POSTs sessionId to `/topics/named/unbind`.
   * Throws on any failure.
   */
  async unbindNamedTopic(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ unbound: number }> {
    const response = await this.fetchFn(`${this.config.workerUrl}/topics/named/unbind`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      let errDetail = "";
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body?.error === "string") errDetail = `: ${body.error}`;
      } catch {
        // ignore JSON parse failure
      }
      throw new Error(`topics/named/unbind returned ${response.status}${errDetail}`);
    }
    const body = (await response.json()) as { unbound?: unknown };
    if (typeof body?.unbound !== "number") {
      throw new Error("topics/named/unbind returned invalid response");
    }
    return { unbound: body.unbound };
  }

  /**
   * Rename a session's forum topic via the worker (`POST /topics/rename`).
   * Deliberately NOT recorded in the worker-health monitor (same as lookupTopics).
   */
  async renameTopic(
    params: { sessionId: string; title: string; dir: string },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchFn(`${this.config.workerUrl}/topics/rename`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      let errDetail = "";
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body?.error === "string") errDetail = body.error;
      } catch {
        // ignore JSON parse failure
      }
      if (!errDetail) errDetail = response.statusText || String(response.status);
      throw new TopicRenameError(response.status, errDetail);
    }
    return (await response.json()) as Record<string, unknown>;
  }

  /**
   * Ensure a session's Slack channel exists via the worker (`POST /topics/ensure`).
   * Deliberately NOT recorded in the worker-health monitor (same as lookupTopics and renameTopic).
   * Never throws.
   */
  async ensureTopic(
    params: { sessionId: string; dir: string; title?: string; provisional?: boolean },
    signal?: AbortSignal,
  ): Promise<EnsureTopicResult> {
    try {
      const response = await this.fetchFn(`${this.config.workerUrl}/topics/ensure`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(params),
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: unknown;
          reason?: unknown;
          retryAfter?: unknown;
          createError?: { description?: unknown; error?: unknown } | null;
        } | null;
        const errCode = typeof body?.error === "string" && body.error.length > 0 ? body.error : null;
        if (response.status === 404 && errCode !== "unknown_session") {
          return { ok: false, error: "worker does not support POST /topics/ensure (404)" };
        }
        const parts: string[] = [errCode ?? (response.statusText || `HTTP ${response.status}`)];
        if (typeof body?.reason === "string" && body.reason.length > 0) {
          parts.push(body.reason);
        }
        const createErr =
          body?.createError && typeof body.createError === "object"
            ? typeof body.createError.description === "string" && body.createError.description.length > 0
              ? body.createError.description
              : typeof body.createError.error === "string" && body.createError.error.length > 0
                ? body.createError.error
                : null
            : null;
        if (createErr) {
          parts.push(createErr);
        }
        if (response.status === 429 && typeof body?.retryAfter === "number") {
          parts.push(`retry after ${body.retryAfter}s`);
        }
        return { ok: false, error: parts.join(": ") };
      }
      const body = (await response.json().catch(() => null)) as {
        ok?: unknown;
        chatId?: unknown;
        messageThreadId?: unknown;
        url?: unknown;
        name?: unknown;
      } | null;
      if (
        !body ||
        body.ok !== true ||
        typeof body.chatId !== "string" ||
        typeof body.messageThreadId !== "number"
      ) {
        return { ok: false, error: "unexpected response from POST /topics/ensure" };
      }
      return {
        ok: true,
        chatId: body.chatId,
        messageThreadId: body.messageThreadId,
        url: typeof body.url === "string" ? body.url : null,
        name: typeof body.name === "string" ? body.name : null,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async sendNotification(
    input: SendNotificationInput,
  ): Promise<WorkerResult> {
    const { sessionId, text, replyMarkup, media, notificationId, entities, title, dir, threaded, onTopicUnavailable, rich, notifyOwner, quote } = input;
    const result = await safeExecuteWorkerFetch(() =>
      this.fetchFn(`${this.config.workerUrl}/notifications/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId,
          text,
          replyMarkup,
          ...(media && media.length > 0 ? { media } : {}),
          ...(notificationId ? { notificationId } : {}),
          ...(entities && entities.length > 0 ? { entities } : {}),
          ...(title ? { title } : {}),
          ...(dir ? { dir } : {}),
          ...(threaded !== undefined ? { threaded } : {}),
          ...(onTopicUnavailable !== undefined ? { onTopicUnavailable } : {}),
          ...(rich ? { rich } : {}),
          ...(notifyOwner === true ? { notifyOwner: true } : {}),
          ...(quote ? { quote } : {}),
        }),
      }),
    );
    this.healthMonitor?.record("send", result);
    return result;
  }

  async editNotification(
    notificationId: string,
    text: string,
    replyMarkup: { inline_keyboard?: unknown[] },
    entities?: unknown[],
  ): Promise<{ ok: boolean }> {
    try {
      const response = await this.fetchFn(`${this.config.workerUrl}/notifications/edit`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          notificationId,
          text,
          replyMarkup,
          ...(entities && entities.length > 0 ? { entities } : {}),
        }),
      });
      return await response.json() as { ok: boolean };
    } catch (err) {
      console.warn(`[poller] editNotification failed notificationId=${notificationId}:`, err instanceof Error ? err.message : String(err));
      return { ok: false };
    }
  }

  /**
   * Stores one outbound file in R2 through the worker (pigeon-4ogz.23). `permanent` is true only
   * for a 4xx other than 408/429: the worker understood the upload and refused it (too large,
   * malformed), so repeating it cannot help. Everything else is worth another try.
   */
  async uploadMedia(
    key: string,
    data: Uint8Array | ArrayBuffer,
    mime: string,
    filename: string,
    signal?: AbortSignal,
  ): Promise<UploadMediaResult> {
    try {
      const form = new FormData();
      form.append("key", key);
      form.append("mime", mime);
      form.append("filename", filename);
      const buffer = data instanceof ArrayBuffer ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
      form.append("file", new Blob([buffer], { type: mime }), filename);

      const response = await this.fetchFn(`${this.config.workerUrl}/media/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.config.apiKey}` },
        body: form,
        signal: signal ?? AbortSignal.timeout(UPLOAD_MEDIA_TIMEOUT_MS),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const status = response.status;
        const permanent = status >= 400 && status < 500 && status !== 408 && status !== 429;
        return { ok: false, key: "", permanent, error: `HTTP ${status}${text ? `: ${text.slice(0, 200)}` : ""}` };
      }
      const body = await response.json() as { ok?: boolean; key?: string };
      if (body.ok === true && typeof body.key === "string") return { ok: true, key: body.key };
      return { ok: false, key: "", permanent: false, error: "upload answered without ok" };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.warn(`[poller] uploadMedia failed key=${key}:`, error);
      return { ok: false, key: "", permanent: false, error };
    }
  }
}
