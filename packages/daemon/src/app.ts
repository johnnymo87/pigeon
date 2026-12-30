import type { StorageDb } from "./storage/database";
import { createHash, randomUUID } from "node:crypto";
import { GOOSE_BACKEND_KIND } from "./goose/backend-kind.js";
import { registerGooseSession } from "./goose/register-session.js";
import { ensureGooseSwarmMailbox } from "./goose/swarm-mailbox.js";
import {
  sanitiseIdPart,
  type DeliverOutcome,
  type GooseQueueSnapshot,
} from "./goose/session-runner.js";
import {
  renderHookTurn,
  capText,
  honkReasonDetail,
  recoveredFromDbWarning,
  type HookTurnEndedEvent,
} from "./goose/render-turn.js";
import { parseGooseUsage } from "./goose/usage-footer.js";
import { isNotifyPolicy, NOTIFY_POLICIES, type NotifyPolicy } from "./storage/session-origin-repo";
import { PLAIN_ALERT_TIMEOUT_MS, ChatSendError, type StopNotifier } from "./notification-service";
import { resolveAlertKeyboard, type TopicLookup } from "./alert-links";
import {
  DEFAULT_TOPIC_RESOLVE_TIMEOUT_MS,
  parseAlertTopic,
  resolveAlertTopic,
  type NamedTopicResolver,
} from "./alert-topic";
import { generateToken, formatChatNotification, formatQuestionNotification, formatQuestionWizardStep, displayName } from "./notification-service";
import { splitChatMessage } from "./split-message";
import {
  ALLOWED_PULL_SOURCES,
  HUMAN_REPLY_SOURCE,
  LEGACY_HUMAN_REPLY_SOURCE,
  backendSessionIdOf,
  normalizePullSource,
  type QuestionInfoData,
  type SessionRecord,
} from "./storage/types";
import { checkAuth } from "./auth";
import { payloadHasCloseTag } from "./swarm/envelope";
import { parseScheduleTime } from "./swarm/schedule-time";
import type { Priority } from "./storage/swarm-repo";
import { makeMsgId } from "./ids";
import { clampPreservingSurrogates, excerptOf, parseTitle, MAX_TITLE_LENGTH } from "./text";
export { parseTitle };
import { decideNotify, resolveEffectivePolicy, type NotifyDecision } from "./notify-policy";
import { shouldEmitAncillaryFor } from "./ancillary-gate";
import { parseStopMedia } from "./outbound-media";
import { enqueueSwarmChatNotice, enqueueSwarmCancelNotice } from "./swarm/chat-notice";
import { bankOrInsertSwarmMessage } from "./swarm/bank-or-insert";
import { shouldAllowRemoteGooseTarget } from "./swarm/remote-goose-target";
import type { RemoteLaunchRequester } from "./swarm/remote-launch-requester";
import type { RawHookTurnEvent } from "./swarm/remote-turn-relay";
import { hashPrompt } from "./hash-prompt";
import { ChatMessageBuilder } from "./chat-message";
import { buildRichMarkdown } from "./rich-markdown";
import { PULL_BACKEND_KIND, isPullBackend } from "./adapters/goose-pull";
import type { RemoteSessionsResult, WorkerResult } from "./worker/poller";
import { handleSessionRename, type SessionRenameDeps } from "./session-rename.js";
import { coordinatorProgram, isSwarmReachableGooseRow } from "./swarm/coordinators";

function tokenFingerprint(token?: string | null): string | undefined {
  if (!token) return undefined;
  return createHash("sha256").update(token).digest("hex").slice(0, 8);
}

// The legacy human-reply name is accepted (and stored as the new one) so a client
// that still sends it is not refused with a 400 (pigeon-4ogz.14). The error names
// only the current values.
const ALLOWED_PULL_SOURCES_SET = new Set<string>([...ALLOWED_PULL_SOURCES, LEGACY_HUMAN_REPLY_SOURCE]);
const INVALID_PULL_SOURCES_ERROR = `pull_sources must be an array of: ${ALLOWED_PULL_SOURCES.join(", ")}`;

interface LegacySession {
  session_id: string;
  ppid: number | null;
  pid: number | null;
  start_time: number | null;
  cwd: string | null;
  label: string | null;
  title: string | null;
  notify: boolean;
  state: string;
  nvim_socket: string | null;
  backend_kind: string | null;
  backend_protocol_version: number | null;
  backend_endpoint: string | null;
  backend_session_id: string | null;
  pull_sources: string[];
  created_at: number;
  updated_at: number;
  last_seen: number;
  expires_at: number;
}

function toLegacySession(session: {
  sessionId: string;
  ppid: number | null;
  pid: number | null;
  startTime: number | null;
  cwd: string | null;
  label: string | null;
  title: string | null;
  notify: boolean;
  state: string;
  nvimSocket: string | null;
  backendKind: string | null;
  backendProtocolVersion: number | null;
  backendEndpoint: string | null;
  backendAuthToken: string | null;
  backendSessionId: string | null;
  pullSources: string[];
  createdAt: number;
  updatedAt: number;
  lastSeen: number;
  expiresAt: number;
}): LegacySession {
  return {
    session_id: session.sessionId,
    ppid: session.ppid,
    pid: session.pid,
    start_time: session.startTime,
    cwd: session.cwd,
    label: session.label,
    title: session.title,
    notify: session.notify,
    state: session.state,
    nvim_socket: session.nvimSocket,
    backend_kind: session.backendKind,
    backend_protocol_version: session.backendProtocolVersion,
    backend_endpoint: session.backendEndpoint,
    // Exposed so the pigeon-id <-> goose-id mapping is discoverable after the
    // registration response has scrolled away. Without it the only way to learn
    // which goose session a pigeon id refers to is to open the sqlite file,
    // which is a poor answer when the reason you are asking is that something
    // has gone wrong. NULL for opencode sessions and for legacy goose rows,
    // where the two ids are the same thing.
    backend_session_id: session.backendSessionId,
    pull_sources: session.pullSources,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
    last_seen: session.lastSeen,
    expires_at: session.expiresAt,
  };
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  return (await request.json()) as Record<string, unknown>;
}

function maybeNumber(value: unknown): number | undefined {
  if (value) {
    return Number(value);
  }
  return undefined;
}

export interface SwarmSendFields {
  from: string;
  to: string | null;
  channel: string | null;
  kind: string;
  priority: Priority;
  replyTo: string | null;
  payload: string;
  callerMsgId: string | null;
}

export type ParseSwarmSendBodyResult =
  | { ok: true; fields: SwarmSendFields }
  | { ok: false; response: Response };

export function parseSwarmSendBody(
  body: Record<string, unknown>,
  defaultKind = "chat",
): ParseSwarmSendBodyResult {
  const from = typeof body.from === "string" ? body.from : "";
  const to = typeof body.to === "string" ? body.to : null;
  const channel = typeof body.channel === "string" ? body.channel : null;
  const kind = typeof body.kind === "string" ? body.kind : defaultKind;
  const priority = (typeof body.priority === "string" ? body.priority : "normal") as Priority;
  const replyTo = typeof body.reply_to === "string" ? body.reply_to : null;
  const payload = typeof body.payload === "string" ? body.payload : "";
  const callerMsgId = typeof body.msg_id === "string" ? body.msg_id : null;

  if (typeof body.kind === "string" && body.kind.startsWith("swarm.")) {
    return {
      ok: false,
      response: Response.json(
        { error: "kind cannot start with 'swarm.' (reserved for pigeon-generated messages)" },
        { status: 400 },
      ),
    };
  }

  // Reserve ':' in the msg_id namespace, for the same reason `kind` reserves
  // the "swarm." prefix directly above.
  //
  // Durable operational_alerts are deduped by a UNIQUE index on ref_msg_id
  // ALONE, and pigeon keys its OWN alerts on ':'-delimited synthetic refs
  // ("wake-lost:<msgId>", "watchdog-stall:<ts>") precisely so they cannot
  // occupy the dedupe slot belonging to a real message. That separation is
  // only structural if a msg_id can never contain ':'. Without this guard it
  // was merely conventional: msg_id is accepted verbatim from the request
  // body, so a caller minting "wake-lost:msg_real" takes the slot belonging
  // to real row msg_real's payload-carrying alert — and enqueue's ON CONFLICT
  // DO NOTHING drops it SILENTLY, since callers discard the return value.
  // That is the exact silent loss this alert exists to prevent.
  //
  // Costs nothing real: every msg_id pigeon has ever minted is
  // `msg_<base36>_<uuid8>` (daemon ids.ts and the plugin agree), and all 745
  // rows in the production DB match it with zero colons.
  if (callerMsgId !== null && callerMsgId.includes(":")) {
    return {
      ok: false,
      response: Response.json(
        {
          error:
            "msg_id cannot contain ':' (reserved as pigeon's alert-reference delimiter)",
        },
        { status: 400 },
      ),
    };
  }

  // Reserve 'pigeon' as a sender id: pigeon is the daemon's own sender id for
  // system notices (e.g. delivery.failed); a client given the shared token
  // must not be able to forge one. Reject any variation in whitespace or case.
  if (from.trim().toLowerCase() === "pigeon") {
    return {
      ok: false,
      response: Response.json(
        { error: "from cannot be 'pigeon' (reserved for pigeon-generated system notices)" },
        { status: 400 },
      ),
    };
  }

  if (!from) return { ok: false, response: Response.json({ error: "from is required" }, { status: 400 }) };
  if (!to && !channel) return { ok: false, response: Response.json({ error: "to or channel is required" }, { status: 400 }) };
  if (to && channel) return { ok: false, response: Response.json({ error: "exactly one of to or channel must be set" }, { status: 400 }) };
  if (to && !/^(ses|gse)_[A-Za-z0-9_-]+$/.test(to)) {
    return {
      ok: false,
      response: Response.json(
        { error: "to must be a session id starting with 'ses_' or 'gse_'" },
        { status: 400 },
      ),
    };
  }
  if (!payload) return { ok: false, response: Response.json({ error: "payload is required" }, { status: 400 }) };
  if (payloadHasCloseTag(payload)) {
    return {
      ok: false,
      response: Response.json(
        {
          error:
            "payload must not contain the literal </swarm_message> close tag",
        },
        { status: 400 },
      ),
    };
  }

  return {
    ok: true,
    fields: {
      from,
      to,
      channel,
      kind,
      priority,
      replyTo,
      payload,
      callerMsgId,
    },
  };
}

const MAX_NOTIFICATION_ID_LENGTH = 128;
const NOTIFICATION_ID_CHARSET = /^[A-Za-z0-9_:.-]+$/;

/**
 * Validate a CLIENT-supplied stop notification id.
 *
 * The id becomes the outbox PRIMARY KEY, so it must be scoped to the session that sent
 * it. A key naming a different session would hit that session's row on the pre-check,
 * come back "already queued", and the caller would mark its own notification delivered
 * -- losing it silently. Requiring the `s:<sessionId>:` prefix makes cross-session
 * collision unrepresentable rather than merely unlikely.
 *
 * Returns undefined (server mints its own id) rather than rejecting the request: the
 * plugin treats 4xx as terminal and would DROP the notification, so a validation bug
 * here would recreate the exact failure this key exists to fix. Fail toward delivery.
 */
function parseStopNotificationId(val: unknown, sessionId: string): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string" || val === "") {
    console.warn(`[stop] ignoring non-string notification_id sessionId=${sessionId}`);
    return undefined;
  }
  const prefix = `s:${sessionId}:`;
  if (
    !val.startsWith(prefix) ||
    val.length <= prefix.length ||
    val.length > MAX_NOTIFICATION_ID_LENGTH ||
    !NOTIFICATION_ID_CHARSET.test(val)
  ) {
    console.warn(
      `[stop] ignoring invalid notification_id sessionId=${sessionId} notificationId=${val.slice(0, MAX_NOTIFICATION_ID_LENGTH)}`,
    );
    return undefined;
  }
  return val;
}

/**
 * The slice of SessionTagResolver the app needs. Structural so tests can pass a
 * literal, and so the notification path cannot accidentally await a refresh:
 * `get` is synchronous by type.
 */
export interface TagLookup {
  get(sessionId: string): string | null;
  warm(sessionId: string): void;
}

export interface AppOptions {
  nowFn?: () => number;
  tagLookup?: TagLookup;
  notifier?: StopNotifier;
  onSessionStart?: (sessionId: string, notify: boolean, label?: string | null) => Promise<WorkerResult | void> | void;
  onSessionDelete?: (sessionId: string) => Promise<void> | void;
  machineId?: string;
  authToken?: string;
  isSchedulerRunning?: () => boolean;
  /**
   * Session -> forum-topic lookup for `POST /alert` link buttons. Absent on a
   * host with no worker connection; `links` is then ignored (fail open).
   */
  lookupTopics?: TopicLookup;
  /** Bound on `lookupTopics` per alert. Test seam; production uses the default. */
  alertLinkTimeoutMs?: number;
  /**
   * Find-or-create a caller-keyed forum topic for `POST /alert` `topic`. Absent
   * on a host with no worker connection; `topic` is then ignored (General).
   */
  resolveNamedTopic?: NamedTopicResolver;
  /** Bound on `resolveNamedTopic` per alert. Test seam. */
  alertTopicTimeoutMs?: number;
  /** Bound on `bindNamedTopic` and `unbindNamedTopic`. Test seam. */
  bindTimeoutMs?: number;
  /**
   * Bind a named topic to a session on `POST /session-start`.
   * Absent on a host with no worker connection.
   */
  bindNamedTopic?: (
    req: { sessionId: string; key: string; name: string },
    signal?: AbortSignal,
  ) => Promise<{ messageThreadId: number }>;
  /**
   * Unbind a session from its named topic on `POST /session-unbind`.
   * Absent on a host with no worker connection.
   */
  unbindNamedTopic?: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<{ unbound: number }>;
  /**
   * Look up live goose runner queue/busy/steer state for a session.
   * Used by `POST /swarm/send` and `GET /swarm/queue` (pigeon-76dr).
   */
  gooseQueueStatus?: (sessionId: string) => GooseQueueSnapshot | undefined;
  /**
   * Deliver a prompt to a registered goose-acp session as a pigeon-owned turn
   * (`POST /goose/sessions/:id/prompt`, pigeon-j1x8).
   */
  goosePrompt?: (
    session: SessionRecord,
    commandId: string,
    prompt: string,
  ) => Promise<DeliverOutcome>;
  /**
   * Dismiss queued (non-active) items from a live goose runner
   * (`POST /goose/sessions/:id/queue/ack`, pigeon-j1x8).
   */
  gooseDismissQueued?: (sessionId: string, commandIds: readonly string[]) => string[];
  /**
   * The worker's `GET /sessions/remote`, for `GET /swarm/remote-sessions` (pigeon-k0qn.9).
   * Absent on a host with no worker connection; the route then answers 503 `no_worker`.
   */
  listRemoteSessions?: (limit: number | undefined, signal: AbortSignal) => Promise<RemoteSessionsResult>;
  /** Bound on `listRemoteSessions`. Test seam; production uses REMOTE_SESSIONS_TIMEOUT_MS. */
  remoteSessionsTimeoutMs?: number;
  /** `PIGEON_SWARM_RELAY_SEND=1`: reported by `/swarm/remote-sessions` as `relay_send`. */
  swarmRelaySend?: boolean;
  /**
   * Look up which machine owns a session from the worker (pigeon honk-9qf.29 Task P6).
   */
  lookupSessionOwner?: (id: string, signal: AbortSignal) => Promise<{ machineId: string } | null>;
  /** Bound on `lookupSessionOwner`. Test seam; defaults to REMOTE_GOOSE_LOOKUP_TIMEOUT_MS (3s). */
  lookupSessionOwnerTimeoutMs?: number;
  /**
   * The remote launch requester (pigeon-k0qn.17) for `POST /swarm/launch`.
   * Absent on a host with no worker connection or when remote launch is not configured;
   * the route then answers 503 `no_worker`.
   */
  remoteLaunch?: RemoteLaunchRequester;
  /**
   * Session rename options for `POST /sessions/:id/rename`.
   */
  sessionRename?: Omit<SessionRenameDeps, "storage"> & { storage?: StorageDb };
  /**
   * Optional read-only lookup for the model a goose session used on its latest turn.
   * Wired to `lookupGooseSessionModel` in index.ts; omitted in tests that do not
   * want to touch the host's goose sessions.db.
   */
  lookupGooseModel?: (backendSessionId: string) => string | undefined;
  /**
   * Optional read-only fallback lookup for a turn's assistant reply text in
   * goose's `sessions.db` when honkd emits `turn.ended` without `final_text`
   * (e.g., side-connection export timeout on a large session). Wired to
   * `lookupGooseSessionTurnText` in index.ts; omitted in tests that do not want
   * to touch the host's goose sessions.db.
   */
  lookupGooseTurnText?: (backendSessionId: string, promptText: string) => string | undefined;
  /**
   * Tap invoked on every validated `POST /goose/turn-event` BEFORE `getByBackendSessionId`,
   * `notify=false`, and `own_turn` filters so remote-launched sessions relay all turns back
   * to their launching machine (eng-agent-platform-ul4.30).
   */
  onGooseTurnEvent?: (ev: RawHookTurnEvent) => void;
  /**
   * Best-effort, non-blocking worker registration for `POST /goose/swarm-mailbox`
   * (pigeon-whix) so `notify: false` honk chat sessions are reachable by cross-machine
   * swarm mail from creation without waiting for an outbound relay.
   */
  markGooseRemoteReachable?: {
    register(sessionId: string): Promise<unknown>;
    forget?(sessionId: string): void;
  };
}

/** Bound on the worker call behind `GET /swarm/remote-sessions`. An agent is waiting on it. */
export const REMOTE_SESSIONS_TIMEOUT_MS = 5_000;

/**
 * Bound on binding and unbinding named topics. Distinct from the 3s alert topic budget
 * because the worker may make 1-2 chat calls (reopen hourly, create on first use).
 */
export const BIND_TIMEOUT_MS = 8_000;

type BindOutcome = { bound: true } | { bound: false; error: string };

/**
 * Floor on the send bound for a links-bearing `/alert`, so a lookup that ate
 * most of the budget still leaves the chat a real chance to answer.
 */
const ALERT_MIN_SEND_MS = 1_000;

export function createApp(storage: StorageDb, options: AppOptions = {}) {
  const nowFn = options.nowFn ?? Date.now;
  const notifier = options.notifier;
  const onSessionStart = options.onSessionStart;
  const onSessionDelete = options.onSessionDelete;
  const opts = options;

  /**
   * The bind half shared by `/session-start` (pull sessions) and
   * `/goose/sessions` (goose-acp sessions), after each route's own eligibility
   * checks.
   *
   * With `pin` (goose-acp only), the key is mirrored onto the local row, which
   * exempts it from the 7-day reaper and has the reaper keep its worker row
   * alive. The pin is written BEFORE the worker call and kept on any failure,
   * because a failed call is not proof of no binding: the worker writes the
   * binding as its last step, so a timeout or a reset after that point leaves
   * a bound session that an unpinned row would lose at 7 days. Only success
   * moves the key off a previous holder (a rotation). A pin left by a bind that
   * never succeeds lasts until the caller retries or deletes the row.
   *
   * Pull sessions are not pinned: they re-register on every episode, so they
   * never go stale while their client lives, and pinning them would only make
   * an abandoned mailbox immortal.
   */
  async function bindTopicToSession(
    sessionId: string,
    topic: { key: string; name: string },
    workerRegOk: boolean,
    pin: boolean,
  ): Promise<BindOutcome> {
    if (!workerRegOk) return { bound: false, error: "worker registration failed" };
    if (!opts.bindNamedTopic) return { bound: false, error: "no worker connection" };
    if (pin) storage.sessions.pinTopicKey(sessionId, topic.key, nowFn());

    const timeoutMs = opts.bindTimeoutMs ?? BIND_TIMEOUT_MS;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(`timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      const inFlight = opts.bindNamedTopic(
        { sessionId, key: topic.key, name: topic.name },
        controller.signal,
      );
      await Promise.race([inFlight, deadline]);
    } catch (err) {
      if (timedOut) return { bound: false, error: "bind timed out" };
      const msg = err instanceof Error ? err.message : String(err);
      return { bound: false, error: `bind failed: ${msg}` };
    } finally {
      clearTimeout(timer);
    }
    if (pin) storage.sessions.setBoundTopicKey(sessionId, topic.key, nowFn());
    return { bound: true };
  }

  async function handleMirrorBody(
    body: Record<string, unknown>,
    mirrorOpts?: { setAnchor?: boolean },
  ): Promise<Response> {
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId
        ? body.sessionId
        : typeof body.session_id === "string"
          ? body.session_id
          : "";
    if (!sessionId) {
      return Response.json({ error: "sessionId is required" }, { status: 400 });
    }

    const messageId =
      typeof body.messageId === "string" && body.messageId
        ? body.messageId
        : typeof body.message_id === "string"
          ? body.message_id
          : "";
    if (!messageId) {
      return Response.json({ error: "messageId is required" }, { status: 400 });
    }

    const text = typeof body.text === "string" ? body.text : "";
    const now = nowFn();
    const hash = hashPrompt(text);

    // Consume BEFORE the whitespace check, so that "an injected prompt is consumed exactly
    // once" holds for every text shape rather than every text shape except whitespace.
    //
    // This is hygiene, not a bug fix, and the distinction was corrected after review. It is
    // tempting to say the leaked count "suppresses a later identical prompt for 15 minutes",
    // and pigeon-pre9 and the first version of this comment both said so — but hashPrompt is
    // a raw sha256 with no normalisation, so a later prompt with the same hash is also
    // whitespace-only and is dropped by the !text.trim() check regardless of any count. A
    // whitespace-hash count can never change a mirroring decision. What the reorder actually
    // buys is that the row is freed when its echo arrives instead of lingering to the TTL
    // sweep, and that a future caller of consume() cannot inherit a shape-dependent rule.
    //
    // payloadHasCloseTag is a BACKSTOP, not the primary test. injected_prompts is
    // authoritative and hash-exact; the envelope catches the one case it misses --
    // a record that expired (INJECTED_PROMPTS_TTL_MS, 15 min) before the echo
    // arrived, where consume() returns false past the cutoff. How often that
    // happens is UNQUANTIFIED and deliberately not asserted here: it depends on
    // whether opencode creates the user-message row at prompt_async receipt or at
    // turn dequeue, which is not knowable from this repo. The envelope boundary
    // cannot be forged by payload content (envelope.ts rejects a close tag at both
    // enqueue and render), so it is safe to trust.
    //
    // This also closes a latent mirror leak: such a turn previously posted to
    // the chat as a 🧑 human message. Pinned by the "neither clears nor mirrors an
    // enveloped turn" test.
    //
    // Residual: a human who pastes a literal close tag into a prompt gets neither
    // mirror nor clear. Self-heals on their next turn.
    const wasInjected = storage.injectedPrompts.consume(sessionId, hash, now);

    // ANCHOR EVERY USER TURN, injected or not, ABOVE the early return below.
    //
    // This used to sit under that return, next to markAllRead, on the reasoning
    // that an injected prompt is not evidence a human was present. That reasoning
    // is sound and it is about the WRONG QUESTION. Presence decides whether to
    // CLEAR a badge; an anchor answers "where does this turn begin", and an
    // injected turn begins somewhere just as surely as a typed one.
    //
    // The cost of conflating them was measured on the live daemon: opencode-launch
    // records its own launch prompt as injected, sendPrompt records every chat
    // reply, and swarm messages carry an envelope -- so a headless worker's every
    // turn was excluded and it could never be jumped to at all. 155 of 239 sessions
    // with unread had no anchor, and the largest single group were sessions whose
    // only turns arrived by exactly these routes.
    //
    // PLACEMENT IS LOAD-BEARING, and now in the opposite direction from the clear:
    //  - ABOVE the early return, or injected turns get no anchor (the bug).
    //  - markAllRead must STAY BELOW it. Hoisting the two together would mark a
    //    badge read that no human saw, and the watermark is a MAX() upsert, so it
    //    cannot be walked back. Pinned by the two "still does/does NOT clear" tests.
    //
    // Whitespace-only turns are still excluded, for a different reason than before:
    // a blank turn has no renderable box, so an anchor on it cannot be scrolled to,
    // and recording it would replace a usable older anchor with one that resolves
    // to nothing -- landing the reader at the bottom, the failure this removes.
    const shouldSetAnchor = mirrorOpts?.setAnchor !== false;
    if (text.trim() && shouldSetAnchor) {
      storage.sessions.setLastHumanMsgId(sessionId, messageId, now);
    }

    if (wasInjected || !text.trim() || payloadHasCloseTag(text)) {
      return Response.json({ mirrored: false });
    }

    // A user-role turn the daemon did not inject. Authoring a turn is evidence of
    // having read what preceded it, so advance the read watermark.
    //
    // SAY WHAT THIS ACTUALLY ESTABLISHES, which is provenance, not presence.
    // It is tempting to write "a human typed this into the TUI"; ancillary-gate.ts
    // refutes that in terms, and it is the same trap that let lgtm's launch prompt
    // mirror into the chat: /mirror sees any user-role message absent from
    // injected_prompts, and a session started outside the daemon (opencode-launch,
    // `opencode run`, a peer driving the serve API) produces exactly that.
    // Residual, accepted: such a turn clears a badge no human saw. It is bounded
    // to sessions that ALREADY have unread events -- a launch prompt is normally a
    // session's first event, where markAllRead no-ops on the empty ledger -- and it
    // costs a bookmark, not content.
    //
    // PLACEMENT IS LOAD-BEARING, in both directions:
    //  - BELOW the early-return above, or injected prompts would clear.
    //  - ABOVE shouldEmitAncillaryFor, or a session with notify-policy
    //    'none'/'errors-only' would never clear. Badge state and the chat delivery
    //    policy are unrelated concerns and must not be coupled.
    // Both directions are pinned by tests in mirror-route.test.ts.
    //
    // The chat half of this behaviour is NOT here -- it lives at
    // poller.dispatch (#125), which fires for every DISPATCHABLE command before its
    // handler runs (unknown command types return earlier without clearing, so
    // version skew does not clear). Do not add a second chat clear here.
    storage.sessionEvents.markAllRead(sessionId, now);

    // A session declared quiet (lgtm's automated reviews) must not mirror its
    // prompts. Without this, lgtm's own launch prompt -- a user-role message the
    // daemon never injected and so never suppressed -- posts into the chat AND
    // creates the topic, defeating the Stop suppression it sits beside.
    if (!shouldEmitAncillaryFor(storage, sessionId, now)) {
      console.log(`[mirror] quieted sessionId=${sessionId} reason=origin`);
      return Response.json({ mirrored: false, reason: "quiet_origin" });
    }

    const session = storage.sessions.get(sessionId);
    if (session) {
      storage.sessions.touch(sessionId, now);
    }

    const label = displayName({
      title: session?.title,
      label: session?.label,
      boundTopicKey: session?.boundTopicKey,
      sessionId,
    });

    const header = new ChatMessageBuilder().append(`🧑 ${label}`).build();
    const bodyMsg = new ChatMessageBuilder().append(text).build();
    const footer = new ChatMessageBuilder().build();

    const chunks = splitChatMessage(header, bodyMsg, footer);
    const notificationId = `m:${sessionId}:${messageId}`;
    const notificationPayload = {
      messages: chunks.map((c) => ({ text: c.text, entities: c.entities })),
      replyMarkup: undefined,
      notificationId,
      title: session?.title ?? undefined,
      dir: session?.cwd ?? undefined,
      threaded: true,
    };

    storage.outbox.upsert(
      {
        notificationId,
        sessionId,
        requestId: `mirror-${sessionId}-${messageId}`,
        kind: "mirror",
        payload: JSON.stringify(notificationPayload),
        token: "",
        // This turn IS its own anchor. `mirror` is uncounted, so this row is
        // never the badge's oldest-uncleared -- but it is still written, both
        // for uniformity and because a mirror row DOES sit above the watermark
        // (markAllRead ran above, before this row exists), so a phase-2 query
        // that forgets the kind filter would otherwise find a null anchor.
        anchorMsgId: messageId,
        excerpt: excerptOf(text),
      },
      now,
    );

    return Response.json({ mirrored: true });
  }

  async function handleStopBody(
    body: Record<string, unknown>,
    stopOpts?: { afterNotificationId?: string | null },
  ): Promise<Response> {
    const sessionId = typeof body.session_id === "string" ? body.session_id : "";
    if (!sessionId) {
      console.log(`[stop] rejected: missing session_id`);
      return Response.json({ error: "session_id is required" }, { status: 400 });
    }

    const session = storage.sessions.get(sessionId);
    if (!session) {
      console.log(`[stop] rejected: session not found sessionId=${sessionId}`);
      return Response.json({ error: "Session not found" }, { status: 404 });
    }

    // Idempotency FIRST, before any side effect. A retry carries the payload it was
    // enqueued with, so re-running touch/setTitle/policy below would let a stale
    // payload move session state (and would re-read a policy that may have flipped
    // since the first attempt). Answering a retry is a pure read.
    const clientNotificationId = parseStopNotificationId(body.notification_id, sessionId);
    if (clientNotificationId) {
      const already = storage.outbox.getByNotificationId(clientNotificationId);
      if (already) {
        console.log(
          `[stop] already queued sessionId=${sessionId} notificationId=${clientNotificationId}`,
        );
        return Response.json(
          {
            ok: true,
            deliveryState: already.state === "sent" ? "sent" : "queued",
            notificationId: clientNotificationId,
          },
          { status: already.state === "sent" ? 200 : 202 },
        );
      }
    }

    storage.sessions.touch(sessionId, nowFn());

    if (!session.notify) {
      console.log(`[stop] skipped: notify=false sessionId=${sessionId}`);
      return Response.json({ ok: true, notified: false, reason: "notify=false" });
    }

    const message = typeof body.message === "string" ? body.message : null;
    const summary = typeof body.summary === "string" ? body.summary : null;
    const event = typeof body.event === "string" ? body.event : "Stop";
    const label = typeof body.label === "string" ? body.label : null;
    const requestTitle = parseTitle(body.title);
    const errorKind = typeof body.error_kind === "string" ? body.error_kind : null;

    if (requestTitle !== undefined) {
      storage.sessions.setTitle(sessionId, requestTitle, nowFn());
    }
    const effectiveTitle = requestTitle ?? session.title;

    const resolved = resolveEffectivePolicy(storage, sessionId, nowFn(), "stop");
    const effectivePolicy = resolved.policy;

    let decision: NotifyDecision;
    try {
      decision = decideNotify({
        event,
        policy: effectivePolicy,
        title: effectiveTitle,
        errorKind,
      });
    } catch (err) {
      console.error(`[stop] notify decision failed sessionId=${sessionId}, delivering:`, err);
      decision = { deliver: true, layer: "default" };
    }

    if (!decision.deliver) {
      console.log(
        `[stop] quieted sessionId=${sessionId} event=${event} title="${effectiveTitle}" ` +
        `layer=${decision.layer} origin=${resolved.origin ?? "-"}`,
      );
      return Response.json({ ok: true, notified: false, reason: `quiet_${decision.layer}` });
    }

    const now = nowFn();
    // Server-minted fallback. It dedupes with nothing (the timestamp differs on every
    // request), which is exactly why a client key exists -- keep this only for a
    // plugin too old to send one, or one whose key failed validation.
    const notificationId = clientNotificationId ?? `s:${sessionId}:${now}`;

    // Generate token for reply routing
    const token = generateToken();
    storage.sessionTokens.mint({
      token,
      sessionId,
      chatId: "",
      context: { event, summary: (message || summary || "Task completed").slice(0, 200) },
    }, now);

    // Format notification for the outbox
    const notification = formatChatNotification({
      event,
      tag: opts.tagLookup?.get(sessionId) ?? null,
      label: displayName({ title: effectiveTitle, label: label || session.label, boundTopicKey: session.boundTopicKey, sessionId }),
      summary: message || summary || "Task completed",
      cwd: session.cwd,
      token,
      machineId: opts.machineId,
      sessionId,
    });

    const chunks = splitChatMessage(notification.header, notification.body, notification.footer);
    // A body with a pipe table also gets the whole notification as rich markdown
    // (pigeon-p909). The plain chunks stay: they are the worker's fallback, and what a worker
    // that predates rich sends. Stop notifications carry no buttons, so the single rich
    // message loses nothing the last plain chunk would have carried.
    // A goose turn is offered rich whatever it contains (pigeon-6mkr): goose agents write
    // markdown and nothing strips it, unlike opencode's plugin. All goose stops (hook turns,
    // runner turns, runner notices) come through here on a goose-acp session.
    // The markdown is always Slack's dialect and says so (pigeon-4ogz.5): the worker sends rich
    // only to a target whose dialect matches, and plain otherwise.
    const richMarkdown = buildRichMarkdown(notification.header, notification.body, notification.footer, {
      requireTable: session.backendKind !== GOOSE_BACKEND_KIND,
    });
    // Files the turn produced (pigeon-4ogz.23). Parked, not uploaded: the outbox sender uploads
    // them to R2 before the first send, because the plugin gives this route 3s.
    const parsedMedia = parseStopMedia(body.media);
    if (parsedMedia.skipped.length > 0) {
      console.warn(
        `[stop] media skipped sessionId=${sessionId} notificationId=${notificationId} ` +
        parsedMedia.skipped.map((s) => `${s.filename ?? "?"}:${s.reason}`).join(","),
      );
    }
    const notificationPayload = {
      messages: chunks.map(c => ({ text: c.text, entities: c.entities })),
      replyMarkup: notification.replyMarkup,
      notificationId,
      title: effectiveTitle ?? undefined,
      dir: session.cwd ?? undefined,
      threaded: true,
      ...(richMarkdown !== null ? { rich: { markdown: richMarkdown, dialect: "slack" as const } } : {}),
      ...(parsedMedia.media.length > 0 ? { mediaPending: parsedMedia.media } : {}),
    };

    // The goose runner's answer to a swarm message (s:<sid>:swarm-<msgId>) waits behind that
    // message's notice (w:<msgId>), which the swarm sub-budget can defer: posted first, the
    // answer sits above the request and the topic ends on what looks unanswered (pigeon-mwtg).
    // Suffixed ids of the same turn (`:stalled`) wait too. Derived from the notice row of this
    // same session, never taken from the body. It only holds while the notice is queued/sending
    // (at most AFTER_HOLD_MAX_MS), so an absent, quieted or failed one holds nothing.
    const swarmAnswerPrefix = `s:${sessionId}:swarm-`;
    const swarmNotice = notificationId.startsWith(swarmAnswerPrefix)
      ? storage.outbox.getByNotificationId(
          `w:${notificationId.slice(swarmAnswerPrefix.length).split(":")[0]}`,
        )
      : null;
    const afterNotificationId =
      stopOpts?.afterNotificationId ??
      (swarmNotice?.sessionId === sessionId ? swarmNotice.notificationId : null);

    // Queue in outbox — OutboxSender will deliver with retry
    storage.outbox.upsert({
      notificationId,
      sessionId,
      requestId: `stop-${now}`,
      kind: "stop",
      payload: JSON.stringify(notificationPayload),
      token,
      anchorMsgId: session.lastHumanMsgId ?? null,
      // Precedence MUST match what the notification actually renders, a few
      // lines above: `message || summary || "Task completed"`. An excerpt that
      // disagrees would make the drill-down show different text than the
      // chat message it refers to.
      excerpt: excerptOf(message || summary || "Task completed"),
      afterNotificationId,
    }, now);

    // Mirrors the `[stop] quieted` line above on purpose. Without event/origin/policy
    // here, a DELIVERY from a session carrying a quiet policy is ambiguous in the logs
    // between "a genuine non-abort Error, which errors-only delivers by design" and "a Stop leaked
    // past the origin layer" -- and the origin layer is now the ONLY suppression layer, so this
    // line is the sole audit trail for that distinction. Do not drop these fields: the
    // quiet-title soak they were added for is over, but the leak question they answer is
    // permanent. `policy` is the EFFECTIVE policy (post-TTL), so an expired quiet row reads
    // policy=all here and is explained by the `automated quiet expired` line above.
    // Placeholders are "-" so the fields are always present and greppable. (pigeon-2z5w)
    console.log(`[stop] queued sessionId=${sessionId} event=${event} notificationId=${notificationId} origin=${resolved.origin ?? "-"} policy=${effectivePolicy ?? "-"} label=${displayName({ title: effectiveTitle, label: label || session.label, boundTopicKey: session.boundTopicKey, sessionId })}`);
    return Response.json({ ok: true, deliveryState: "queued", notificationId }, { status: 202 });
  }

  // Bounded in-memory idempotency cache for POST /goose/sessions/:id/prompt so
  // a retried launch after a fast turn completion (even on notify=false) does
  // not re-send the launch prompt (pigeon-j1x8).
  const RECENT_LAUNCH_PROMPT_TTL_MS = 15 * 60 * 1000;
  const RECENT_LAUNCH_PROMPT_MAX = 1000;
  const recentLaunchPrompts = new Map<string, number>();
  type LaunchDeliveryResult =
    | { ok: true; mode: string; runId?: string }
    | { ok: false; status: number; body: Record<string, unknown> };
  const inFlightLaunchPrompts = new Map<string, Promise<LaunchDeliveryResult>>();

  function pruneRecentLaunchPrompts(now: number): void {
    for (const [k, exp] of recentLaunchPrompts) {
      if (exp <= now) recentLaunchPrompts.delete(k);
    }
    while (recentLaunchPrompts.size > RECENT_LAUNCH_PROMPT_MAX) {
      const oldest = recentLaunchPrompts.keys().next().value;
      if (oldest === undefined) break;
      recentLaunchPrompts.delete(oldest);
    }
  }

  return async function handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);

    const authFailure = checkAuth(request, url, options.authToken);
    if (authFailure) return authFailure;

    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true, service: "pigeon-daemon" });
      }

      if (request.method === "GET" && url.pathname === "/outbox/stats") {
        return Response.json(storage.outbox.getStats(nowFn()));
      }

      if (request.method === "POST" && url.pathname === "/alert") {
        const body = await readJsonBody(request);
        const text = typeof body.text === "string" ? body.text : "";
        const severityRaw = typeof body.severity === "string" ? body.severity : "info";
        const severity: "info" | "warning" | "error" =
          severityRaw === "error" || severityRaw === "warning" ? severityRaw : "info";

        if (!text) {
          return Response.json({ error: "text is required" }, { status: 400 });
        }

        if (!notifier?.sendPlainAlert) {
          return Response.json({ error: "alerting not configured" }, { status: 503 });
        }

        // Optional link buttons and named topic. Both are resolved BEFORE the send,
        // in parallel, and neither ever throws: a bad `links`/`topic` or an
        // unreachable worker yields no keyboard / General, never a 4xx/5xx.
        // When neither applies the call below is made with exactly
        // (text, severity), so a plain alert is unchanged on the wire.
        //
        // Time spent resolving is charged against the send's own bound, so an
        // enriched alert answers within about the same PLAIN_ALERT_TIMEOUT_MS as a
        // plain one (callers size their HTTP timeout to it). Not nowFn: this is
        // elapsed wall time, not a business timestamp.
        const startedAt = Date.now();
        const remaining = () =>
          Math.max(ALERT_MIN_SEND_MS, PLAIN_ALERT_TIMEOUT_MS - (Date.now() - startedAt));
        // A Slack thread to answer in (pigeon-9dnz): the ts of a message in the topic's channel,
        // as a pull row gave it. Only with a topic; malformed is the caller's error. The pattern
        // matches the worker's /messages/send check (messages.ts isSlackTs): keep them equal, or
        // the worker's 400 reads as a broken worker and the alert goes direct.
        if (body.thread_ts !== undefined && body.thread_ts !== null && (typeof body.thread_ts !== "string" || !/^\d{1,12}\.\d{1,6}$/.test(body.thread_ts))) {
          return Response.json({ error: "invalid_thread_ts" }, { status: 400 });
        }
        if (typeof body.thread_ts === "string" && body.topic === undefined) {
          return Response.json({ error: "thread_ts needs a topic" }, { status: 400 });
        }
        if (body.quotable !== undefined && body.quotable !== null && typeof body.quotable !== "boolean") {
          return Response.json({ error: "invalid_quotable" }, { status: 400 });
        }
        const quotable = body.quotable === true;
        let threadTs = typeof body.thread_ts === "string" ? body.thread_ts : undefined;
        const strict = body.strict_topic === true && body.topic !== undefined;
        const topic = body.topic === undefined ? undefined : parseAlertTopic(body.topic);
        if (strict && !topic) {
          return Response.json({ error: "invalid_topic" }, { status: 400 });
        }
        const [keyboard, resolvedTopic] = await Promise.all([
          body.links === undefined
            ? undefined
            : resolveAlertKeyboard(body.links, opts.lookupTopics, opts.alertLinkTimeoutMs),
          topic ? resolveAlertTopic(topic, opts.resolveNamedTopic, opts.alertTopicTimeoutMs) : undefined,
        ]);

        if (strict && !resolvedTopic) {
          return Response.json({ error: "topic_unavailable" }, { status: 502 });
        }

        if (!keyboard && !resolvedTopic) {
          try {
            await notifier.sendPlainAlert(text, severity);
            return new Response(null, { status: 204 });
          } catch (err) {
            return Response.json({ error: String(err) }, { status: 502 });
          }
        }

        // Fallback ladder. Only a chat 400 is retried: it means nothing was
        // posted. A timeout or 5xx has an unknown outcome and is NOT retried, to
        // avoid a duplicate post. Rungs: recreate a deleted topic once; drop the
        // buttons; move to General (buttons restored); drop the buttons again.
        // The topic is dropped at most once and never restored, so this ends at
        // a plain alert in General after at most five sends (six when a
        // thread_ts is unthreaded first, pigeon-9dnz).
        let replyMarkup = keyboard;
        let thread = resolvedTopic?.messageThreadId;
        // The chat the worker says the topic is in (pigeon-4ogz.5). Only a Slack address is
        // passed on (the worker only hands out those). Dropped together with the thread.
        const slackChat = (t: { chatId?: string } | undefined) =>
          t?.chatId?.startsWith("slack:") ? t.chatId : undefined;
        let topicChat = slackChat(resolvedTopic);
        let recreated = false;
        let deliveredVia: "worker" | "direct" | void = undefined;
        try {
          for (;;) {
            try {
              deliveredVia = await notifier.sendPlainAlert(text, severity, {
                ...(replyMarkup ? { replyMarkup } : {}),
                ...(thread !== undefined ? { messageThreadId: thread } : {}),
                ...(thread !== undefined && threadTs !== undefined ? { threadTs } : {}),
                ...(thread !== undefined && topicChat !== undefined ? { chatId: topicChat } : {}),
                timeoutMs: remaining(),
              });
              break;
            } catch (err) {
              if (!(err instanceof ChatSendError && err.status === 400)) throw err;
              // Every provider rejection the worker relays carries an errorClass.
              const gone = err.errorClass === "conversation_gone";
              if (thread !== undefined && !recreated && gone) {
                // The topic was deleted out of band: have the worker drop the
                // stale mapping and make a new one, then try once more in it.
                recreated = true;
                const again = topic
                  ? await resolveAlertTopic(
                      topic,
                      opts.resolveNamedTopic,
                      Math.min(opts.alertTopicTimeoutMs ?? DEFAULT_TOPIC_RESOLVE_TIMEOUT_MS, remaining()),
                      thread,
                    )
                  : undefined;
                if (strict && !again) {
                  return Response.json({ error: "topic_unavailable" }, { status: 502 });
                }
                console.warn(`[alert] topic thread ${thread} not found; ${again ? `recreated as ${again.messageThreadId}` : "posting to General"}`);
                thread = again?.messageThreadId;
                threadTs = undefined; // a new conversation has none of the old one's messages
                topicChat = slackChat(again);
              } else if (threadTs !== undefined && thread !== undefined) {
                // The reply's thread is the likeliest culprit (a locked or non-threadable thread,
                // which the worker relays as a 400): post it in the conversation instead, before
                // touching buttons or the topic. A parent that was deleted is not caught here:
                // Slack may accept that reply and leave it unseen.
                console.warn(`[alert] the chat rejected the alert in thread ${threadTs} (${err.message}); posting it unthreaded`);
                threadTs = undefined;
              } else if (replyMarkup) {
                console.warn(`[alert] the chat rejected the alert with buttons (${err.message}); resending without them`);
                replyMarkup = undefined;
              } else if (thread !== undefined) {
                if (strict) {
                  const detail = err.description ?? err.message;
                  return Response.json({ error: "rejected_in_topic", detail }, { status: 502 });
                }
                // The buttons were already dropped and it still failed, so the
                // topic is the likelier culprit: try General WITH the buttons
                // again before giving them up for good.
                console.warn(`[alert] the chat rejected the alert in its topic (${err.message}); posting to General`);
                thread = undefined;
                replyMarkup = keyboard;
              } else {
                throw err;
              }
            }
          }
        } catch (err) {
          return Response.json({ error: String(err) }, { status: 502 });
        }

        // Record delivered quotable posts (e.g. ./sw say) for honkd /quote (pigeon-bvoy).
        // Only recorded when actually delivered to the named topic via the worker (not
        // fallen back to #alerts via the ladder or direct Slack webhook) and bound to a
        // session. Best-effort: a DB write error never turns a delivered Slack post into a 5xx.
        if (quotable && topic && thread !== undefined && deliveredVia !== "direct") {
          try {
            const bound = storage.sessions.getByBoundTopicKey(topic.key);
            if (bound) {
              storage.quotablePosts.record({
                topicKey: topic.key,
                sessionId: bound.sessionId,
                backendSessionId: bound.backendSessionId,
                text,
                createdAt: nowFn(),
              });
            }
          } catch (err) {
            console.warn(
              `[alert] failed to record quotable post for topic ${topic.key}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        return new Response(null, { status: 204 });
      }

      if (request.method === "POST" && url.pathname === "/swarm/launch") {
        // Refuse browser requests before anything else (pigeon-k0qn.18). A daemon
        // without a token (the Mac today) is otherwise open to any web page in the
        // local browser: a no-cors POST with a text/plain JSON body needs no CORS
        // preflight, and this route starts an agent with a shell on another
        // machine. Browsers always send Origin on a cross-origin POST, and no
        // legitimate caller (the plugin, curl) does. Requiring application/json
        // makes any browser request that omits Origin a preflighted one, which
        // this daemon never answers.
        if (request.headers.get("origin") !== null) {
          return Response.json(
            { error: "browser_request_refused", detail: "requests carrying an Origin header are refused" },
            { status: 403 },
          );
        }
        const contentType = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
        if (contentType !== "application/json") {
          return Response.json(
            { error: "invalid", detail: "Content-Type must be application/json" },
            { status: 415 },
          );
        }
        if (!opts.remoteLaunch) {
          return Response.json({ error: "no_worker" }, { status: 503 });
        }
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return Response.json({ error: "invalid", detail: "invalid JSON body" }, { status: 400 });
        }
        const result = await opts.remoteLaunch.handleRequest(body);
        return Response.json(result.body, { status: result.status });
      }

      if (request.method === "POST" && url.pathname === "/swarm/send") {
        const body = await readJsonBody(request);
        const parsed = parseSwarmSendBody(body, "chat");
        if (!parsed.ok) return parsed.response;

        const f = parsed.fields;
        const msgId = f.callerMsgId ?? makeMsgId();
        const remoteGoose = await shouldAllowRemoteGooseTarget(
          storage,
          f.to,
          f.channel,
          {
            swarmRelaySend: opts.swarmRelaySend,
            machineId: opts.machineId,
            lookupSessionOwner: opts.lookupSessionOwner,
            lookupTimeoutMs: opts.lookupSessionOwnerTimeoutMs,
          },
        );
        if (!remoteGoose.allowed && remoteGoose.error) {
          return Response.json({ error: remoteGoose.error }, { status: 409 });
        }
        const result = bankOrInsertSwarmMessage(
          storage,
          {
            msgId,
            fromSession: f.from,
            toSession: f.to,
            channel: f.channel,
            kind: f.kind,
            priority: f.priority,
            replyTo: f.replyTo,
            payload: f.payload,
            ...(remoteGoose.allowed ? { allowRemoteGoose: true } : {}),
          },
          nowFn(),
        );

        if (result.status === "refused") {
          return Response.json({ error: result.error }, { status: result.statusCode });
        }

        if (result.status === "banked") {
          return Response.json({ accepted: true, msg_id: msgId, banked: true }, { status: 202 });
        }

        const now = nowFn();
        let queue:
          | {
              status: "queued" | "steering";
              depth: number;
              oldest_age_ms: number;
              oldest_queued_at?: number;
            }
          | undefined;
        if (f.to) {
          const targetSession = storage.sessions.get(f.to);
          if (targetSession?.backendKind === GOOSE_BACKEND_KIND && targetSession.backendEndpoint) {
            const snap = options.gooseQueueStatus?.(f.to);
            const inflightRows = storage.gooseInflight.listBySession(f.to);
            const queuedRows = inflightRows.filter((r) => r.state === "queued");
            const hasSentRow = inflightRows.some((r) => r.state === "sent");
            const existingDepth = Math.max(snap?.depth ?? 0, queuedRows.length);
            const oldestCandidates = [snap?.oldestQueuedAt, queuedRows[0]?.createdAt].filter(
              (v): v is number => typeof v === "number",
            );
            const existingOldestQueuedAt =
              oldestCandidates.length > 0 ? Math.min(...oldestCandidates) : null;
            const busy = Boolean(snap?.busy) || hasSentRow;
            const canSteer = Boolean(snap?.canSteer) && existingDepth === 0;
            if (existingDepth > 0 || (busy && !canSteer)) {
              const oldestQueuedAt = existingOldestQueuedAt ?? now;
              queue = {
                status: "queued",
                depth: existingDepth + 1,
                oldest_age_ms: Math.max(0, now - oldestQueuedAt),
                oldest_queued_at: oldestQueuedAt,
              };
            } else if (busy && canSteer) {
              queue = {
                status: "steering",
                depth: 0,
                oldest_age_ms: 0,
              };
            }
          }
        }

        return Response.json(
          { accepted: true, msg_id: msgId, ...(queue ? { queue } : {}) },
          { status: 202 },
        );
      }

      if (request.method === "GET" && url.pathname === "/swarm/queue") {
        const now = nowFn();
        const sessionParam = url.searchParams.get("session")?.trim();
        if (sessionParam) {
          const snap = options.gooseQueueStatus?.(sessionParam);
          const inflightRows = storage.gooseInflight.listBySession(sessionParam);
          const queuedRows = inflightRows.filter((r) => r.state === "queued");
          const hasSentRow = inflightRows.some((r) => r.state === "sent");
          const depth = Math.max(snap?.depth ?? 0, queuedRows.length);
          const oldestCandidates = [snap?.oldestQueuedAt, queuedRows[0]?.createdAt].filter(
            (v): v is number => typeof v === "number",
          );
          const oldestQueuedAt =
            oldestCandidates.length > 0 ? Math.min(...oldestCandidates) : null;
          const busy = Boolean(snap?.busy) || hasSentRow;
          const canSteer = Boolean(snap?.canSteer) && depth === 0;
          return Response.json({
            session_id: sessionParam,
            runner_active: snap !== undefined,
            busy,
            can_steer: canSteer,
            depth,
            oldest_queued_at: oldestQueuedAt,
            oldest_age_ms: oldestQueuedAt !== null ? Math.max(0, now - oldestQueuedAt) : 0,
          });
        }

        const allRows = storage.gooseInflight.listAll();
        const bySession = new Map<string, { depth: number; oldestQueuedAt: number; hasSent: boolean }>();
        for (const r of allRows) {
          const existing = bySession.get(r.sessionId) ?? {
            depth: 0,
            oldestQueuedAt: Number.POSITIVE_INFINITY,
            hasSent: false,
          };
          if (r.state === "queued") {
            existing.depth++;
            if (r.createdAt < existing.oldestQueuedAt) existing.oldestQueuedAt = r.createdAt;
          } else if (r.state === "sent") {
            existing.hasSent = true;
          }
          bySession.set(r.sessionId, existing);
        }
        const sessions = [...bySession.entries()]
          .filter(([, info]) => info.depth > 0)
          .map(([sid, info]) => {
            const snap = options.gooseQueueStatus?.(sid);
            const depth = Math.max(snap?.depth ?? 0, info.depth);
            const oldestCandidates = [
              snap?.oldestQueuedAt,
              Number.isFinite(info.oldestQueuedAt) ? info.oldestQueuedAt : null,
            ].filter((v): v is number => typeof v === "number");
            const oldestQueuedAt =
              oldestCandidates.length > 0 ? Math.min(...oldestCandidates) : null;
            return {
              session_id: sid,
              busy: Boolean(snap?.busy) || info.hasSent,
              can_steer: Boolean(snap?.canSteer) && depth === 0,
              depth,
              oldest_queued_at: oldestQueuedAt,
              oldest_age_ms: oldestQueuedAt !== null ? Math.max(0, now - oldestQueuedAt) : 0,
            };
          })
          .sort((a, b) => (a.oldest_queued_at ?? 0) - (b.oldest_queued_at ?? 0));
        return Response.json({ sessions });
      }

      if (request.method === "POST" && url.pathname === "/swarm/schedule") {
        if (options.isSchedulerRunning && !options.isSchedulerRunning()) {
          return Response.json(
            {
              error:
                "scheduler is not running on this daemon (no opencode URL and no ingress router), " +
                "so a scheduled message could never be delivered; refusing to accept it rather " +
                "than banking a wake that will silently never fire",
            },
            { status: 503 },
          );
        }
        const body = await readJsonBody(request);
        const parsed = parseSwarmSendBody(body, "wake");
        if (!parsed.ok) return parsed.response;

        // Length correlates only loosely with self-containedness: it cannot detect a
        // 60-char payload that says "continue what you were doing", and it will
        // occasionally reject a legitimately terse-but-durable wake. It is a speed
        // bump against the dominant failure mode (forgetting context after compaction),
        // not strict enforcement.
        const trimmedPayload = parsed.fields.payload.trim();
        if (trimmedPayload.length < 40) {
          return Response.json(
            {
              error: `scheduled wake payload is too short (${trimmedPayload.length} chars, minimum 40): a wake must be self-contained because the session receiving it may have compacted away the reason it was scheduled. Include a durable pointer -- a beads id, a PR number, a file path -- not 'check on it'. Example: 'Resume pigeon-c68: run bd show pigeon-c68, then continue the W4 plugin tools in .worktrees/wake-w4.'`,
            },
            { status: 400 },
          );
        }

        let ref: string | null = null;
        if (body.ref !== undefined && body.ref !== null) {
          if (typeof body.ref !== "string") {
            return Response.json(
              { error: "ref must be a string" },
              { status: 400 },
            );
          }
          if (body.ref.length > 200) {
            return Response.json(
              { error: "ref exceeds maximum length of 200 characters" },
              { status: 400 },
            );
          }
          if (/[\r\n\t]/.test(body.ref)) {
            return Response.json(
              { error: "ref must not contain control characters (newline, carriage return, tab)" },
              { status: 400 },
            );
          }
          if (body.ref.length > 0) {
            ref = body.ref;
          }
        }

        const sched = parseScheduleTime({
          at: body.at,
          after: body.after,
          expiresIn: body.expires_in,
          now: nowFn(),
        });
        if (!sched.ok) {
          return Response.json({ error: sched.error }, { status: 400 });
        }

        const f = parsed.fields;
        if (f.channel) {
          return Response.json(
            { error: "scheduled delivery requires a session target (to), not a channel" },
            { status: 400 },
          );
        }
        const msgId = f.callerMsgId ?? makeMsgId();
        const remoteGoose = await shouldAllowRemoteGooseTarget(
          storage,
          f.to,
          f.channel,
          {
            swarmRelaySend: opts.swarmRelaySend,
            machineId: opts.machineId,
            lookupSessionOwner: opts.lookupSessionOwner,
            lookupTimeoutMs: opts.lookupSessionOwnerTimeoutMs,
          },
        );
        if (!remoteGoose.allowed && remoteGoose.error) {
          return Response.json({ error: remoteGoose.error }, { status: 409 });
        }
        const result = bankOrInsertSwarmMessage(
          storage,
          {
            msgId,
            fromSession: f.from,
            toSession: f.to,
            channel: f.channel,
            kind: f.kind,
            priority: f.priority,
            replyTo: f.replyTo,
            payload: f.payload,
            deliverAt: sched.deliverAt,
            expiresAt: sched.expiresAt,
            ref,
            ...(remoteGoose.allowed ? { allowRemoteGoose: true } : {}),
          },
          nowFn(),
        );

        if (result.status === "refused") {
          return Response.json({ error: result.error }, { status: result.statusCode });
        }

        if (result.status === "banked") {
          // Defensive: scheduled messages to banking targets are refused with 409 above.
          return Response.json(
            { accepted: true, msg_id: msgId, banked: true },
            { status: 202 },
          );
        }

        if (!result.inserted) {
          const stored = storage.swarm.getByMsgId(msgId);
          return Response.json(
            {
              error: `message with msg_id '${msgId}' already exists`,
              msg_id: msgId,
              deliver_at: stored?.deliverAt ?? null,
              expires_at: stored?.expiresAt ?? null,
            },
            { status: 409 },
          );
        }

        return Response.json(
          {
            accepted: true,
            msg_id: msgId,
            deliver_at: sched.deliverAt,
            expires_at: sched.expiresAt,
          },
          { status: 202 },
        );
      }

      if (request.method === "GET" && url.pathname === "/swarm/scheduled") {
        const sessionId = url.searchParams.get("session");
        if (!sessionId) {
          return Response.json({ error: "session is required" }, { status: 400 });
        }

        const windowMs = 24 * 60 * 60 * 1000;
        const includeTerminalSince = nowFn() - windowMs;
        const rows = storage.swarm.listScheduled(sessionId, { includeTerminalSince });

        return Response.json({
          scheduled: rows.map((m) => ({
            msg_id: m.msgId,
            from: m.fromSession,
            to: m.toSession,
            kind: m.kind,
            priority: m.priority,
            payload: m.payload,
            state: m.state,
            deliver_at: m.deliverAt,
            expires_at: m.expiresAt,
            created_at: m.createdAt,
            ref: m.ref,
          })),
        });
      }

      if (
        request.method === "POST" &&
        url.pathname.startsWith("/swarm/scheduled/") &&
        url.pathname.endsWith("/cancel")
      ) {
        const sub = url.pathname.slice("/swarm/scheduled/".length, -"/cancel".length);
        const msgId = decodeURIComponent(sub);

        const body = await readJsonBody(request);
        const from = typeof body.from === "string" ? body.from : "";
        if (!from) {
          return Response.json({ error: "from is required" }, { status: 400 });
        }

        const record = storage.swarm.getByMsgId(msgId);
        if (!record || record.deliverAt === null) {
          return Response.json({ error: "scheduled message not found" }, { status: 404 });
        }

        if (record.fromSession !== from) {
          return Response.json(
            { error: "only the original sender may cancel a scheduled message" },
            { status: 403 },
          );
        }

        const cancelled = storage.swarm.markCancelled(msgId, nowFn());
        if (cancelled) {
          enqueueSwarmCancelNotice(storage, record, nowFn());
          return Response.json({ cancelled: true, msg_id: msgId }, { status: 200 });
        }

        const currentRecord = storage.swarm.getByMsgId(msgId);
        const currentState = currentRecord?.state ?? record.state;
        return Response.json(
          {
            error: `cannot cancel message in state '${currentState}'`,
            state: currentState,
          },
          { status: 409 },
        );
      }

      // swarm_list local discovery of goose sessions (pigeon-a0o8): opencode's own session
      // list cannot show them, and they include every stall-watch coordinator on this machine.
      // Only rows a local swarm_send reaches, by the predicate delivery itself uses.
      if (request.method === "GET" && url.pathname === "/swarm/goose-sessions") {
        const rows = storage.sessions
          .list({ now: nowFn() })
          .filter(isSwarmReachableGooseRow)
          .map((r) => ({
            session_id: r.sessionId,
            label: r.label,
            title: r.title ?? null,
            cwd: r.cwd ?? null,
            last_seen: r.lastSeen,
            program: coordinatorProgram(r),
          }));
        // A failed rebind leaves two pinned rows for one program until a bind succeeds. Say so
        // rather than guess which is live.
        const perProgram = new Map<string, number>();
        for (const r of rows) if (r.program) perProgram.set(r.program, (perProgram.get(r.program) ?? 0) + 1);
        const sessions = rows
          .map((r) => ({ ...r, rotation_pending: r.program !== null && (perProgram.get(r.program) ?? 0) > 1 }))
          .sort((a, b) => Number(b.program !== null) - Number(a.program !== null) || b.last_seen - a.last_seen);
        return Response.json({ sessions });
      }

      // swarm_list remote discovery (pigeon-k0qn.9): sessions on OTHER machines, from the
      // worker. `relay_send` is added here because only this daemon knows whether it relays;
      // without it every listed session is one a send cannot reach (Phase 1 fast-fail).
      if (request.method === "GET" && url.pathname === "/swarm/remote-sessions") {
        const limitParam = url.searchParams.get("limit");
        let limit: number | undefined;
        if (limitParam !== null) {
          const parsed = Number(limitParam);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            return Response.json({ error: "limit must be a positive integer" }, { status: 400 });
          }
          limit = parsed;
        }
        if (!opts.listRemoteSessions) {
          return Response.json(
            { error: "no_worker", detail: "this daemon has no worker connection, so it cannot see other machines" },
            { status: 503 },
          );
        }
        let result: RemoteSessionsResult;
        try {
          result = await opts.listRemoteSessions(
            limit,
            AbortSignal.timeout(opts.remoteSessionsTimeoutMs ?? REMOTE_SESSIONS_TIMEOUT_MS),
          );
        } catch (err) {
          return Response.json(
            { error: "worker_unreachable", detail: err instanceof Error ? err.message : String(err) },
            { status: 502 },
          );
        }
        if (!result.ok) {
          return Response.json(
            { error: "worker_error", worker_status: result.status, worker_error: result.error },
            { status: 502 },
          );
        }
        return Response.json({ ...result.listing, relay_send: opts.swarmRelaySend === true });
      }

      // Remote goose workers launched from this machine (eng-agent-platform-ul4.30):
      // returns each remote worker row with its relayed turns, plus `inbound_session_ids`
      // (sessions launched ON this machine by another machine, so local stall-watch skips them).
      if (request.method === "GET" && url.pathname === "/swarm/remote-workers") {
        const tagParam = url.searchParams.get("tag")?.trim() || undefined;
        const sidParam = url.searchParams.get("session_id")?.trim() || undefined;
        const workerRows = storage.remoteTurns.workers.list({
          ...(tagParam ? { tag: tagParam } : {}),
          ...(sidParam ? { sessionId: sidParam } : {}),
        });
        const workers = workerRows.map((w) => {
          const turnRows = storage.remoteTurns.turns.listBySession(w.sessionId);
          return {
            session_id: w.sessionId,
            machine: w.machine,
            launch_id: w.launchId,
            from_session: w.fromSession,
            tag: w.tag,
            directory: w.directory,
            prompt: w.prompt,
            title: w.title,
            cwd: w.cwd,
            native_id: w.nativeId,
            created_at: w.createdAt,
            settled_at: w.settledAt,
            updated_at: w.updatedAt,
            turns: turnRows.map((t) => {
              let usage: Record<string, unknown> | null = null;
              if (t.usageJson) {
                try {
                  usage = JSON.parse(t.usageJson) as Record<string, unknown>;
                } catch {
                  usage = null;
                }
              }
              return {
                event_id: t.eventId,
                type: t.type,
                upstream_id: t.upstreamId,
                seq: t.seq,
                at_ms: t.atMs,
                effective_ms: t.effectiveMs,
                prompt_text: t.promptText,
                final_text: t.finalText,
                stop_reason: t.stopReason,
                honk_reason: t.honkReason,
                error: t.error,
                usage,
                received_at: t.receivedAt,
              };
            }),
          };
        });
        const inbound_session_ids = storage.remoteTurns.targets.listActiveSessionIds();
        return Response.json({ ok: true, workers, inbound_session_ids });
      }

      if (request.method === "GET" && url.pathname === "/swarm/inbox") {
        const sessionId = url.searchParams.get("session");
        if (!sessionId) return Response.json({ error: "session is required" }, { status: 400 });
        const since = url.searchParams.get("since");
        const before = url.searchParams.get("before");
        const limitParam = url.searchParams.get("limit");
        let limit: number | undefined;
        if (limitParam !== null) {
          const parsed = Number.parseInt(limitParam, 10);
          if (!Number.isFinite(parsed) || parsed <= 0) {
            return Response.json({ error: "limit must be a positive integer" }, { status: 400 });
          }
          limit = parsed;
        }
        const page = storage.swarm.getInbox(sessionId, { since, before, limit });
        return Response.json({
          messages: page.messages.map((m) => ({
            msg_id: m.msgId,
            from: m.fromSession,
            to: m.toSession,
            channel: m.channel,
            kind: m.kind,
            priority: m.priority,
            reply_to: m.replyTo,
            payload: m.payload,
            created_at: m.createdAt,
            handed_off_at: m.handedOffAt,
          })),
          has_more: page.hasMore,
        });
      }

      // =====================================================================
      // PULL-MODE INBOUND. A client that is not an addressable HTTP
      // server collects its own mail here instead of being pushed at.
      //
      // Nothing in the swarm delivery state machine is touched by these three
      // routes -- deliberately. An earlier design banked into `swarm_messages`
      // and needed skips in the arbiter and in two places in the delivery
      // watchdog to stop the push machinery treating a bank as a failed
      // delivery. See storage/pull-inbox-schema.ts for why that was abandoned.
      // =====================================================================

      if (request.method === "POST" && url.pathname === "/pull/drain") {
        const body = await readJsonBody(request);
        const sessionId = typeof body.session_id === "string" ? body.session_id : "";
        if (!sessionId) {
          return Response.json({ error: "session_id is required" }, { status: 400 });
        }

        let limit: number | undefined;
        if (body.limit !== undefined) {
          const parsed = Number(body.limit);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            return Response.json({ error: "limit must be a positive integer" }, { status: 400 });
          }
          limit = parsed;
        }

        const session = storage.sessions.get(sessionId);
        if (!session) {
          // Loud, because the client cannot otherwise tell this from "no mail".
          // For the motivating client this means its own /session-start failed,
          // which is a visibility outage it is required to report.
          return Response.json({ error: "Session not found" }, { status: 404 });
        }

        // REGISTRATION-DRIFT GUARD, and the reason it is a hard error rather
        // than an empty list. /session-start rewrites the session row wholesale,
        // so a client that stops sending backend_kind silently stops having an
        // adapter selected: its replies go back to being dropped as unreachable
        // while every drain returns a truthful, healthy zero. This turns that
        // state into a failure at the one moment the client is listening.
        if (session.backendKind !== PULL_BACKEND_KIND && session.backendKind !== GOOSE_BACKEND_KIND) {
          return Response.json(
            {
              error:
                `session ${sessionId} is registered with backend_kind=` +
                `${session.backendKind ?? "null"}, not ${PULL_BACKEND_KIND} or ${GOOSE_BACKEND_KIND}; ` +
                `nothing is banking inbound for it`,
              backend_kind: session.backendKind,
            },
            { status: 409 },
          );
        }

        const now = nowFn();
        storage.sessions.markPullRead(sessionId, now);
        // Swarm rows are held (not served, not counted) if the session is not currently
        // opted into "swarm". An older or rolled-back client that does not understand
        // swarm rows would reject them, ack them (losing the peer message with no
        // delivery.failed), and misreport them to the human as rejected replies.
        // Held rows wait in the bank for re-opt-in or expiry.
        const includeSwarm = session.pullSources.includes("swarm");
        // Counted BEFORE the claim, and documented as such: it includes the rows
        // being returned. Counting after would report 0 on a full drain and read
        // as "nothing was waiting".
        const pendingTotal = storage.pullInbox.pendingCount(sessionId, now, { includeSwarm });
        const claimed = storage.pullInbox.claim(sessionId, now, limit, { includeSwarm });

        return Response.json({
          ok: true,
          session_id: sessionId,
          pending_total: pendingTotal,
          messages: claimed.map((m) => {
            const inbound = storage.relayInbound.get(m.msgId);
            const fromMachine =
              inbound &&
              inbound.fromSession === m.senderId &&
              inbound.toSession === sessionId &&
              inbound.receivedAt === m.createdAt
                ? inbound.fromMachine
                : null;
            return {
              msg_id: m.msgId,
              source: m.source,
              payload: m.payload,
              sender_id: m.senderId,
              from_machine: fromMachine,
              in_reply_to: m.inReplyTo,
              in_reply_to_quote: m.inReplyToQuote ?? null,
              // When and where the human typed it (pigeon-9dnz). created_at is the bank time.
              sent_at: m.sentAt,
              message_ts: m.messageTs,
              thread_ts: m.threadTs,
              kind: m.kind,
              reply_to: m.replyTo,
              created_at: m.createdAt,
              claim_count: m.claimCount,
              // A row claimed before but never acked. The client may already have
              // acted on it; saying so lets it decide, rather than making the
              // daemon guess on its behalf.
              redelivered: m.claimCount > 1,
            };
          }),
        });
      }

      if (request.method === "POST" && url.pathname === "/pull/ack") {
        const body = await readJsonBody(request);
        const sessionId = typeof body.session_id === "string" ? body.session_id : "";
        if (!sessionId) {
          return Response.json({ error: "session_id is required" }, { status: 400 });
        }
        const msgIds = body.msg_ids;
        if (!Array.isArray(msgIds) || msgIds.some((id) => typeof id !== "string")) {
          return Response.json({ error: "msg_ids must be an array of strings" }, { status: 400 });
        }

        // Every id is CAS'd against this session inside the repo, so an ack for
        // a row belonging to somebody else is REJECTED AND NAMED rather than
        // ignored -- the guard swarm's markVerified does not have, and the
        // reason this endpoint is not simply that method exposed over HTTP.
        const result = storage.pullInbox.ack(sessionId, msgIds as string[], nowFn());
        return Response.json({ ok: true, acked: result.acked, rejected: result.rejected });
      }

      if (request.method === "GET" && url.pathname === "/pull/pending") {
        const sessionId = url.searchParams.get("session");
        if (!sessionId) return Response.json({ error: "session is required" }, { status: 400 });
        const session = storage.sessions.get(sessionId);
        // 200 with a flag, not 404. This is the cheap poll a wake gate runs; a
        // caller that treated an unknown session as an error would be waking on
        // the daemon's opinion of registration rather than on there being mail.
        //
        // Held swarm rows are excluded from counts when the session is not opted in
        // so a wake gate does not spin on mail the client cannot collect.
        const includeSwarm = session ? session.pullSources.includes("swarm") : false;
        // One clock read for both queries, so an expiry between them cannot make
        // the list disagree with by_source.swarm.
        const now = nowFn();
        if (session) storage.sessions.markPullRead(sessionId, now);
        const counts = session
          ? storage.pullInbox.pendingCounts(sessionId, now, { includeSwarm })
          : { total: 0, bySource: { [HUMAN_REPLY_SOURCE]: 0, swarm: 0 } };
        const swarmPending = includeSwarm
          ? storage.pullInbox.pendingSwarm(sessionId, now)
          : { rows: [], truncated: false };
        return Response.json({
          ok: true,
          session_id: sessionId,
          session_known: Boolean(session),
          backend_kind: session?.backendKind ?? null,
          pending: counts.total,
          by_source: counts.bySource,
          swarm_pending: swarmPending.rows.map((r) => ({
            msg_id: r.msgId,
            sender_id: r.senderId,
            kind: r.kind,
            reply_to: r.replyTo,
            created_at: r.createdAt,
            claimed_at: r.claimedAt,
            claim_count: r.claimCount,
          })),
          swarm_pending_truncated: swarmPending.truncated,
        });
      }

      if (request.method === "POST" && url.pathname === "/session-start") {
        const body = await readJsonBody(request);
        const sessionId = typeof body.session_id === "string" ? body.session_id : "";
        if (!sessionId) {
          return Response.json({ error: "session_id is required" }, { status: 400 });
        }

        let pullSourcesToSet: string[] | null = null;
        if (body.pull_sources !== undefined && body.pull_sources !== null) {
          if (!Array.isArray(body.pull_sources)) {
            return Response.json(
              { error: INVALID_PULL_SOURCES_ERROR },
              { status: 400 },
            );
          }
          for (const item of body.pull_sources) {
            if (typeof item !== "string" || !ALLOWED_PULL_SOURCES_SET.has(item)) {
              return Response.json(
                { error: INVALID_PULL_SOURCES_ERROR },
                { status: 400 },
              );
            }
          }
          pullSourcesToSet = Array.from(new Set((body.pull_sources as string[]).map(normalizePullSource)));
        }

        if (body.always_on !== undefined && body.always_on !== null && typeof body.always_on !== "boolean") {
          return Response.json({ error: "always_on must be a boolean" }, { status: 400 });
        }
        const alwaysOn = body.always_on === true;

        const existing = storage.sessions.get(sessionId);

        // Refuse to change a session's backend kind, and keep this route away
        // from goose-acp rows altogether. The upsert below rewrites the row
        // wholesale, so a stray /session-start against a goose-acp session
        // would re-point its endpoint and token, and one naming another kind
        // would hand a live session to a different adapter. goose-acp rows are
        // created and refreshed only by /goose/sessions, which mints the id and
        // records goose's own.
        const suppliedKind = typeof body.backend_kind === "string" ? body.backend_kind : undefined;
        if (existing?.backendKind === GOOSE_BACKEND_KIND || suppliedKind === GOOSE_BACKEND_KIND) {
          return Response.json(
            { error: `${GOOSE_BACKEND_KIND} sessions are registered through POST /goose/sessions, not /session-start` },
            { status: 409 },
          );
        }
        if (existing?.backendKind && suppliedKind !== undefined && suppliedKind !== existing.backendKind) {
          return Response.json(
            {
              error: `session ${sessionId} already exists with backend_kind=${existing.backendKind}; refusing to convert it to ${suppliedKind}`,
            },
            { status: 409 },
          );
        }

        const nvim_socket = body.nvim_socket as string | undefined;

        const suppliedEndpoint =
          typeof body.backend_endpoint === "string" ? body.backend_endpoint : undefined;
        const suppliedAuthToken =
          typeof body.backend_auth_token === "string" ? body.backend_auth_token : undefined;

        const backendEndpoint = suppliedEndpoint ?? existing?.backendEndpoint;
        const backendAuthToken = suppliedAuthToken ?? existing?.backendAuthToken;

        storage.sessions.upsert(
          {
            sessionId,
            ppid: maybeNumber(body.ppid) ?? existing?.ppid,
            pid: maybeNumber(body.pid) ?? existing?.pid,
            startTime: maybeNumber(body.start_time) ?? existing?.startTime,
            cwd: (typeof body.cwd === "string" ? body.cwd : undefined) ?? existing?.cwd,
            label: (typeof body.label === "string" && body.label !== "" ? body.label : undefined) ?? existing?.label,
            title: parseTitle(body.title) ?? existing?.title,
            notify: (body.notify as boolean | undefined) ?? existing?.notify ?? false,
            state: existing?.state ?? "running",
            ptyPath: typeof body.tty === "string" ? body.tty : existing?.ptyPath,
            nvimSocket: nvim_socket ?? existing?.nvimSocket ?? null,
            backendKind:
              (typeof body.backend_kind === "string" ? body.backend_kind : undefined)
              ?? existing?.backendKind,
            backendProtocolVersion:
              (typeof body.backend_protocol_version === "number" ? body.backend_protocol_version : undefined)
              ?? existing?.backendProtocolVersion,
            backendEndpoint,
            backendAuthToken,
            // backendSessionId is deliberately absent: the upsert COALESCEs it,
            // so omitting it preserves whatever is stored. Nothing POSTs this
            // field; it is set when the session is registered as a goose one.
          },
          nowFn(),
        );

        // SEMANTICS DIFFER FROM backend_kind ON PURPOSE:
        // A re-registration WITHOUT the field RESETS it to the default (column NULL).
        // Every episode of an unattended pull client re-registers, so this is what turns
        // swarm banking off when the client stops advertising it (switched off, or rolled
        // back to a version that does not know the field).
        // Note: pull_sources gates ONLY swarm banking. human-reply (`chat-reply`) banking stays active
        // as today regardless of whether it is listed in pull_sources.
        storage.sessions.setPullSources(sessionId, pullSourcesToSet, nowFn());
        // Same reset-unless-sent semantics as pull_sources (pigeon-9dnz).
        storage.sessions.setAlwaysOn(sessionId, alwaysOn, nowFn());

        // Warm the tag cache off the request path. Resolving a tag costs a
        // subprocess, and every notification route reads the cache
        // synchronously — so a session whose tag is fetched at start has it by
        // the time its first stop arrives, and one that misses simply renders
        // without the line.
        opts.tagLookup?.warm(sessionId);

        const prevEndpoint = existing?.backendEndpoint;
        const prevAuthToken = existing?.backendAuthToken;
        const prevTokenFp = tokenFingerprint(prevAuthToken);
        const tokenFp = tokenFingerprint(backendAuthToken);

        const endpointChanged = existing != null && prevEndpoint !== backendEndpoint;
        const tokenChanged = existing != null && prevAuthToken !== backendAuthToken;
        const changed = existing == null ? "new" : (endpointChanged || tokenChanged ? "true" : "false");

        const inheritedFields: string[] = [];
        if (suppliedEndpoint === undefined && existing?.backendEndpoint != null) {
          inheritedFields.push("endpoint");
        }
        if (suppliedAuthToken === undefined && existing?.backendAuthToken != null) {
          inheritedFields.push("token");
        }

        const logParts: string[] = [`[session-start] registered sessionId=${sessionId}`];
        if (backendEndpoint) {
          logParts.push(`endpoint=${backendEndpoint}`);
        }
        if (tokenFp) {
          logParts.push(`tokenFp=${tokenFp}`);
        }
        logParts.push(`changed=${changed}`);
        if (changed === "true") {
          if (prevEndpoint) {
            logParts.push(`prevEndpoint=${prevEndpoint}`);
          }
          if (prevTokenFp) {
            logParts.push(`prevTokenFp=${prevTokenFp}`);
          }
        }
        if (inheritedFields.length > 0) {
          logParts.push(`inherited=${inheritedFields.join(",")}`);
        }
        console.log(logParts.join(" "));

        const effectiveNotify = ((body.notify as boolean | undefined) ?? existing?.notify ?? false);
        let workerRegOk = true;
        // Every session registers with the worker, quiet ones included (pigeon-k0qn.5). The
        // registration is also the OWNERSHIP claim the cross-machine relay routes by: a session
        // that never registered could be claimed first by any other machine's credential, which
        // would then collect relays addressed to it, and the real owner would get 409.
        if (onSessionStart) {
          try {
            const regResult = await onSessionStart(
              sessionId,
              effectiveNotify,
              (typeof body.label === "string" ? body.label : null) ?? existing?.label,
            );
            if (regResult && typeof regResult === "object" && "ok" in regResult && regResult.ok === false) {
              workerRegOk = false;
            }
          } catch {
            workerRegOk = false;
          }
        }

        const machine_id = opts.machineId ?? null;

        if (body.named_topic !== undefined) {
          const parsedTopic = parseAlertTopic(body.named_topic);
          const session = storage.sessions.get(sessionId);

          let result: BindOutcome;
          if (!parsedTopic) {
            result = { bound: false, error: "invalid named_topic" };
          } else if (!effectiveNotify) {
            result = { bound: false, error: "notify is required" };
          } else if (!isPullBackend(session)) {
            result = { bound: false, error: "not a pull session" };
          } else {
            // A pull client must not take back a topic that has moved to a
            // goose-acp session. stall-watch's goose-pull upkeep re-binds its
            // mailbox on every tick, so without this a program that has moved to
            // a coordinator session would be silently re-pointed at the old
            // mailbox within minutes. Moving a topic back is an explicit
            // /session-unbind of the goose-acp session first.
            const holder = storage.sessions.getByBoundTopicKey(parsedTopic.key);
            if (holder && holder.sessionId !== sessionId && holder.backendKind === GOOSE_BACKEND_KIND) {
              result = { bound: false, error: `topic is bound to goose-acp session ${holder.sessionId}` };
            } else {
              result = await bindTopicToSession(sessionId, parsedTopic, workerRegOk, false);
            }
          }

          return Response.json({
            ok: true,
            session_id: sessionId,
            machine_id,
            named_topic_bound: result.bound,
            ...(result.bound ? {} : { named_topic_error: result.error }),
          });
        }

        return Response.json({ ok: true, session_id: sessionId, machine_id });
      }

      if (request.method === "POST" && url.pathname === "/session-unbind") {
        const body = await readJsonBody(request);
        const sessionId = typeof body.session_id === "string" ? body.session_id : "";
        if (!sessionId) {
          return Response.json({ error: "session_id is required" }, { status: 400 });
        }
        if (!opts.unbindNamedTopic) {
          return Response.json({ error: "no worker connection" }, { status: 503 });
        }
        const timeoutMs = opts.bindTimeoutMs ?? BIND_TIMEOUT_MS;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error(`timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        });
        try {
          const inFlight = opts.unbindNamedTopic(sessionId, controller.signal);
          const result = await Promise.race([inFlight, deadline]);
          // The worker no longer holds a binding for this session, whatever
          // `unbound` says, so the pin goes too. A failure or timeout keeps it:
          // the binding may still exist.
          storage.sessions.setBoundTopicKey(sessionId, null, nowFn());
          return Response.json({ ok: true, unbound: result.unbound });
        } catch (err) {
          if (timedOut) {
            return Response.json({ error: "unbind timed out" }, { status: 504 });
          }
          const msg = err instanceof Error ? err.message : String(err);
          return Response.json({ error: `unbind failed: ${msg}` }, { status: 502 });
        } finally {
          clearTimeout(timer);
        }
      }

      if (request.method === "POST" && url.pathname === "/session-origin") {
        const body = await readJsonBody(request);
        const sessionId = typeof body.session_id === "string" ? body.session_id : "";
        if (!/^ses_[A-Za-z0-9_-]+$/.test(sessionId) || sessionId.length > 128) {
          return Response.json(
            { error: "session_id must match ^ses_[A-Za-z0-9_-]+$ and be 128 characters or fewer" },
            { status: 400 },
          );
        }

        const origin = typeof body.origin === "string" ? body.origin.trim() : "";
        if (!origin) {
          return Response.json({ error: "origin is required" }, { status: 400 });
        }
        if (origin.length > 200) {
          return Response.json({ error: "origin must be 200 characters or fewer" }, { status: 400 });
        }
        if (/[\x00-\x1F\x7F]/.test(origin)) {
          return Response.json({ error: "origin must not contain control characters" }, { status: 400 });
        }

        // Reject rather than default. On the READ path an unknown policy degrades to "all"
        // (deliver), because a corrupt row must never silence real work. On the WRITE path
        // the opposite is right: a typo'd policy that silently became "all" is
        // indistinguishable from the feature not being deployed.
        const notifyPolicy = body.notify_policy;
        if (!isNotifyPolicy(notifyPolicy)) {
          return Response.json(
            { error: `notify_policy must be one of: ${NOTIFY_POLICIES.join(", ")}` },
            { status: 400 },
          );
        }

        // Deliberately NOT gated on the session existing. The launcher writes between
        // session creation and the first prompt, which is BEFORE the plugin registers the
        // session with the daemon — that ordering is the whole point of the launcher writer.
        storage.sessionOrigins.record(
          { sessionId, origin, notifyPolicy, source: "declared" },
          nowFn(),
        );

        console.log(`[session-origin] declared sessionId=${sessionId} origin=${origin} policy=${notifyPolicy}`);
        return Response.json({
          ok: true,
          session_id: sessionId,
          origin,
          notify_policy: notifyPolicy,
          source: "declared",
        });
      }

      if (request.method === "GET" && url.pathname === "/session-origin") {
        const sessionId = url.searchParams.get("session_id") ?? "";
        if (!/^ses_[A-Za-z0-9_-]+$/.test(sessionId) || sessionId.length > 128) {
          return Response.json(
            { error: "session_id must match ^ses_[A-Za-z0-9_-]+$ and be 128 characters or fewer" },
            { status: 400 },
          );
        }

        const record = storage.sessionOrigins.get(sessionId);
        if (!record) {
          return Response.json(
            {
              error: "No origin recorded for session",
              hint: "No origin recorded means no declared origin exists. The default delivery policy applies.",
            },
            { status: 404 },
          );
        }

        return Response.json(record);
      }

      // The ops-facing escape hatch: clears provenance, returning the session
      // to the normal default delivery policy (delivers everything).
      // Afterwards declared writers may re-quiet the session.
      // Idempotent by design: a hard reset that errors when already reset is a worse ops tool.
      if (request.method === "DELETE" && url.pathname === "/session-origin") {
        const sessionId = url.searchParams.get("session_id") ?? "";
        if (!/^ses_[A-Za-z0-9_-]+$/.test(sessionId) || sessionId.length > 128) {
          return Response.json(
            { error: "session_id must match ^ses_[A-Za-z0-9_-]+$ and be 128 characters or fewer" },
            { status: 400 },
          );
        }

        const cleared = storage.sessionOrigins.clear(sessionId);
        return Response.json({ ok: true, session_id: sessionId, cleared });
      }

      /**
       * Registers a goose session with pigeon.
       *
       * This exists because goose has no pigeon plugin. An opencode session
       * registers ITSELF by POSTing /sessions from inside the editor; goose
       * cannot, so something has to create the row on its behalf, and until
       * `/launch --backend goose` can carry a backend through the worker this is
       * that something. `/launch` will replace the CALLER, not this route.
       *
       * `notify` is forced true rather than defaulted: a goose session exists
       * only to be driven from the chat, and with notify=false the /stop route
       * returns early and the human never hears the turn finish -- which looks
       * exactly like a broken adapter.
       */
      if (request.method === "POST" && url.pathname === "/goose/sessions") {
        const body = await readJsonBody(request);
        const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : "";
        const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
        if (!sessionId || !endpoint) {
          return Response.json(
            { error: "session_id and endpoint are required" },
            { status: 400 },
          );
        }
        const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : null;
        const label = typeof body.label === "string" && body.label ? body.label : null;
        const token = typeof body.auth_token === "string" && body.auth_token ? body.auth_token : null;

        // `session_id` in the body is GOOSE's id for the session -- the caller
        // read it off goose and has no other name for it. pigeon mints its own
        // and returns that, which is what every later request must use.
        const registered = registerGooseSession(
          storage.sessions,
          { machineId: opts.machineId, backendSessionId: sessionId, endpoint, cwd, label, authToken: token },
          nowFn(),
        );
        if (!registered.ok) {
          return Response.json({ error: registered.conflict }, { status: 409 });
        }
        const effectiveLabel = storage.sessions.get(registered.sessionId)?.label ?? label;

        if (body.named_topic !== undefined) {
          // Bind a named topic to this goose-acp session (a stall-watch
          // coordinator bound to its program topic). Same contract as
          // /session-start's `named_topic`: HTTP 200 because the session did
          // register, and anything but `named_topic_bound: true` means "not
          // bound". Unlike /session-start this may take a key from a pull
          // session -- that is the migration step -- and registering again is
          // the idempotent retry, including after an indeterminate timeout.
          const parsedTopic = parseAlertTopic(body.named_topic);
          let workerRegOk = true;
          if (onSessionStart) {
            try {
              const regResult = await onSessionStart(registered.sessionId, true, effectiveLabel);
              if (regResult && typeof regResult === "object" && "ok" in regResult && regResult.ok === false) {
                workerRegOk = false;
              }
            } catch {
              workerRegOk = false;
            }
          }
          const result: BindOutcome = parsedTopic
            ? await bindTopicToSession(registered.sessionId, parsedTopic, workerRegOk, true)
            : { bound: false, error: "invalid named_topic" };
          return Response.json({
            ok: true,
            session_id: registered.sessionId,
            backend_session_id: sessionId,
            backend: GOOSE_BACKEND_KIND,
            machine_id: opts.machineId ?? null,
            named_topic_bound: result.bound,
            ...(result.bound ? {} : { named_topic_error: result.error }),
          });
        }

        if (onSessionStart) {
          await onSessionStart(registered.sessionId, true, effectiveLabel);
        }
        return Response.json({
          ok: true,
          session_id: registered.sessionId,
          // Echoed so a caller holding only goose's id can correlate the two --
          // and so the change of meaning of `session_id` is visible in the
          // response rather than silent.
          backend_session_id: sessionId,
          backend: GOOSE_BACKEND_KIND,
        });
      }

      if (
        request.method === "GET" &&
        url.pathname.startsWith("/goose/sessions/") &&
        url.pathname.endsWith("/posts")
      ) {
        const rawSegment = url.pathname.slice(
          "/goose/sessions/".length,
          -"/posts".length,
        );
        if (!rawSegment || rawSegment.includes("/")) {
          return Response.json({ error: "sessionId is required" }, { status: 400 });
        }
        let sessionId: string;
        try {
          sessionId = decodeURIComponent(rawSegment);
        } catch {
          return Response.json({ error: "invalid sessionId encoding" }, { status: 400 });
        }
        if (!sessionId.trim() || sessionId.includes("/")) {
          return Response.json({ error: "sessionId is required" }, { status: 400 });
        }

        const sinceRaw = url.searchParams.get("since_ms");
        let sinceMs: number | undefined;
        if (sinceRaw !== null && sinceRaw !== "") {
          if (!/^\d+$/.test(sinceRaw)) {
            return Response.json({ error: "invalid since_ms" }, { status: 400 });
          }
          const parsed = Number(sinceRaw);
          if (!Number.isSafeInteger(parsed)) {
            return Response.json({ error: "invalid since_ms" }, { status: 400 });
          }
          sinceMs = parsed;
        }

        const limitRaw = url.searchParams.get("limit");
        let limit: number | undefined;
        if (limitRaw !== null && limitRaw !== "") {
          if (!/^\d+$/.test(limitRaw)) {
            return Response.json({ error: "invalid limit" }, { status: 400 });
          }
          const parsed = Number(limitRaw);
          if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1000) {
            return Response.json({ error: "invalid limit" }, { status: 400 });
          }
          limit = parsed;
        }

        const posts = storage.quotablePosts.listForSession(sessionId, {
          ...(sinceMs !== undefined ? { sinceMs } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return Response.json({ posts });
      }

      if (
        request.method === "POST" &&
        url.pathname.startsWith("/goose/sessions/") &&
        url.pathname.endsWith("/prompt")
      ) {
        if (request.headers.get("origin") !== null) {
          return Response.json(
            {
              error: "browser_request_refused",
              detail: "requests carrying an Origin header are refused",
            },
            { status: 403 },
          );
        }
        const contentType = (request.headers.get("content-type") ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        if (contentType !== "application/json") {
          return Response.json(
            { error: "invalid", detail: "Content-Type must be application/json" },
            { status: 415 },
          );
        }
        if (!options.goosePrompt) {
          return Response.json(
            {
              error: "goose_unavailable",
              detail: "goose runner is not configured on this daemon",
            },
            { status: 503 },
          );
        }

        let sessionId: string;
        try {
          sessionId = decodeURIComponent(
            url.pathname.slice("/goose/sessions/".length, -"/prompt".length),
          );
        } catch {
          return Response.json({ error: "invalid session id encoding" }, { status: 400 });
        }
        if (!sessionId || sessionId.includes("/")) {
          return Response.json({ error: "session id is required" }, { status: 400 });
        }

        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(request);
        } catch {
          return Response.json({ error: "invalid JSON body" }, { status: 400 });
        }
        if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
          return Response.json({ error: "body must be an object" }, { status: 400 });
        }
        const body = rawBody as Record<string, unknown>;

        const prompt = typeof body.prompt === "string" ? body.prompt : "";
        if (!prompt.trim()) {
          return Response.json({ error: "prompt is required" }, { status: 400 });
        }

        let clientId: string | undefined;
        if (body.client_id !== undefined && body.client_id !== null) {
          if (typeof body.client_id !== "string") {
            return Response.json({ error: "client_id must be a string" }, { status: 400 });
          }
          const trimmed = body.client_id.trim();
          if (!trimmed || trimmed.length > 128 || /[\x00-\x1f\x7f]/.test(trimmed)) {
            return Response.json(
              { error: "client_id must be 1..128 printable characters" },
              { status: 400 },
            );
          }
          clientId = trimmed;
        }

        const session = storage.sessions.get(sessionId);
        if (!session) {
          return Response.json(
            { error: "session_not_found", detail: `unknown session ${sessionId}` },
            { status: 404 },
          );
        }
        if (session.backendKind !== GOOSE_BACKEND_KIND) {
          return Response.json(
            {
              error: "not_goose_session",
              detail: `session ${sessionId} is ${session.backendKind ?? "not goose-acp"}`,
            },
            { status: 409 },
          );
        }
        if (!session.backendEndpoint) {
          return Response.json(
            {
              error: "no_endpoint",
              detail: `goose session ${sessionId} has no backend endpoint`,
            },
            { status: 409 },
          );
        }

        const now = nowFn();
        // Hash (sessionId, clientId) to a fixed 24-hex suffix so commandId is
        // session-scoped (no cross-session UNIQUE collision) and well under
        // sanitiseIdPart's 64-char cap (no notification-id truncation collision).
        const commandId = clientId
          ? `launch:${createHash("sha256").update(`${sessionId}\0${clientId}`).digest("hex").slice(0, 24)}`
          : `launch:${randomUUID()}`;
        const cacheKey = `${sessionId}\0${commandId}`;
        if (clientId) {
          pruneRecentLaunchPrompts(now);
          const pending = inFlightLaunchPrompts.get(cacheKey);
          if (pending) {
            const firstResult = await pending;
            if (!firstResult.ok) {
              return Response.json(firstResult.body, { status: firstResult.status });
            }
            return Response.json(
              {
                ok: true,
                session_id: sessionId,
                command_id: commandId,
                mode: firstResult.mode === "queued" ? "already-queued" : "already-running",
                ...(firstResult.runId ? { run_id: firstResult.runId } : {}),
              },
              { status: 202 },
            );
          }

          const existingInflight = storage.gooseInflight.get(commandId);
          if (existingInflight && existingInflight.sessionId === sessionId) {
            return Response.json(
              {
                ok: true,
                session_id: sessionId,
                command_id: commandId,
                mode: existingInflight.state === "queued" ? "already-queued" : "already-running",
              },
              { status: 202 },
            );
          }

          const stopNotificationId = `s:${sessionId}:${sanitiseIdPart(commandId)}`;
          const completedBefore =
            recentLaunchPrompts.has(cacheKey) ||
            Boolean(storage.outbox.getByNotificationId(stopNotificationId));
          if (completedBefore) {
            return Response.json(
              {
                ok: true,
                session_id: sessionId,
                command_id: commandId,
                mode: "already-completed",
              },
              { status: 202 },
            );
          }
        }

        const deliverTask: Promise<LaunchDeliveryResult> = (async () => {
          let outcome: DeliverOutcome;
          try {
            outcome = await options.goosePrompt!(session, commandId, prompt);
          } catch (err) {
            return {
              ok: false,
              status: 502,
              body: {
                error: "delivery_failed",
                detail: err instanceof Error ? err.message : String(err),
              },
            };
          }

          if (!outcome.ok) {
            return {
              ok: false,
              status: 502,
              body: {
                error: outcome.meta?.mode ?? "delivery_refused",
                detail: outcome.error ?? "goose delivery refused",
              },
            };
          }

          const mode =
            typeof outcome.meta?.mode === "string" ? outcome.meta.mode : "prompt";
          const runId =
            typeof outcome.meta?.runId === "string" ? outcome.meta.runId : undefined;

          if (clientId) {
            recentLaunchPrompts.set(cacheKey, nowFn() + RECENT_LAUNCH_PROMPT_TTL_MS);
            pruneRecentLaunchPrompts(nowFn());
          }

          // Mirror the launch prompt into the session's Slack channel (best-effort)
          // because honkd's turn.started hook will skip this turn as `own_turn`,
          // and without this the worker's channel would show a reply with no task.
          if (
            mode !== "already-running" &&
            mode !== "already-queued" &&
            !payloadHasCloseTag(prompt)
          ) {
            try {
              const capped = capText(prompt, 4096);
              const mirrorText = capped.truncated
                ? `${capped.text}\n\n[... prompt truncated]`
                : capped.text;
              await handleMirrorBody(
                {
                  sessionId,
                  messageId: `l-${sanitiseIdPart(commandId)}`,
                  text: mirrorText,
                },
                { setAnchor: false },
              );
            } catch (err) {
              console.warn(
                `[goose-prompt] mirror failed sessionId=${sessionId}:`,
                err instanceof Error ? err.message : String(err),
              );
            }
          }

          return { ok: true, mode, ...(runId ? { runId } : {}) };
        })();

        if (clientId) {
          inFlightLaunchPrompts.set(cacheKey, deliverTask);
        }
        let result: LaunchDeliveryResult;
        try {
          result = await deliverTask;
        } finally {
          if (clientId) {
            inFlightLaunchPrompts.delete(cacheKey);
          }
        }

        if (!result.ok) {
          return Response.json(result.body, { status: result.status });
        }

        return Response.json(
          {
            ok: true,
            session_id: sessionId,
            command_id: commandId,
            mode: result.mode,
            ...(result.runId ? { run_id: result.runId } : {}),
          },
          { status: 202 },
        );
      }

      if (
        request.method === "POST" &&
        url.pathname.startsWith("/goose/sessions/") &&
        url.pathname.endsWith("/queue/ack")
      ) {
        if (request.headers.get("origin") !== null) {
          return Response.json(
            {
              error: "browser_request_refused",
              detail: "requests carrying an Origin header are refused",
            },
            { status: 403 },
          );
        }
        const contentType = (request.headers.get("content-type") ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        if (contentType !== "application/json") {
          return Response.json(
            { error: "invalid", detail: "Content-Type must be application/json" },
            { status: 415 },
          );
        }

        let rawId: string;
        try {
          rawId = decodeURIComponent(
            url.pathname.slice("/goose/sessions/".length, -"/queue/ack".length),
          );
        } catch {
          return Response.json({ error: "invalid session id encoding" }, { status: 400 });
        }
        if (!rawId || rawId.includes("/")) {
          return Response.json({ error: "session id is required" }, { status: 400 });
        }

        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(request);
        } catch {
          return Response.json({ error: "invalid JSON body" }, { status: 400 });
        }
        if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
          return Response.json({ error: "body must be an object" }, { status: 400 });
        }
        const body = rawBody as Record<string, unknown>;

        const normalizedIds: string[] = [];
        const seen = new Set<string>();
        const pushId = (cmdId: string) => {
          if (!seen.has(cmdId)) {
            seen.add(cmdId);
            normalizedIds.push(cmdId);
          }
        };

        if (body.msg_ids !== undefined) {
          if (!Array.isArray(body.msg_ids)) {
            return Response.json({ error: "msg_ids must be an array of strings" }, { status: 400 });
          }
          for (const item of body.msg_ids) {
            if (typeof item !== "string" || !item.trim()) {
              return Response.json(
                { error: "msg_ids must contain non-empty strings" },
                { status: 400 },
              );
            }
            const trimmed = item.trim();
            pushId(trimmed.startsWith("swarm:") ? trimmed : `swarm:${trimmed}`);
          }
        }
        if (body.command_ids !== undefined) {
          if (!Array.isArray(body.command_ids)) {
            return Response.json(
              { error: "command_ids must be an array of strings" },
              { status: 400 },
            );
          }
          for (const item of body.command_ids) {
            if (typeof item !== "string" || !item.trim()) {
              return Response.json(
                { error: "command_ids must contain non-empty strings" },
                { status: 400 },
              );
            }
            pushId(item.trim());
          }
        }
        if (normalizedIds.length === 0 || normalizedIds.length > 100) {
          return Response.json(
            { error: "provide between 1 and 100 msg_ids/command_ids" },
            { status: 400 },
          );
        }

        const session =
          storage.sessions.get(rawId) ?? storage.sessions.getByBackendSessionId(rawId);
        if (!session) {
          return Response.json(
            { error: "session_not_found", detail: `unknown session ${rawId}` },
            { status: 404 },
          );
        }
        if (session.backendKind !== GOOSE_BACKEND_KIND) {
          return Response.json(
            {
              error: "not_goose_session",
              detail: `session ${session.sessionId} is ${session.backendKind ?? "not goose-acp"}`,
            },
            { status: 409 },
          );
        }

        const now = nowFn();
        const removedFromRunner = new Set(
          options.gooseDismissQueued?.(session.sessionId, normalizedIds) ?? [],
        );
        const dismissed: string[] = [];
        const notFound: string[] = [];

        for (const cmdId of normalizedIds) {
          const row = storage.gooseInflight.get(cmdId);
          let removed = removedFromRunner.has(cmdId);
          if (row && row.sessionId === session.sessionId && row.state === "queued") {
            storage.gooseInflight.delete(cmdId);
            removed = true;
          }
          if (removed) {
            if (cmdId.startsWith("swarm:")) {
              storage.swarm.markVerified(cmdId.slice(6), now);
            }
            dismissed.push(cmdId);
          } else {
            notFound.push(cmdId);
          }
        }

        return Response.json({
          ok: true,
          session_id: session.sessionId,
          dismissed,
          not_found: notFound,
        });
      }

      if (request.method === "POST" && url.pathname === "/goose/swarm-mailbox") {
        const body = await readJsonBody(request);
        const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : "";
        const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
        if (!sessionId || !endpoint) {
          return Response.json(
            { error: "session_id and endpoint are required" },
            { status: 400 },
          );
        }
        const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : null;
        const label = typeof body.label === "string" && body.label ? body.label : null;
        const token = typeof body.auth_token === "string" && body.auth_token ? body.auth_token : null;

        const result = ensureGooseSwarmMailbox(
          storage.sessions,
          { machineId: opts.machineId, backendSessionId: sessionId, endpoint, cwd, label, authToken: token },
          nowFn(),
        );
        if (!result.ok) {
          return Response.json({ error: result.error }, { status: result.statusCode });
        }

        // Best-effort, non-blocking worker registration so cross-machine senders can reach
        // this mailbox immediately without waiting for an outbound relay (pigeon-whix).
        // Calling on created: false too is an O(1) cache hit when already registered this
        // daemon lifetime, retries after an earlier failure, and re-registers after a
        // daemon restart. On created: true, clear any stale per-lifetime cache entry from
        // a prior delete/reap of the same deterministic gse_ id.
        if (opts.markGooseRemoteReachable) {
          if (result.created) {
            opts.markGooseRemoteReachable.forget?.(result.sessionId);
          }
          void Promise.resolve()
            .then(() => opts.markGooseRemoteReachable!.register(result.sessionId))
            .catch(() => {});
        }

        return Response.json({
          ok: true,
          session_id: result.sessionId,
          backend_session_id: result.backendSessionId,
          created: result.created,
          notify: result.notify,
        });
      }

      if (request.method === "POST" && url.pathname === "/goose/turn-event") {
        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(request);
        } catch {
          console.log("[goose-turn-event] rejected: invalid JSON body");
          return Response.json({ error: "invalid JSON body" }, { status: 400 });
        }

        if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
          console.log("[goose-turn-event] rejected: body must be an object");
          return Response.json({ error: "body must be an object" }, { status: 400 });
        }

        const body = rawBody as Record<string, unknown>;
        if (body.v !== 1) {
          console.log(`[goose-turn-event] rejected: invalid version v=${body.v}`);
          return Response.json({ error: "v must be 1" }, { status: 400 });
        }
        if (body.type !== "turn.started" && body.type !== "turn.ended") {
          console.log(`[goose-turn-event] rejected: invalid type type=${body.type}`);
          return Response.json({ error: "type must be turn.started or turn.ended" }, { status: 400 });
        }
        if (typeof body.session_id !== "string" || !body.session_id) {
          console.log("[goose-turn-event] rejected: missing session_id");
          return Response.json({ error: "session_id is required" }, { status: 400 });
        }
        if (typeof body.upstream_id !== "string" || !body.upstream_id) {
          console.log("[goose-turn-event] rejected: missing upstream_id");
          return Response.json({ error: "upstream_id is required" }, { status: 400 });
        }

        // Recover missing final_text from goose's local sessions.db once (before
        // both the remote-turn-relay tap and local turn.ended rendering) when
        // honkd's side-connection export failed/timed out on a non-error,
        // non-cancelled turn with no honk_reason detail. Always log a warning
        // and mark recovered replies visibly so honkd failures are never hidden.
        let recoveredFinalText: string | undefined;
        let finalTextNote = "";
        if (body.type === "turn.ended") {
          const ev = body as HookTurnEndedEvent;
          finalTextNote =
            ev.final_text == null ? " finalText=missing" : ev.final_text === "" ? " finalText=empty" : "";
          const isCancelled =
            ev.honk_reason === "cancelled" || (ev.stop_reason === "cancelled" && !ev.honk_reason);
          const hasError = typeof ev.error === "string" && ev.error !== "";
          const hasDetail = honkReasonDetail(ev.stop_reason, ev.honk_reason) !== undefined;
          if (ev.final_text == null && !isCancelled && !hasError && !hasDetail) {
            let recoveryStatus: "recovered_db" | "recovered_empty_db" | "unrecovered" = "unrecovered";
            if (typeof ev.prompt_text === "string" && ev.prompt_text !== "" && opts.lookupGooseTurnText) {
              try {
                const recovered = opts.lookupGooseTurnText(body.session_id, ev.prompt_text);
                if (typeof recovered === "string") {
                  recoveredFinalText = recovered;
                  recoveryStatus = recovered === "" ? "recovered_empty_db" : "recovered_db";
                  finalTextNote = ` finalText=${recoveryStatus}`;
                }
              } catch {
                // Fail open: fall through to loud unavailableReplyText Error.
              }
            }
            const reasonStr =
              typeof ev.final_text_error === "string" && ev.final_text_error.trim() !== ""
                ? ` reason=${ev.final_text_error.trim()}`
                : "";
            console.warn(
              `[goose-turn-event] missing final_text from honkd gooseSessionId=${body.session_id} upstreamId=${body.upstream_id} stopReason=${ev.stop_reason ?? "none"} recovery=${recoveryStatus}${reasonStr}`,
            );
          }
        }

        // Tap BEFORE session lookup / notify=false / own_turn filters so remote-launched
        // sessions relay every turn back to their launching machine even for own turns or
        // after a 7-day session-reaper cleanup.
        if (opts.onGooseTurnEvent) {
          try {
            const ev = body as HookTurnEndedEvent;
            const tapFinalText =
              typeof body.final_text === "string"
                ? body.final_text
                : recoveredFinalText !== undefined
                  ? recoveredFinalText === ""
                    ? ""
                    : `${recoveredFromDbWarning(ev.final_text_error)}\n\n${recoveredFinalText}`
                  : null;
            opts.onGooseTurnEvent({
              type: body.type,
              session_id: body.session_id,
              upstream_id: body.upstream_id,
              at_ms: typeof body.at_ms === "number" ? body.at_ms : undefined,
              prompt_text: typeof body.prompt_text === "string" ? body.prompt_text : null,
              final_text: tapFinalText,
              stop_reason: typeof body.stop_reason === "string" ? body.stop_reason : null,
              honk_reason: typeof body.honk_reason === "string" ? body.honk_reason : null,
              error: typeof body.error === "string" ? body.error : null,
              usage:
                body.usage && typeof body.usage === "object" && !Array.isArray(body.usage)
                  ? (body.usage as Record<string, unknown>)
                  : null,
            });
          } catch (err) {
            console.warn("[goose-turn-event] onGooseTurnEvent failed:", err instanceof Error ? err.message : String(err));
          }
        }

        const row = storage.sessions.getByBackendSessionId(body.session_id);
        if (!row || row.backendKind !== GOOSE_BACKEND_KIND) {
          console.log(
            `[goose-turn-event] type=${body.type} sessionId=${body.session_id} upstream=${body.upstream_id} outcome=unregistered`,
          );
          return Response.json({ ok: true, ignored: "unregistered" });
        }

        if (!row.notify) {
          console.log(
            `[goose-turn-event] type=${body.type} sessionId=${row.sessionId} upstream=${body.upstream_id} outcome=notify=false`,
          );
          storage.sessions.touch(row.sessionId, nowFn());
          return Response.json({ ok: true, ignored: "notify=false" });
        }

        const clientReqIds = Array.isArray(body.client_req_ids) ? (body.client_req_ids as unknown[]) : [];
        let isOwnTurn = false;
        for (const rawCrid of clientReqIds) {
          if (typeof rawCrid !== "string" || !rawCrid) continue;
          if (storage.gooseInflight.get(rawCrid)) {
            isOwnTurn = true;
            break;
          }
          const stopId = `s:${row.sessionId}:${sanitiseIdPart(rawCrid)}`;
          if (storage.outbox.getByNotificationId(stopId)) {
            isOwnTurn = true;
            break;
          }
        }

        if (isOwnTurn) {
          console.log(
            `[goose-turn-event] type=${body.type} sessionId=${row.sessionId} upstream=${body.upstream_id} outcome=own_turn`,
          );
          return Response.json({ ok: true, ignored: "own_turn" });
        }

        const id = sanitiseIdPart(body.upstream_id);

        if (body.type === "turn.started") {
          const rawPromptText = typeof body.prompt_text === "string" ? body.prompt_text : "";
          if (payloadHasCloseTag(rawPromptText)) {
            console.log(
              `[goose-turn-event] type=${body.type} sessionId=${row.sessionId} upstream=${body.upstream_id} outcome=not_mirrored`,
            );
            return Response.json({ mirrored: false });
          }
          let promptText = rawPromptText;
          const capped = capText(promptText, 4096);
          if (capped.truncated) {
            promptText = `${capped.text}\n\n[... prompt truncated]`;
          }
          const res = await handleMirrorBody(
            {
              sessionId: row.sessionId,
              messageId: `h-${id}`,
              text: promptText,
            },
            { setAnchor: false },
          );
          let outcome = "mirrored";
          if (res.status === 200) {
            try {
              const data = (await res.clone().json()) as { mirrored?: boolean; reason?: string };
              if (!data.mirrored) {
                outcome = data.reason ?? "not_mirrored";
              }
            } catch {
              // ignore
            }
          } else {
            outcome = `error_${res.status}`;
          }
          console.log(
            `[goose-turn-event] type=${body.type} sessionId=${row.sessionId} upstream=${body.upstream_id} outcome=${outcome}`,
          );
          return res;
        }

        if (body.type === "turn.ended") {
          const hasUsage = parseGooseUsage(body.usage)?.used ? true : false;
          let isCoordinator = false;
          try {
            isCoordinator = coordinatorProgram(row) !== null;
          } catch {
            // Fail open: decorative footer decision must never cost a reply.
          }
          let model: string | undefined;
          if (hasUsage) {
            try {
              model = opts.lookupGooseModel?.(backendSessionIdOf(row));
            } catch {
              // Fail open.
            }
          }
          const ev = body as HookTurnEndedEvent;
          const renderEv =
            recoveredFinalText !== undefined ? { ...ev, final_text: recoveredFinalText } : ev;
          const r = renderHookTurn(renderEv, {
            includeCost: !isCoordinator,
            model,
            recoveredFromDb: recoveredFinalText !== undefined,
          });
          const res = await handleStopBody(
            {
              session_id: row.sessionId,
              notification_id: `s:${row.sessionId}:h-${id}`,
              event: r.event,
              message: r.message,
              ...(r.errorKind ? { error_kind: r.errorKind } : {}),
            },
            { afterNotificationId: `m:${row.sessionId}:h-${id}` },
          );
          const outcome = res.status === 202 || res.status === 200 ? "queued" : `error_${res.status}`;
          console.log(
            `[goose-turn-event] type=${body.type} sessionId=${row.sessionId} upstream=${body.upstream_id} outcome=${outcome}${finalTextNote}`,
          );
          return res;
        }
      }

      if (request.method === "GET" && url.pathname === "/sessions") {
        const active = url.searchParams.get("active") === "true";
        const notify = url.searchParams.get("notify") === "true";
        const sessions = storage.sessions.list({ active, notify, now: nowFn() }).map(toLegacySession);
        return Response.json({ ok: true, sessions });
      }

      if (request.method === "POST" && url.pathname === "/cleanup") {
        const now = nowFn();
        const cleanedSessions = storage.sessions.cleanupExpired(now);
        const cleanedTokens = storage.sessionTokens.cleanupExpired(now);
        return Response.json({
          ok: true,
          cleaned: {
            sessions: cleanedSessions,
            tokens: cleanedTokens,
          },
        });
      }

      if (request.method === "POST" && url.pathname === "/injected-prompts") {
        const body = await readJsonBody(request);
        const sessionId =
          typeof body.sessionId === "string" && body.sessionId
            ? body.sessionId
            : typeof body.session_id === "string"
              ? body.session_id
              : "";
        if (!sessionId) {
          return Response.json({ error: "sessionId is required" }, { status: 400 });
        }

        const text = typeof body.text === "string" ? body.text : "";
        if (!text.trim()) {
          return Response.json({ error: "text is required" }, { status: 400 });
        }

        storage.injectedPrompts.record(sessionId, hashPrompt(text), nowFn());
        return Response.json({ recorded: true });
      }

      if (request.method === "POST" && url.pathname === "/mirror") {
        const body = await readJsonBody(request);
        return handleMirrorBody(body);
      }

      if (request.method === "POST" && url.pathname === "/stop") {
        const body = await readJsonBody(request);
        return handleStopBody(body);
      }

      if (request.method === "POST" && url.pathname === "/question-asked") {
        const body = await readJsonBody(request);
        const sessionId = typeof body.session_id === "string" ? body.session_id : "";
        if (!sessionId) {
          return Response.json({ error: "session_id is required" }, { status: 400 });
        }

        const requestId = typeof body.request_id === "string" ? body.request_id : "";
        if (!requestId) {
          return Response.json({ error: "request_id is required" }, { status: 400 });
        }

        const questions = body.questions as QuestionInfoData[] | undefined;
        if (!Array.isArray(questions) || questions.length === 0) {
          return Response.json({ error: "questions array is required" }, { status: 400 });
        }

        const session = storage.sessions.get(sessionId);
        if (!session) {
          return Response.json({ error: "Session not found" }, { status: 404 });
        }
        // NOT for a pull session. A pending question captures every plain
        // message to its session (command-ingest's question-reply path) for the
        // question's TTL, and the pull adapter does not implement
        // deliverQuestionReply, so each captured reply would be dropped as
        // unanswerable. A pull client asks in its own output and is answered by
        // an ordinary reply, which is banked. Refused before anything is stored.
        if (isPullBackend(session)) {
          return Response.json(
            {
              error:
                `session ${sessionId} is a ${PULL_BACKEND_KIND} backend; question cards ` +
                `are not offered to pull sessions (an ordinary reply is banked instead)`,
            },
            { status: 409 },
          );
        }

        storage.sessions.touch(sessionId, nowFn());

        if (!session.notify) {
          return Response.json({ ok: true, notified: false, reason: "notify=false" });
        }

        const label = typeof body.label === "string" ? body.label : null;
        const requestTitle = parseTitle(body.title);

        if (requestTitle !== undefined) {
          storage.sessions.setTitle(sessionId, requestTitle, nowFn());
        }
        const effectiveTitle = requestTitle ?? session.title;

        const now = nowFn();

        // Generate stable notification ID for idempotency
        const notificationId = `q:${sessionId}:${requestId}`;

        // Check if already in outbox (idempotent)
        const existing = storage.outbox.getByNotificationId(notificationId);
        if (existing) {
          if (existing.state === "failed") {
            console.warn(`[question] outbox row failed sessionId=${sessionId} notificationId=${notificationId} failedReason=${existing.failedReason}`);
            return Response.json(
              { ok: false, deliveryState: "failed", notificationId },
              { status: 200 },
            );
          }
          return Response.json(
            { ok: true, deliveryState: existing.state === "sent" ? "sent" : "queued", notificationId },
            { status: existing.state === "sent" ? 200 : 202 },
          );
        }

        // Generate token for the question's inline buttons
        const token = generateToken();

        // Store pending question
        storage.pendingQuestions.store({
          sessionId,
          requestId,
          questions,
          token,
        }, now);

        // Mint session token
        storage.sessionTokens.mint({
          token,
          sessionId,
          chatId: "",
          context: { type: "question", questionRequestId: requestId },
        }, now);

        // Format the notification payload for the outbox
        const resolved = resolveEffectivePolicy(storage, sessionId, now, "question");
        const quiet = resolved.policy === "none" || resolved.policy === "errors-only";
        if (quiet) {
          console.log(
            `[question] quiet session — delivering unthreaded sessionId=${sessionId} origin=${resolved.origin ?? "-"} policy=${resolved.policy}`,
          );
        }

        let notificationPayload: {
          message: { text: string; entities: unknown[] };
          replyMarkup: unknown;
          notificationId: string;
          title?: string;
          dir?: string;
          threaded?: boolean;
          notifyOwner?: true;
        };

        if (questions.length > 1) {
          // Multi-question: wizard mode — show step 1
          const notification = formatQuestionWizardStep({
            label: displayName({ title: effectiveTitle, label: label || session.label, boundTopicKey: session.boundTopicKey, sessionId }),
            questions,
            tag: opts.tagLookup?.get(sessionId) ?? null,
            currentStep: 0,
            cwd: session.cwd,
            token,
            version: 0,
            machineId: opts.machineId,
            sessionId,
          });
          notificationPayload = {
            message: { text: notification.message.text, entities: notification.message.entities },
            replyMarkup: notification.replyMarkup,
            notificationId,
            title: effectiveTitle ?? undefined,
            dir: quiet ? undefined : session.cwd ?? undefined,
            threaded: !quiet,
          };
        } else {
          // Single-question: existing behavior
          const notification = formatQuestionNotification({
            label: displayName({ title: effectiveTitle, label: label || session.label, boundTopicKey: session.boundTopicKey, sessionId }),
            questions,
            tag: opts.tagLookup?.get(sessionId) ?? null,
            cwd: session.cwd,
            token,
            machineId: opts.machineId,
            sessionId,
          });
          notificationPayload = {
            message: { text: notification.message.text, entities: notification.message.entities },
            replyMarkup: notification.replyMarkup,
            notificationId,
            title: effectiveTitle ?? undefined,
            dir: quiet ? undefined : session.cwd ?? undefined,
            threaded: !quiet,
          };
        }

        // A question asks for the owner mention on Slack (D7, pigeon-4ogz.5); the worker's
        // SLACK_NOTIFY_OWNER decides whether it becomes one (unset: no mention at all).
        notificationPayload.notifyOwner = true;

        // Store in outbox — background sender will deliver to the chat
        storage.outbox.upsert({
          notificationId,
          sessionId,
          requestId,
          kind: "question",
          payload: JSON.stringify(notificationPayload),
          token,
          anchorMsgId: session.lastHumanMsgId,
          // Wizard mode sends an array; the first question is what step 1 renders.
          excerpt: excerptOf(questions[0]?.question ?? null),
        }, now);

        return Response.json(
          { ok: true, deliveryState: "accepted", notificationId },
          { status: 202 },
        );
      }

      if (request.method === "POST" && url.pathname === "/question-answered") {
        const body = await readJsonBody(request);
        const sessionId = typeof body.session_id === "string" ? body.session_id : "";
        if (!sessionId) {
          return Response.json({ error: "session_id is required" }, { status: 400 });
        }

        const requestId = typeof body.request_id === "string" ? body.request_id : undefined;
        let deleted: boolean;
        if (requestId) {
          deleted = storage.pendingQuestions.delete(sessionId, requestId);
        } else {
          console.warn(
            `[app] /question-answered received without request_id for sessionId=${sessionId}; falling back to unkeyed delete (replacement hazard)`,
          );
          deleted = storage.pendingQuestions.deleteAnyBySessionId(sessionId);
        }

        // Resolving a question is evidence of presence -- and for one resolved in the
        // TUI this is the ONLY such signal: it creates no user text message, so
        // /mirror never fires, and no chat command reaches poller.dispatch.
        // Without this, a question notification's badge survives an unambiguous act at
        // the keyboard.
        //
        // "Resolved", not "answered": the plugin posts here for question.replied AND
        // question.rejected (opencode-plugin/src/index.ts:722), so dismissing a
        // question also clears. That is intended -- dismissing is still presence.
        // Known residual: opencode exposes HTTP question reply/reject routes, so an
        // external caller could resolve a question with no human involved. Verified at
        // time of writing that no pigeon tooling does this (none of the five swarm
        // tools reference questions); the only repliers are the chat paths, which
        // poller.dispatch already covers.
        //
        // A question resolved in the chat therefore clears TWICE: once at
        // poller.dispatch (#125), once here. Harmless -- but NOT because markAllRead is
        // monotone. Monotonicity makes the pair order-insensitive; it says nothing
        // about time, and markAllRead advances to MAX(id) AT CALL TIME, so anything
        // delivered between the two calls is marked read unseen (the same residual
        // documented at poller.ts:393-402). It is harmless because that window is one
        // reply round-trip wide and the human demonstrably acted immediately before it.
        storage.sessionEvents.markAllRead(sessionId, nowFn());

        return Response.json({ ok: true, cleared: deleted });
      }

      // Advance a session's unread watermark. Declared BEFORE the /sessions/ prefix
      // route below, which would otherwise decode "{id}/read" as the session id.
      //
      // The caller marks read against the snapshot it actually displayed, never
      // "now", so anything delivered between render and keypress stays unread. The
      // repo's MAX() makes a late write from a stale snapshot a no-op, which means
      // the error direction here is always "under-clear" -- self-healing on the next
      // read -- rather than "over-clear", which would silently hide messages nobody
      // saw.
      if (
        request.method === "POST"
        && url.pathname.startsWith("/sessions/")
        && url.pathname.endsWith("/read")
      ) {
        let sessionId: string;
        try {
          sessionId = decodeURIComponent(
            url.pathname.slice("/sessions/".length, -"/read".length),
          );
        } catch {
          // decodeURIComponent throws URIError on a malformed escape (/sessions/%zz/
          // read), which the outer handler would report as a 500. Same reasoning as
          // the JSON guard below: a client's bad input is not a daemon fault.
          return Response.json({ error: "invalid session id encoding" }, { status: 400 });
        }
        if (!sessionId) {
          return Response.json({ error: "session id is required" }, { status: 400 });
        }

        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(request);
        } catch {
          // Without this the outer handler reports a client's bad JSON as a 500.
          // The picker writes here fire-and-forget, so a malformed body must not
          // masquerade as a daemon fault in the logs.
          return Response.json({ error: "invalid JSON body" }, { status: 400 });
        }

        const lastEventId = body.last_event_id;
        if (
          typeof lastEventId !== "number"
          || !Number.isInteger(lastEventId)
          || lastEventId < 0
        ) {
          return Response.json(
            { error: "last_event_id must be a non-negative integer" },
            { status: 400 },
          );
        }

        // CLAMP against what the ledger could actually have issued.
        //
        // unreadBySession returns lastEventId AND lastEventAt from the same
        // query, and the picker holds both, so sending the TIMESTAMP where the
        // id belongs is a plain field mix-up -- and under the MAX() upsert
        // below that would permanently hide every future event for this
        // session, with no error, no log, and no way back short of manual SQL.
        // A badge that simply never appears again is indistinguishable from
        // "you have read everything", the exact silent-and-unrecoverable
        // failure this feature exists to prevent.
        //
        // An honest client read its id from this same database, so its value
        // is always <= the global max, and the race runs only in the reject
        // direction: a concurrent append raises the ceiling, never lowers it.
        // REJECT rather than silently capping, so a client bug surfaces as a
        // badge that visibly refuses to clear instead of being absorbed.
        const ceiling = storage.sessionEvents.maxEventIdForSession(sessionId);
        if (lastEventId > ceiling) {
          // LOG, because the caller is fire-and-forget and will never read this
          // body. Without a line here the only symptom of a client bug is badges
          // that quietly stop clearing -- the original complaint minus the data
          // loss. Matches the "[stop] rejected" lines above.
          console.warn(
            `[read] rejected last_event_id ${lastEventId} for ${sessionId}: `
              + `exceeds this session's max event id ${ceiling}`,
          );
          return Response.json(
            {
              error: "last_event_id exceeds this session's maximum event id",
              last_event_id: lastEventId,
              max_event_id: ceiling,
            },
            { status: 400 },
          );
        }

        // Deliberately no 404 for an unknown session. The ledger outlives the
        // sessions row by design, so a read for a session the reaper has already
        // removed is still meaningful and must be recorded.
        storage.sessionEvents.advanceRead(sessionId, lastEventId, nowFn());
        return Response.json({ ok: true });
      }

      if (
        request.method === "POST"
        && url.pathname.startsWith("/sessions/")
        && url.pathname.endsWith("/rename")
      ) {
        let sessionId: string;
        try {
          sessionId = decodeURIComponent(
            url.pathname.slice("/sessions/".length, -"/rename".length),
          );
        } catch {
          // decodeURIComponent throws URIError on a malformed escape (/sessions/%zz/rename),
          // which the outer handler would report as a 500. Same reasoning as the JSON guard
          // below: a client's bad input is not a daemon fault.
          return Response.json({ error: "invalid session id encoding" }, { status: 400 });
        }
        if (!sessionId) {
          return Response.json({ error: "session id is required" }, { status: 400 });
        }

        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(request);
        } catch {
          return Response.json({ error: "invalid JSON body" }, { status: 400 });
        }

        return await handleSessionRename(
          { storage, ...options.sessionRename },
          sessionId,
          body,
        );
      }

      if (url.pathname.startsWith("/sessions/")) {
        const sessionId = decodeURIComponent(url.pathname.slice("/sessions/".length));

        if (request.method === "GET") {
          const session = storage.sessions.get(sessionId);
          if (!session) {
            return Response.json({ error: "Session not found" }, { status: 404 });
          }
          return Response.json({ ok: true, session: toLegacySession(session) });
        }

        if (request.method === "DELETE") {
          storage.sessions.delete(sessionId);
          if (onSessionDelete) {
            await onSessionDelete(sessionId);
          }
          return Response.json({ ok: true });
        }
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return Response.json({ error: message }, { status: 500 });
    }
  };
}
