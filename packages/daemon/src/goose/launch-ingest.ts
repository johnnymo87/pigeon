import { ChatMessageBuilder, type ChatEntity } from "../chat-message.js";
import {
  applyResolvedInheritedTag,
  expandShorthand,
  resolveHome,
  resolveInheritedTag,
  tagLaunchedSession,
  type ResolvedInheritedTag,
} from "../worker/launch-ingest.js";
import { isValidTag } from "../worker/tag-ingest.js";
import type { OcTagsRunner } from "../worker/oc-tags.js";
import type { EnsureTopicResult } from "../worker/poller.js";
import { registerGooseSession, type GooseSessionStore } from "./register-session.js";
import { classifyReachability, type Reachability } from "./preflight.js";
import type { DefaultModelResolver } from "./default-model-hook.js";
import type { SessionRecord } from "../storage/types.js";

/**
 * `/launch --backend goose`: minting a goose session and driving its first turn.
 *
 * THE PROPERTY THIS MODULE IS SHAPED AROUND: it never throws. Every failure is
 * reported to the human and the command is acked.
 *
 * AFTER the mint, throwing would be actively destructive: the poller skips the
 * ack and the redelivered launch mints a SECOND goose session, leaving the human
 * with two, one of which nobody is watching.
 *
 * BEFORE the mint, throwing looks safe -- nothing exists to duplicate -- and is
 * not, on this path. `MAX_REDELIVERIES` lives in `ingestWorkerCommand`, which
 * only the `execute` command type enters; `onLaunch` calls this module directly.
 * So a throw here buys a retry every 60s for up to 24h with NOTHING said to the
 * human, and the most common failure of all is "goose serve was not running".
 * An unbounded silent retry is a worse answer than a lost launch, which costs
 * one retyped line. The opencode launch path already answers this way: unhealthy
 * serve, say so, ack.
 *
 * EVERY AWAIT IS BOUNDED, for the reason the runner gives at its own deadline:
 * the poller dispatches SERIALLY, so one unbounded await freezes command
 * delivery for every session on the machine -- including another session's
 * /interrupt -- and the ACP client deliberately has no per-request timeout, so a
 * socket that opens and then never answers would hang forever.
 *
 * WHY A THROWAWAY CLIENT MINTS THE SESSION. The runner is per-session and builds
 * its own client, and its `ensureConnected` is private -- so there is no client
 * to borrow before the session exists. A separate short-lived connection opens
 * the session, and the runner's own connection then drives it. That this works
 * at all is a measured property of goose 1.48.0, not an assumption: a session
 * minted on one connection is promptable from another after the first closes
 * (scripts/goose-id-split-probe.ts).
 *
 * WHY THE PROMPT GOES THROUGH THE RUNNER rather than the minting client: the
 * runner owns the turn, routes `session/update` frames to the transcript, and
 * reports the stop to the chat. Prompting on the throwaway client would run a
 * real turn that nobody was listening to.
 */

export interface GooseLaunchRunner {
  deliver(commandId: string, text: string): Promise<unknown>;
}

/** The subset of GooseAcpClient this path needs, narrowed so tests can fake it. */
export interface GooseMintClient {
  readonly isHonk?: boolean;
  connect(): Promise<void>;
  newSession(cwd: string): Promise<string>;
  /** Needed for `/launch --model` and default-model hook; see GooseAcpClient.setModel. */
  setModel?(sessionId: string, model: string): Promise<void>;
  /** Read-only model check via `_honk/model/list` so confirmation reports the actual model. */
  listModels?(sessionId: string, opts?: { allProviders?: boolean }): Promise<{ current: string | null }>;
  close(): void;
}

/**
 * Keeps an explicitly chosen model from being moved by the fleet model switch
 * (eng-agent-platform `model-switch pin <session> <opus|neon>`). Called with
 * `goose:<native id>`. MUST NOT THROW: returns the line to show in chat, or
 * null when there is nothing worth saying.
 */
export type GooseModelHolder = (target: string, model: string) => Promise<string | null>;

export interface GooseLaunchInput {
  commandId: string;
  directory: string;
  prompt: string;
  chatId: string;
  machineId?: string;
  /** Where this daemon's goose serve listens. */
  acpUrl: string;
  acpToken?: string;
  sessions: GooseSessionStore;
  runnerFor: (session: SessionRecord) => GooseLaunchRunner;
  createMintClient: (url: string, token: string) => GooseMintClient;
  /** Registers the new session with the worker, so replies can route to it. */
  onSessionStart?: (sessionId: string, notify: boolean, label?: string | null) => Promise<void> | void;
  /**
   * MUST NOT THROW. It is called from inside this module's own failure
   * handling, so a throw here would escape and redeliver the launch -- the one
   * thing the whole module is arranged to prevent. The production sender
   * swallows send failures; see createChatReplySender.
   */
  sendChatReply: (
    chatId: string,
    text: string,
    entities?: ChatEntity[],
    urlButtons?: Array<Array<{ text: string; url: string }>>,
  ) => Promise<void>;
  /** Ensures the new session's Slack channel exists right after launch. */
  ensureTopic?: (
    params: { sessionId: string; dir: string; title?: string; provisional?: boolean },
    signal?: AbortSignal,
  ) => Promise<EnsureTopicResult>;
  /** Bound on the ensureTopic call. */
  channelTimeoutMs?: number;
  now?: () => number;
  /** Bound on the two mint calls. See the file header. */
  mintTimeoutMs?: number;
  /**
   * `/launch --backend goose --tag <tag>`. Applied as `set -- <tag>
   * goose:<native id>`: session-tags keys goose sessions by goose's own id,
   * never by pigeon's gse_ id (which it refuses).
   */
  tag?: string;
  /**
   * The /launch's context session (its topic or a swipe-reply), set by the
   * worker when there is no `--tag`. Resolved through `sessions` exactly as on
   * the opencode path, including the coordinator-program rule.
   */
  inheritFromSessionId?: string;
  /** null (or absent) means oc-tags is not installed on this machine. */
  runOcTags?: OcTagsRunner | null;
  /** The inheritance `which`, on a short budget. Absent: falls back to runOcTags. */
  runOcTagsWhich?: OcTagsRunner | null;
  /**
   * Called with the PIGEON id once a tag is written, so the footer's cached
   * tag (keyed by pigeon id) is refetched. A throw is swallowed.
   */
  onTagged?: (sessionId: string) => void;
  /**
   * Opens the new session in `honk chat` in nvim+tmux (honk-9qf.30), called
   * with `goose:<native id>` once the first prompt was accepted -- the target
   * form `oc-auto-attach` resolves through `honk list`. Fire-and-forget and
   * best-effort: a throw is logged and swallowed. Absent: nothing is opened.
   */
  autoAttach?: (target: string) => void;
  /**
   * `/launch --model <id>`: the session's starting model, set with
   * `session/set_config_option` before the first prompt. A model goose refuses
   * leaves the session unprompted, so no turn runs on a model nobody asked for.
   */
  model?: string;
  /** Pins an explicit `model` against the fleet model switch. Absent: no pin. */
  holdModel?: GooseModelHolder | null;
  /**
   * Host default-model hook (`$HONK_DEFAULT_MODEL_CMD` or
   * `~/.config/honk/default-model-cmd`), consulted when `--model` is omitted.
   * Sessions launched via the hook are NOT pinned so they follow the fleet
   * Opus/Neon switch and Neon cap.
   */
  resolveDefaultModel?: DefaultModelResolver;
  /** Read-only fallback to read the session's model from goose sessions.db. */
  lookupGooseModel?: (backendSessionId: string) => string | undefined;
  /** Injected for tests. */
  reachability?: typeof classifyReachability;
  mintPigeonId?: () => string;
}

/**
 * The same bound the runner uses for its non-turn calls, and for the same
 * reason: a handshake or a session/new is distinguishable from a TURN, which
 * may legitimately take minutes. Opening a session is not a turn.
 */
const MINT_TIMEOUT_MS = 10_000;
const CHANNEL_TIMEOUT_MS = 10_000;
const MAX_PROVISIONAL_LAUNCH_TITLE_LEN = 48;

export function provisionalLaunchTitle(prompt: string): string {
  const cleaned = prompt.replace(/\s+/g, " ").trim().replace(/ · /g, " - ");
  if (!cleaned) return "";
  if (cleaned.length <= MAX_PROVISIONAL_LAUNCH_TITLE_LEN) return cleaned;
  let end = MAX_PROVISIONAL_LAUNCH_TITLE_LEN;
  if (cleaned[end] !== " ") {
    const lastSpace = cleaned.lastIndexOf(" ", end - 1);
    if (lastSpace >= 20) end = lastSpace;
  }
  const lastCode = cleaned.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return cleaned.slice(0, end).trimEnd();
}

/** Rejects if `p` has not settled within `ms`. Does not cancel `p`. */
async function withDeadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`goose ${what} did not answer within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Turns a preflight verdict into a message, or null to proceed.
 *
 * Every verdict reports rather than throwing -- see the file header. The
 * delivery adapter throws for `unreachable`, and that difference is deliberate:
 * there the command is the human's message to a live session, here it is one
 * retyped line, and only the adapter's path has a bounded redelivery counter.
 *
 * Exhaustive by construction: adding a Reachability variant makes the end of
 * this function reachable and fails the build under `strict`.
 */
function refusalFor(reach: Reachability, endpoint: string): string | null {
  switch (reach.kind) {
    case "ok":
      return null;
    case "auth-failed":
      return `goose rejected pigeon's token for ${endpoint}. Check PIGEON_GOOSE_ACP_TOKEN against the serve's GOOSE_SERVER__SECRET_KEY.`;
    case "not-goose":
      return `${endpoint} answered like something other than a goose serve (HTTP ${reach.status}). Check the port.`;
    case "unreachable":
      return `goose serve is not reachable at ${endpoint}: ${reach.cause}. Start it and re-send the launch.`;
  }
}

function isMethodNotFound(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { code?: unknown }).code === -32601);
}

/**
 * Reads back the session's active model so the confirmation reports what the
 * session actually got rather than assuming `setModel` or the server default.
 * Prefers honkd's `_honk/model/list` (read-only) and falls back to the
 * read-only `sessions.db` lookup for bare goose or older honkd. Never throws.
 */
async function readActualModel(
  client: GooseMintClient,
  backendSessionId: string,
  timeoutMs: number,
  lookupGooseModel: ((backendSessionId: string) => string | undefined) | undefined,
  commandId: string,
): Promise<string | undefined> {
  if (client.listModels && client.isHonk !== false) {
    try {
      const list = await withDeadline(
        client.listModels(backendSessionId, { allProviders: false }),
        timeoutMs,
        "read model",
      );
      const current = typeof list?.current === "string" ? list.current.trim() : "";
      if (current) return current;
    } catch (err) {
      if (!isMethodNotFound(err)) {
        console.warn(`[goose-launch] commandId=${commandId} could not read back model for ${backendSessionId}:`, err);
      }
    }
  }
  if (lookupGooseModel) {
    try {
      const fromDb = lookupGooseModel(backendSessionId)?.trim();
      if (fromDb) return fromDb;
    } catch (err) {
      console.warn(`[goose-launch] commandId=${commandId} lookupGooseModel failed for ${backendSessionId}:`, err);
    }
  }
  return undefined;
}

export async function ingestGooseLaunchCommand(input: GooseLaunchInput): Promise<void> {
  const { chatId, machineId, acpUrl, sendChatReply } = input;
  const directory = resolveHome(expandShorthand(input.directory));
  const machineLabel = machineId ? ` on ${machineId}` : "";
  const token = input.acpToken ?? "";
  const now = input.now ?? Date.now;

  // --- Before the mint. Throwing here is safe.
  const probe = input.reachability ?? classifyReachability;
  const refusal = refusalFor(await probe(acpUrl, token), acpUrl);
  if (refusal) {
    await sendChatReply(chatId, refusal);
    return;
  }

  // No goose model id contains a slash (honk-models.nix, codex-lb-models.nix);
  // provider/model is opencode's spelling. With goose the machine default on
  // devbox and the Mac, this is the likely mistake, and goose would accept it
  // and fail the first turn. Refused before anything is minted.
  if (input.model !== undefined && input.model.includes("/")) {
    await sendChatReply(
      chatId,
      `Did not launch${machineLabel}: ${input.model} looks like a provider/model id. ` +
        "goose takes a bare model id such as gemini-4-neon or claude-opus-5-5.",
    );
    return;
  }

  // When `--model` is omitted and the host has a default-model hook
  // (`$HONK_DEFAULT_MODEL_CMD` or `~/.config/honk/default-model-cmd`), run it
  // BEFORE `session/new` with the session's lowercased tag (matching
  // `honk launch`'s contract). If the tag is inherited, resolve it once here
  // and reuse that resolution when tagging after the prompt so `oc-tags which`
  // never runs twice.
  let hookModel: string | undefined;
  let modelWarning: string | undefined;
  let preResolvedInherit: ResolvedInheritedTag | undefined;
  if (input.model === undefined && input.resolveDefaultModel?.hasHook()) {
    let hookTag: string | undefined;
    if (input.tag !== undefined) {
      if (isValidTag(input.tag)) hookTag = input.tag.toLowerCase();
    } else if (input.inheritFromSessionId !== undefined) {
      preResolvedInherit = await resolveInheritedTag(
        {
          commandId: input.commandId,
          inheritFromSessionId: input.inheritFromSessionId,
          sessions: input.sessions,
          runOcTags: input.runOcTags ?? null,
          ...(input.runOcTagsWhich !== undefined ? { runOcTagsWhich: input.runOcTagsWhich } : {}),
        },
        machineLabel,
      );
      if (preResolvedInherit.kind === "resolved") {
        hookTag = preResolvedInherit.tag.toLowerCase();
      }
    }
    const outcome = await input.resolveDefaultModel.resolve(hookTag);
    if (outcome.kind === "ok") {
      hookModel = outcome.model;
      if (outcome.note) {
        console.warn(`[goose-launch] commandId=${input.commandId} default-model hook note: ${outcome.note}`);
        modelWarning = `Default-model hook: ${outcome.note}`;
      }
    } else if (outcome.kind === "failed") {
      console.warn(`[goose-launch] commandId=${input.commandId} default-model hook failed: ${outcome.reason}`);
      modelWarning = `Default-model hook failed (${outcome.reason}); launched on goose's default.`;
    }
  }

  const timeoutMs = input.mintTimeoutMs ?? MINT_TIMEOUT_MS;
  const client = input.createMintClient(acpUrl, token);
  let backendSessionId: string;
  try {
    // Both bounded. Preflight proved something answered HTTP, which says
    // nothing about whether the ACP handler behind it is healthy -- a wedged
    // serve accepts the upgrade and then never replies, and nothing else here
    // would ever end that wait.
    await withDeadline(client.connect(), timeoutMs, "connect");
    backendSessionId = await withDeadline(client.newSession(directory), timeoutMs, "session/new");
  } catch (err) {
    // Still before the mint, so no PIGEON session was created -- but reporting
    // rather than throwing, because a throw on this path is an unbounded silent
    // retry.
    //
    // A GOOSE session may nonetheless exist here. `newSession` refuses a
    // session whose extension set it cannot verify, and that refusal happens
    // after goose has already committed the session; goose only cleans up after
    // its OWN errors, not after a client rejecting a successful response. The
    // orphan is inert -- nothing ever prompts it, so no turn runs -- and the
    // goose session id is in the thrown message below, which is what makes it
    // findable rather than merely leaked.
    // Not retried, so this cannot accumulate.
    try { client.close(); } catch { /* closing a dead socket is not a failure */ }
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[goose-launch] commandId=${input.commandId} could not start a session:`, err);
    await sendChatReply(chatId, `Could not start a goose session${machineLabel}: ${message}`);
    return;
  }
  // The session exists from here on. Everything below reports; nothing throws.

  let actualModel: string | undefined;
  if (input.model !== undefined) {
    // An explicit model goes on BEFORE anything can prompt the session, on the
    // client that minted it. A refusal (or a serve too old to switch) stops the
    // launch here rather than running the first turn on the default model while
    // the human believes it ran on the one they named. The goose session is left
    // inert, exactly like the extension-refusal orphan above, and is named.
    let modelError: string | undefined;
    if (!client.setModel) {
      modelError = "this daemon's goose client cannot switch models";
    } else {
      try {
        await withDeadline(client.setModel(backendSessionId, input.model), timeoutMs, "set model");
      } catch (err) {
        modelError = err instanceof Error ? err.message : String(err);
      }
    }
    if (modelError === undefined) {
      actualModel = await readActualModel(client, backendSessionId, timeoutMs, input.lookupGooseModel, input.commandId);
      if (actualModel !== undefined && actualModel !== input.model) {
        modelError = `session is on ${actualModel}, not ${input.model}`;
      }
    }
    if (modelError !== undefined) {
      try { client.close(); } catch { /* as above */ }
      console.warn(`[goose-launch] commandId=${input.commandId} could not set model ${input.model} on ${backendSessionId}: ${modelError}`);
      await sendChatReply(
        chatId,
        `Could not start a goose session${machineLabel} on model ${input.model}: ${modelError}\n` +
          `Nothing was prompted (goose id ${backendSessionId} is left unused). Check the id against /model in honk chat, or launch without --model.`,
      );
      return;
    }
  } else {
    // Hook-resolved default model: set before the first prompt, never pinned.
    // Any failure here warns plainly and proceeds on goose's default rather
    // than blocking the launch.
    let hookSetError: string | undefined;
    if (hookModel !== undefined) {
      if (!client.setModel) {
        hookSetError = "this daemon's goose client cannot switch models";
      } else {
        try {
          await withDeadline(client.setModel(backendSessionId, hookModel), timeoutMs, "set model");
        } catch (err) {
          hookSetError = err instanceof Error ? err.message : String(err);
        }
      }
      if (hookSetError !== undefined) {
        console.warn(`[goose-launch] commandId=${input.commandId} could not set default model ${hookModel} on ${backendSessionId}: ${hookSetError}`);
      }
    }
    actualModel = await readActualModel(client, backendSessionId, timeoutMs, input.lookupGooseModel, input.commandId);
    if (hookModel !== undefined) {
      if (hookSetError !== undefined) {
        // Reconcile against read-back: if a timed-out setModel actually took
        // effect, don't contradict the reported model with "launched on default".
        if (actualModel !== hookModel) {
          const fallbackLabel = actualModel ? `${actualModel}` : "goose's default";
          modelWarning = `Could not set default model ${hookModel} (${hookSetError}); launched on ${fallbackLabel}.`;
        }
      } else if (actualModel !== undefined && actualModel !== hookModel) {
        console.warn(`[goose-launch] commandId=${input.commandId} default-model hook requested ${hookModel} but session ${backendSessionId} is on ${actualModel}`);
        modelWarning = `Default-model hook requested ${hookModel}, but session is on ${actualModel}.`;
      } else if (actualModel === undefined) {
        modelWarning = `Default-model hook requested ${hookModel}, but could not read back the session's active model.`;
      }
    }
  }
  try { client.close(); } catch { /* as above */ }

  // An explicit model is a choice, so where the fleet model switch could move
  // it, it is pinned. Before ANYTHING else -- registration, the first prompt
  // -- because a never-called session is exactly what the 1-minute controller
  // moves at once (no last call means cold). If the launch fails after this,
  // the pin sits on an unused session and does nothing.
  let holdLine: string | null = null;
  if (input.model !== undefined && input.holdModel) {
    try {
      holdLine = await input.holdModel(`goose:${backendSessionId}`, input.model);
    } catch (err) {
      holdLine = `\u26A0\uFE0F model pin failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // --- After the mint. A throw here would duplicate the session, so this
  // section reports every failure and the function returns normally.
  let sessionId: string | undefined;
  let failure: string | undefined;
  try {
    const registered = registerGooseSession(
      input.sessions,
      {
        machineId,
        backendSessionId,
        endpoint: acpUrl,
        cwd: directory,
        label: backendSessionId,
        authToken: input.acpToken ?? null,
      },
      now(),
      input.mintPigeonId,
    );
    if (!registered.ok) {
      // Only reachable if goose handed back an id that collides with an
      // existing session of another kind, which should not happen -- but
      // "should not happen" is not a reason to drop it silently.
      failure = `could not register it: ${registered.conflict}`;
    } else {
      sessionId = registered.sessionId;
      const session = input.sessions.get(sessionId);
      if (!session) throw new Error(`session ${sessionId} vanished immediately after registration`);

      // Announce BEFORE prompting: the worker routes the turn's stop
      // notification using this registration, so a turn that finished first
      // would have nowhere to report.
      await input.onSessionStart?.(sessionId, true, backendSessionId);

      const outcome = await input.runnerFor(session).deliver(input.commandId, input.prompt);
      // A runner can decline without throwing. Unreachable for a runner this
      // fresh, but announcing "you'll get a message when the turn ends" over a
      // prompt that was never sent is the kind of quiet lie this path exists to
      // avoid.
      if (outcome && typeof outcome === "object" && "ok" in outcome && outcome.ok === false) {
        failure = `its first prompt was not accepted: ${String((outcome as { error?: unknown }).error ?? "unknown reason")}`;
      }
    }
  } catch (err) {
    console.error(`[goose-launch] commandId=${input.commandId} failed after minting ${backendSessionId}:`, err);
    failure = `starting its first turn failed: ${err instanceof Error ? err.message : String(err)}`;
  }

  let channelUrl: string | null = null;
  let channelWarning: string | null = null;
  let channelReady = false;
  if (failure === undefined && sessionId !== undefined && input.ensureTopic) {
    const channelTimeoutMs = input.channelTimeoutMs ?? CHANNEL_TIMEOUT_MS;
    let timedOut = false;
    try {
      // Do NOT abort the HTTP request on timeout: aborting disconnects the
      // client and lets Cloudflare cancel the worker mid-create after Slack
      // created the channel but before D1 finalize(), which would orphan the
      // channel and cause the lazy first-turn path to create a second one.
      // Instead, stop waiting here so the poller stays responsive while the
      // in-flight worker call finishes finalizing in the background.
      const p = input.ensureTopic({
        sessionId,
        dir: directory,
        title: provisionalLaunchTitle(input.prompt),
        provisional: true,
      });
      p.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      let res: EnsureTopicResult;
      try {
        res = await Promise.race([
          p,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(new Error(`timed out after ${channelTimeoutMs}ms`));
            }, channelTimeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (res.ok) {
        channelReady = true;
        channelUrl = res.url;
      } else {
        const reason = res.error || "unknown error";
        console.warn(`[goose-launch] commandId=${input.commandId} ensureTopic failed for ${sessionId}: ${reason}`);
        channelWarning = `Could not create Slack channel now (${reason}). It will be created when the first turn ends.`;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[goose-launch] commandId=${input.commandId} ensureTopic error for ${sessionId}: ${reason}`);
      channelWarning = timedOut
        ? `Slack is slow (${reason}); the channel may still appear shortly, otherwise it will be created when the first turn ends.`
        : `Could not create Slack channel now (${reason}). It will be created when the first turn ends.`;
    }
  }

  // Open it in honk chat once the first prompt is in, as the opencode path
  // opens its TUI. `deliver` returned without waiting for the turn, so the tab
  // opens while the turn runs. Before tagging, which can take seconds, and
  // outside the try above so a throw cannot be relabelled as a launch failure.
  if (failure === undefined && sessionId !== undefined && input.autoAttach) {
    try {
      input.autoAttach(`goose:${backendSessionId}`);
    } catch (err) {
      console.warn(`[goose-launch] commandId=${input.commandId} autoAttach failed for goose:${backendSessionId}:`, err);
    }
  }

  // Tag once the session is registered, whether or not its first prompt went
  // through: the session exists and will be revived, and its spend belongs to
  // the work it was launched for either way. After the prompt, like the
  // opencode path, so bookkeeping never delays the turn; session-tags joins
  // costs at read time, so a tag written a second late still covers every
  // dollar. Never throws (see tagLaunchedSession).
  let tagLine: string | null = null;
  if (sessionId !== undefined && (input.tag !== undefined || input.inheritFromSessionId !== undefined)) {
    const pigeonId = sessionId;
    const tagInput = {
      commandId: input.commandId,
      ...(input.tag !== undefined ? { tag: input.tag } : {}),
      ...(input.inheritFromSessionId !== undefined ? { inheritFromSessionId: input.inheritFromSessionId } : {}),
      sessions: input.sessions,
      runOcTags: input.runOcTags ?? null,
      ...(input.runOcTagsWhich !== undefined ? { runOcTagsWhich: input.runOcTagsWhich } : {}),
      onTagged: () => input.onTagged?.(pigeonId),
    };
    if (preResolvedInherit !== undefined) {
      tagLine = await applyResolvedInheritedTag(preResolvedInherit, tagInput, `goose:${backendSessionId}`, machineLabel);
      if (tagLine) {
        console.log(`[launch-ingest] tag commandId=${input.commandId} session=goose:${backendSessionId} inherit=${input.inheritFromSessionId}: ${tagLine}`);
      }
    } else {
      tagLine = await tagLaunchedSession(
        tagInput,
        // registerGooseSession stored this as backend_session_id; it is goose's
        // own id and the key goose spend is ledgered under.
        `goose:${backendSessionId}`,
        machineLabel,
      );
    }
  }

  // Sending is OUTSIDE the try on purpose. Inside, a send that threw would be
  // caught and relabelled as a launch failure -- reporting the wrong cause for
  // a session that had actually started fine. `sendChatReply` is documented
  // as non-throwing; this makes the module correct even if that is ever untrue.
  try {
    if (failure !== undefined) {
      // Naming the ids is the point: the session really was created, so the
      // human must be able to reach it rather than be told the launch "failed"
      // and leave it orphaned.
      const idPart = sessionId ? ` (session ${sessionId}, goose id ${backendSessionId})` : ` (goose id ${backendSessionId})`;
      const extraPart =
        (tagLine ? `\n\u{1F3F7} ${tagLine}` : "") +
        (holdLine ? `\n${holdLine}` : "") +
        (modelWarning ? `\n\u26A0\uFE0F ${modelWarning}` : "");
      await sendChatReply(chatId, `The goose session was created${machineLabel}${idPart}, but ${failure}${extraPart}`);
      return;
    }

    const reportedModel = actualModel ?? input.model;
    const builder = new ChatMessageBuilder()
      .append(`goose session started${machineLabel}:\n\u{1F194} `)
      .appendCode(sessionId!)
      .append("\n\u{1F4C2} ")
      .appendCode(directory)
      // goose's own name for it, which is what `goose session list` shows --
      // pigeon's id means nothing outside pigeon.
      .append("\n\u{1FABF} goose id ")
      .appendCode(backendSessionId);
    if (reportedModel !== undefined) {
      builder.append("\n\u{1F916} model ").appendCode(reportedModel);
      if (holdLine) builder.append(` (${holdLine})`);
    }
    if (modelWarning) builder.append(`\n\u26A0\uFE0F ${modelWarning}`);
    if (tagLine) builder.append(`\n\u{1F3F7} ${tagLine}`);
    if (channelWarning) builder.append(`\n\u26A0\uFE0F ${channelWarning}`);
    const closingLine = channelReady
      ? "\n\nChannel is ready \u2014 you can write there while the first turn runs."
      : "\n\nYou'll get a message when the turn ends.";
    const msg = builder
      // Deliberately NOT the opencode path's "the pigeon plugin will notify
      // you": goose has no plugin, which is the whole reason this path exists.
      // The runner reports the turn instead.
      .append(closingLine)
      .build();
    if (channelUrl) {
      await sendChatReply(chatId, msg.text, msg.entities, [[{ text: "Open channel", url: channelUrl }]]);
    } else {
      await sendChatReply(chatId, msg.text, msg.entities);
    }
  } catch (err) {
    // Last resort. The session exists and is registered either way; losing the
    // confirmation is survivable, redelivering the launch is not.
    console.error(`[goose-launch] commandId=${input.commandId} could not report its result:`, err);
  }
}
