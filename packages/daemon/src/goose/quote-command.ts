import { GOOSE_BACKEND_KIND } from "./backend-kind";
import { GooseProtocolError } from "./acp-client";
import { backendSessionIdOf, type SessionRecord } from "../storage/types";
import { coordinatorProgramOf } from "../tag-key";
import { displayName } from "../notification-service";
import { excerptOf } from "../text";
import { splitChatMessage } from "../split-message";
import { withDeadline } from "./deadline";
import { NON_TURN_TIMEOUT_MS } from "./session-runner";
import {
  QuoteUnsupportedError,
  isValidQuoteMetadata,
  type QuotePick,
  type QuoteRequest,
  type QuoteResult,
  type StoredQuote,
} from "./quote-types";
import {
  capPassages,
  defuseBroadcasts,
  emptyText,
  flattenPassages,
  formatUnmatchedNotesPlain,
  pickLabel,
  quoteBodyMarkdown,
  quoteBodyText,
} from "./quote-render";
import type { QuoteMessage } from "../worker/poller";
import type { UpsertOutboxInput } from "../storage/outbox-repo";

export interface QuoteClient {
  isHonk: boolean;
  connect(): Promise<void>;
  quote(req: QuoteRequest, opts?: { timeoutMs?: number }): Promise<QuoteResult>;
  close(): void;
}

export interface QuoteHandlerDeps {
  getSession: (id: string) => SessionRecord | null;
  createClient: (url: string, token?: string) => QuoteClient;
  reply?: (text: string, msg?: QuoteMessage) => Promise<void> | void;
  sendChatReply?: (msg: QuoteMessage, text: string) => Promise<void> | void;
  upsertOutbox: (input: UpsertOutboxInput, now?: number) => void;
  machineId: string;
  now?: () => number;
  log?: (msg: string, ...args: unknown[]) => void;
}

const COMMAND_DEDUPE_TTL_MS = 60 * 60 * 1000; // 1 hour

async function sendReply(
  text: string,
  msg: QuoteMessage,
  deps: QuoteHandlerDeps,
): Promise<void> {
  if (deps.reply) {
    await deps.reply(text, msg);
  } else if (deps.sendChatReply) {
    await deps.sendChatReply(msg, text);
  }
}

function withPreservedNotes(text: string, notes: string | undefined): string {
  if (!notes) return text;
  return `${text}\n\nYour notes (copy before retrying):\n${defuseBroadcasts(notes)}`;
}

function formatPick(pick: QuotePick): string {
  if (pick.kind === "last") return `last:${pick.n}`;
  if (pick.kind === "after") return pick.inclusive ? "after:inclusive" : "after";
  if (pick.kind === "time") return `time:${pick.from}`;
  return pick.kind;
}

function isUnsupportedAfterError(pick: QuotePick, err: unknown): boolean {
  if (pick.kind !== "after") return false;
  if (!(err instanceof GooseProtocolError) || err.code !== -32602) return false;
  return /after|unknown variant|pick/i.test(err.message);
}

function isUnsupportedTimeError(pick: QuotePick, err: unknown): boolean {
  if (pick.kind !== "time") return false;
  if (!(err instanceof GooseProtocolError) || err.code !== -32602) return false;
  return /unknown variant|expected one of/i.test(err.message);
}

function countNonEmptyLines(notes: string | undefined): number {
  if (!notes) return 0;
  return notes.split(/\r?\n/).filter((line) => line.trim() !== "").length;
}

export function createQuoteHandler(
  deps: QuoteHandlerDeps,
): (msg: QuoteMessage) => Promise<void> {
  const seenCommandIds = new Map<string, number>();
  const nowFn = deps.now ?? Date.now;
  const log =
    deps.log ??
    ((m: string, ...args: unknown[]) =>
      console.log(
        `[quote-command] ${m}`,
        ...args.map((a) => (a !== null && typeof a === "object" ? JSON.stringify(a) : a)),
      ));

  async function run(msg: QuoteMessage): Promise<void> {
    const startedAt = nowFn();
    const pick = msg.metadata!.pick;
    const pickStr = formatPick(pick);
    const full = msg.metadata!.full;
    const parentQuoteId =
      typeof msg.metadata!.parentQuoteId === "string" && msg.metadata!.parentQuoteId.length > 0
        ? msg.metadata!.parentQuoteId
        : undefined;
    const notes =
      typeof msg.metadata!.notes === "string" && msg.metadata!.notes.trim() !== ""
        ? msg.metadata!.notes.trim()
        : undefined;
    const notesChars = notes ? notes.length : 0;
    const notesLines = countNonEmptyLines(notes);

    const session = deps.getSession(msg.sessionId);
    if (!session) {
      log("rejected", {
        commandId: msg.commandId,
        sessionId: msg.sessionId,
        reason: "session_not_found",
        pick: pickStr,
        full,
        notesChars,
        notesLines,
      });
      await sendReply(withPreservedNotes("Session not found", notes), msg, deps);
      return;
    }

    if (session.backendKind !== GOOSE_BACKEND_KIND) {
      log("rejected", {
        commandId: msg.commandId,
        sessionId: session.sessionId,
        reason: "unsupported_backend",
        backendKind: session.backendKind,
        pick: pickStr,
        full,
        notesChars,
        notesLines,
      });
      await sendReply(
        withPreservedNotes("/quote works only for goose sessions for now.", notes),
        msg,
        deps,
      );
      return;
    }

    if (!session.backendEndpoint) {
      log("rejected", {
        commandId: msg.commandId,
        sessionId: session.sessionId,
        reason: "missing_endpoint",
        pick: pickStr,
        full,
        notesChars,
        notesLines,
      });
      await sendReply(
        withPreservedNotes(`Session ${msg.sessionId} has no backendEndpoint.`, notes),
        msg,
        deps,
      );
      return;
    }

    const backendSessionId = backendSessionIdOf(session);
    const coord = coordinatorProgramOf(session);
    const tag = coord && "program" in coord ? coord.program : undefined;

    log("start", {
      commandId: msg.commandId,
      sessionId: session.sessionId,
      backendSessionId,
      pick: pickStr,
      full,
      ...(tag ? { tag } : {}),
      notesChars,
      notesLines,
    });

    const client = deps.createClient(
      session.backendEndpoint,
      session.backendAuthToken ?? undefined,
    );

    let result: QuoteResult;
    let rpcMs = 0;
    try {
      await withDeadline(client.connect(), NON_TURN_TIMEOUT_MS, "connect");
      if (!client.isHonk) {
        log("rejected", {
          commandId: msg.commandId,
          sessionId: session.sessionId,
          backendSessionId,
          reason: "not_honk",
          pick: pickStr,
          full,
          ...(tag ? { tag } : {}),
          notesChars,
          notesLines,
          elapsedMs: Math.max(0, nowFn() - startedAt),
        });
        await sendReply(
          withPreservedNotes("this session is on bare goose, not honkd; /quote needs honkd", notes),
          msg,
          deps,
        );
        return;
      }

      const rpcStartedAt = nowFn();
      result = await client.quote(
        {
          sessionId: backendSessionId,
          pick,
          full,
          ...(notes ? { notes } : {}),
          ...(tag ? { tag } : {}),
          quoteId: msg.commandId,
        },
        { timeoutMs: 600_000 },
      );
      rpcMs = Math.max(0, nowFn() - rpcStartedAt);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log("failed", {
        commandId: msg.commandId,
        sessionId: session.sessionId,
        backendSessionId,
        pick: pickStr,
        full,
        ...(tag ? { tag } : {}),
        notesChars,
        notesLines,
        elapsedMs: Math.max(0, nowFn() - startedAt),
        unsupported: err instanceof QuoteUnsupportedError,
        error: errMsg,
      });
      if (err instanceof QuoteUnsupportedError) {
        await sendReply(
          withPreservedNotes(
            `honkd on ${deps.machineId} does not support /quote yet (needs honk-9qf.31.7).`,
            notes,
          ),
          msg,
          deps,
        );
      } else if (isUnsupportedAfterError(pick, err)) {
        await sendReply(
          withPreservedNotes(
            `honkd on ${deps.machineId} does not support /quote more yet (needs honk-9qf.31.11).`,
            notes,
          ),
          msg,
          deps,
        );
      } else if (isUnsupportedTimeError(pick, err)) {
        await sendReply(
          withPreservedNotes(
            `honkd on ${deps.machineId} does not support /quote since <time> yet (needs honk-9qf.68).`,
            notes,
          ),
          msg,
          deps,
        );
      } else if (pick.kind === "time" && err instanceof GooseProtocolError && err.code === -32602) {
        await sendReply(withPreservedNotes(errMsg, notes), msg, deps);
      } else {
        await sendReply(withPreservedNotes(`/quote failed: ${errMsg}`, notes), msg, deps);
      }
      return;
    } finally {
      try {
        client.close();
      } catch {
        // closing client is safe to ignore
      }
    }

    const pLabel = pickLabel(pick, full);

    // Deploy-skew guard: honkd with honk-9qf.31.8 guarantees that whenever non-empty notes are
    // sent, either at least one passage has a non-empty prefill or unmatchedNotes is non-empty.
    // If neither came back, an older honkd ignored `notes`; preserve them so nothing is lost.
    const hasAnyPrefill = result.replies.some(
      (r) =>
        Array.isArray(r.prefills) &&
        r.prefills.some((p) => typeof p === "string" && p.trim() !== ""),
    );
    const rawUnmatched = (result.unmatchedNotes ?? []).filter((n) => n.trim() !== "");
    let effectiveResult = result;
    let effectiveUnmatched = rawUnmatched;
    const deploySkewFallback = Boolean(notes) && !hasAnyPrefill && rawUnmatched.length === 0;
    if (deploySkewFallback) {
      effectiveResult = {
        ...result,
        warnings: [
          ...result.warnings,
          `honkd on ${deps.machineId} did not match your notes (may need update); carried them into the Answer form.`,
        ],
        unmatchedNotes: [notes!],
      };
      effectiveUnmatched = [notes!];
    }

    const skippedCount = result.skippedSinceLastPrompt;
    const trimmed = result.summary !== null || result.empty === "nothing_kept";
    const skippedRangeHint =
      pick.kind !== "time" &&
      Boolean(notes) &&
      !deploySkewFallback &&
      trimmed &&
      rawUnmatched.length > 0 &&
      typeof skippedCount === "number" &&
      skippedCount > 0;

    // Fallback when skippedSinceLastPrompt is absent (older honkd, or current honkd when 0
    // replies since the last prompt were skipped / user never prompted): keep #268's hint
    // only when zero notes matched in /quote N.
    const zeroNotesMatchedInLastN =
      !skippedRangeHint &&
      skippedCount === undefined &&
      Boolean(notes) &&
      !deploySkewFallback &&
      !full &&
      pick.kind === "last" &&
      result.model !== null &&
      (result.empty === null || result.empty === "nothing_kept") &&
      result.warnings.length === 0 &&
      !hasAnyPrefill &&
      rawUnmatched.length > 0;

    if (skippedRangeHint && typeof skippedCount === "number") {
      const noun = skippedCount === 1 ? "earlier reply" : "earlier replies";
      const verb = skippedCount === 1 ? "was" : "were";
      const hint = `${skippedCount} ${noun} since your last message ${verb} not searched; try /quote`;
      effectiveResult = {
        ...effectiveResult,
        notices: [...effectiveResult.notices, hint],
      };
    } else if (zeroNotesMatchedInLastN && pick.kind === "last") {
      const rangeHint = `None of your notes matched inside the last ${pick.n} ${pick.n === 1 ? "reply" : "replies"} — if they refer to earlier replies, try /quote (since your last message) or a larger number.`;
      effectiveResult = {
        ...effectiveResult,
        notices: [...effectiveResult.notices, rangeHint],
      };
    }

    const lastReplyId =
      effectiveResult.lastReplyId ?? (pick.kind === "after" ? pick.id : undefined);
    const lastReplyInProgress =
      effectiveResult.replies.length > 0
        ? effectiveResult.replies[effectiveResult.replies.length - 1]!.inProgress
        : pick.kind === "after"
          ? Boolean(pick.inclusive)
          : false;

    const flattened = flattenPassages(effectiveResult);
    const nowTime = nowFn();
    const elapsedMs = Math.max(0, nowTime - startedAt);
    const baseCompletedLog = {
      commandId: msg.commandId,
      sessionId: session.sessionId,
      backendSessionId,
      pick: pickStr,
      full,
      ...(tag ? { tag } : {}),
      ...(parentQuoteId ? { parentQuoteId } : {}),
      hasLastReplyId: Boolean(lastReplyId),
      elapsedMs,
      rpcMs,
      model: effectiveResult.model,
      empty: effectiveResult.empty,
      replies: effectiveResult.replies.length,
      passages: flattened.length,
      notesChars,
      notesLines,
      deploySkewFallback,
      skippedSinceLastPrompt: effectiveResult.skippedSinceLastPrompt ?? null,
      skippedRangeHint,
      zeroNotesMatchedInLastN,
      warningsCount: effectiveResult.warnings.length,
      noticesCount: effectiveResult.notices.length,
    };

    if (effectiveResult.empty || flattened.length === 0) {
      if (effectiveUnmatched.length === 0) {
        await sendReply(emptyText(effectiveResult, pLabel, pick), msg, deps);
        log("completed", {
          ...baseCompletedLog,
          outcome: "empty_reply",
          cappedPassages: 0,
          prefilled: 0,
          unmatched: 0,
          droppedPrefills: 0,
          rich: false,
        });
        return;
      }

      const emptyBodyText = `${emptyText(effectiveResult, pLabel, pick)}\n\n${formatUnmatchedNotesPlain(effectiveUnmatched)}`;
      const emptyChunks = splitChatMessage(
        { text: "", entities: [] },
        { text: emptyBodyText, entities: [] },
        { text: "", entities: [] },
      );
      const bodyNotificationId = `qt:${session.sessionId}:${msg.commandId}`;
      deps.upsertOutbox(
        {
          notificationId: bodyNotificationId,
          sessionId: session.sessionId,
          requestId: `quote-body-${session.sessionId}-${msg.commandId}`,
          kind: "quote",
          payload: JSON.stringify({
            messages: emptyChunks.map((c) => ({ text: c.text, entities: c.entities })),
            title: session.title ?? undefined,
            dir: session.cwd ?? undefined,
            threaded: true,
          }),
          token: "",
          excerpt: excerptOf(emptyBodyText),
        },
        nowTime,
      );

      const storedQuote: StoredQuote = {
        v: 1,
        sessionId: session.sessionId,
        passages: [],
        total: 0,
        unmatchedNotes: effectiveUnmatched,
        ...(notes ? { notesRaw: notes } : {}),
        ...(lastReplyId ? { lastReplyId } : {}),
        ...(lastReplyInProgress ? { lastReplyInProgress: true } : {}),
        ...(parentQuoteId ? { parentQuoteId } : {}),
      };
      const answerText = parentQuoteId
        ? `✍️ Answer with ${effectiveUnmatched.length} unmatched note(s) from this /quote more (+ earlier in modal)`
        : `✍️ Send ${effectiveUnmatched.length} unmatched note(s) from this /quote`;
      const answerNotificationId = `qa:${session.sessionId}:${msg.commandId}`;
      deps.upsertOutbox(
        {
          notificationId: answerNotificationId,
          sessionId: session.sessionId,
          requestId: `quote-answer-${session.sessionId}-${msg.commandId}`,
          kind: "quote",
          payload: JSON.stringify({
            messages: [{ text: answerText }],
            title: session.title ?? undefined,
            dir: session.cwd ?? undefined,
            threaded: true,
            replyMarkup: {
              inline_keyboard: [[{ text: "Answer", callback_data: `quote:${msg.commandId}` }]],
            },
            quote: storedQuote,
          }),
          token: "",
          afterNotificationId: bodyNotificationId,
          excerpt: excerptOf(answerText),
        },
        nowTime,
      );
      log("completed", {
        ...baseCompletedLog,
        outcome: "empty_with_unmatched",
        cappedPassages: 0,
        prefilled: 0,
        unmatched: effectiveUnmatched.length,
        droppedPrefills: 0,
        rich: false,
        bodyNotificationId,
        answerNotificationId,
      });
      return;
    }

    const label = displayName({
      title: session.title,
      label: session.label,
      boundTopicKey: session.boundTopicKey,
      sessionId: session.sessionId,
    });

    const bodyText = quoteBodyText(effectiveResult, pLabel, label);
    const chunks = splitChatMessage(
      { text: "", entities: [] },
      { text: bodyText, entities: [] },
      { text: "", entities: [] },
    );
    const richMarkdown = quoteBodyMarkdown(effectiveResult, pLabel, label);

    const bodyNotificationId = `qt:${session.sessionId}:${msg.commandId}`;
    const bodyPayload = {
      messages: chunks.map((c) => ({ text: c.text, entities: c.entities })),
      title: session.title ?? undefined,
      dir: session.cwd ?? undefined,
      threaded: true,
      ...(richMarkdown !== null
        ? { rich: { markdown: richMarkdown, dialect: "slack" as const } }
        : {}),
    };

    deps.upsertOutbox(
      {
        notificationId: bodyNotificationId,
        sessionId: session.sessionId,
        requestId: `quote-body-${session.sessionId}-${msg.commandId}`,
        kind: "quote",
        payload: JSON.stringify(bodyPayload),
        token: "",
        excerpt: excerptOf(bodyText),
      },
      nowTime,
    );

    const { passages: cappedPassages, total, droppedPrefills } = capPassages(flattened);
    const allUnmatched = [...effectiveUnmatched, ...droppedPrefills];
    const storedQuote: StoredQuote = {
      v: 1,
      sessionId: session.sessionId,
      passages: cappedPassages,
      total,
      ...(allUnmatched.length > 0 ? { unmatchedNotes: allUnmatched } : {}),
      ...(notes ? { notesRaw: notes } : {}),
      ...(lastReplyId ? { lastReplyId } : {}),
      ...(lastReplyInProgress ? { lastReplyInProgress: true } : {}),
      ...(parentQuoteId ? { parentQuoteId } : {}),
    };

    const k = cappedPassages.length;
    const prefilledCount = cappedPassages.filter(
      (p) => typeof p.prefill === "string" && p.prefill.trim() !== "",
    ).length;
    let answerText = parentQuoteId
      ? `✍️ Answer ${k} new passage(s) from this /quote more (+ earlier in modal)`
      : `✍️ Answer ${k} passage(s) from this /quote`;
    if (total > cappedPassages.length) {
      answerText += ` — the first ${cappedPassages.length} of ${total}`;
    }
    const detailParts: string[] = [];
    if (prefilledCount > 0) detailParts.push(`${prefilledCount} prefilled`);
    if (allUnmatched.length > 0) {
      detailParts.push(
        `${allUnmatched.length} unmatched note${allUnmatched.length === 1 ? "" : "s"}`,
      );
    }
    if (detailParts.length > 0) {
      answerText += ` (${detailParts.join(", ")})`;
    }

    const answerNotificationId = `qa:${session.sessionId}:${msg.commandId}`;
    const answerPayload = {
      messages: [{ text: answerText }],
      title: session.title ?? undefined,
      dir: session.cwd ?? undefined,
      threaded: true,
      replyMarkup: {
        inline_keyboard: [
          [{ text: "Answer", callback_data: `quote:${msg.commandId}` }],
        ],
      },
      quote: storedQuote,
    };

    deps.upsertOutbox(
      {
        notificationId: answerNotificationId,
        sessionId: session.sessionId,
        requestId: `quote-answer-${session.sessionId}-${msg.commandId}`,
        kind: "quote",
        payload: JSON.stringify(answerPayload),
        token: "",
        afterNotificationId: bodyNotificationId,
        excerpt: excerptOf(answerText),
      },
      nowTime,
    );

    log("completed", {
      ...baseCompletedLog,
      outcome: "enqueued",
      cappedPassages: cappedPassages.length,
      prefilled: prefilledCount,
      unmatched: allUnmatched.length,
      droppedPrefills: droppedPrefills.length,
      rich: richMarkdown !== null,
      bodyNotificationId,
      answerNotificationId,
    });
  }

  return async (msg: QuoteMessage): Promise<void> => {
    const now = nowFn();
    for (const [id, ts] of seenCommandIds.entries()) {
      if (now - ts > COMMAND_DEDUPE_TTL_MS) {
        seenCommandIds.delete(id);
      }
    }

    if (seenCommandIds.has(msg.commandId)) {
      log(`ignoring duplicate quote command ${msg.commandId}`);
      return;
    }
    seenCommandIds.set(msg.commandId, now);

    if (!isValidQuoteMetadata(msg.metadata)) {
      log("rejected", {
        commandId: msg.commandId,
        sessionId: msg.sessionId,
        reason: "malformed_metadata",
      });
      try {
        await sendReply("Malformed /quote", msg, deps);
      } catch (err) {
        log(
          `failed to reply for malformed quote: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    void run(msg).catch((err) => {
      log("failed", {
        commandId: msg.commandId,
        sessionId: msg.sessionId,
        unhandled: true,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };
}
