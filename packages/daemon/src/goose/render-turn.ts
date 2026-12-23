/**
 * Shared receipt and turn rendering for goose turns.
 *
 * Used by:
 * - GooseSessionRunner (receipt rendering when turns finish)
 * - POST /goose/turn-event (rendering honkd turn.ended hook events)
 */

import {
  formatGooseUsageFooter,
  parseGooseUsage,
  type FormatGooseUsageFooterOptions,
} from "./usage-footer.js";

export const DEFAULT_MAX_TRANSCRIPT_BYTES = 64 * 1024;
export const TRUNCATION_NOTICE = "\n\n[... truncated: the turn produced more output than pigeon buffers]";

/**
 * Cap text at `cap` characters without splitting a UTF-16 surrogate pair.
 */
export function capText(text: string, cap: number): { text: string; truncated: boolean } {
  if (text.length <= cap) {
    return { text, truncated: false };
  }
  let sliceEnd = cap;
  const c = text.charCodeAt(sliceEnd - 1);
  if (c >= 0xd800 && c <= 0xdbff) {
    sliceEnd = cap - 1;
  }
  return {
    text: text.slice(0, sliceEnd),
    truncated: true,
  };
}

/**
 * Explanatory detail sentence for honkd cancellation reasons.
 */
export function honkReasonDetail(
  stopReason?: string | null,
  honkReason?: string | null,
): string | undefined {
  if (stopReason !== undefined && stopReason !== null && stopReason !== "cancelled") {
    return undefined;
  }
  if (honkReason === "not_delivered") {
    return "The message was not delivered; please send it again.";
  }
  if (honkReason === "upstream_restart") {
    return "goose restarted and the turn was cancelled.";
  }
  if (honkReason === "delivery_unknown") {
    return "honkd could not confirm goose received this message; check the session before resending.";
  }
  return undefined;
}

/**
 * Standard wording when goose finishes a turn with no reply text.
 */
export function emptyReplyText(stopReason?: string | null): string {
  return stopReason && stopReason !== "end_turn"
    ? `goose ended the turn without a reply (stopReason: ${stopReason}).`
    : "goose ended the turn without a reply.";
}

const DEFAULT_UNAVAILABLE_REASON = "honkd omitted final_text, e.g. export timed out";

function formatUnavailableReason(reason?: string | null): string {
  return typeof reason === "string" && reason.trim() !== ""
    ? reason.trim()
    : DEFAULT_UNAVAILABLE_REASON;
}

/**
 * Standard wording when honkd omits final_text (e.g., side-connection export
 * timed out or failed) so pigeon cannot read the reply back from honkd.
 */
export function unavailableReplyText(
  stopReason?: string | null,
  reason?: string | null,
): string {
  const why = formatUnavailableReason(reason);
  return stopReason && stopReason !== "end_turn"
    ? `Could not read goose's reply back from honkd (${why}; stopReason: ${stopReason}).`
    : `Could not read goose's reply back from honkd (${why}).`;
}

/**
 * Visible warning prefix when pigeon recovered a missing honkd reply from
 * goose's local sessions.db so the underlying honkd failure is never hidden.
 */
export function recoveredFromDbWarning(reason?: string | null): string {
  return `⚠️ Could not read reply back from honkd (${formatUnavailableReason(reason)}); recovered from goose's local sessions.db:`;
}

export interface HookTurnEndedEvent {
  v?: number;
  type?: string;
  event_id?: string;
  session_id?: string;
  upstream_id?: string;
  run_id?: string | null;
  client_req_ids?: string[];
  prompt_text?: string | null;
  at_ms?: number;
  stop_reason?: string | null;
  honk_reason?: string | null;
  cancel_reason?: string | null;
  final_text?: string | null;
  final_text_truncated?: boolean | null;
  final_text_error?: string | null;
  error?: string | null;
  usage?: unknown;
  model?: string | null;
  [key: string]: unknown;
}

export interface RenderedHookTurn {
  message: string;
  event: "Stop" | "Error";
  errorKind?: string;
}

function formatCappedBody(text: string, truncated?: boolean | null): string {
  const capped = capText(text, DEFAULT_MAX_TRANSCRIPT_BYTES);
  return capped.truncated || Boolean(truncated)
    ? capped.text + TRUNCATION_NOTICE
    : capped.text;
}

export interface RenderHookTurnOptions extends FormatGooseUsageFooterOptions {
  /**
   * True when honkd omitted `final_text` and pigeon recovered the turn's text
   * (or confirmed empty) from goose's local `sessions.db`. Prepends a visible
   * warning so the honkd failure is never hidden.
   */
  recoveredFromDb?: boolean;
}

/**
 * Renders a honkd turn.ended event into a notification payload for pigeon's stop route.
 */
export function renderHookTurn(
  ev: HookTurnEndedEvent,
  options: RenderHookTurnOptions = {},
): RenderedHookTurn {
  const isCancelled =
    ev.honk_reason === "cancelled" || (ev.stop_reason === "cancelled" && !ev.honk_reason);

  const hasText = typeof ev.final_text === "string" && ev.final_text !== "";
  const body = hasText ? formatCappedBody(ev.final_text!, ev.final_text_truncated) : undefined;
  const detail = honkReasonDetail(ev.stop_reason, ev.honk_reason);
  const errText = typeof ev.error === "string" && ev.error !== "" ? ev.error : undefined;
  const cancelReason =
    typeof ev.cancel_reason === "string" && ev.cancel_reason.trim() !== ""
      ? ev.cancel_reason.trim()
      : undefined;
  const missingReplyFromHonk =
    !isCancelled && body === undefined && !detail && !errText && ev.final_text !== "";

  let message: string;
  if (isCancelled) {
    if (body !== undefined) {
      message = cancelReason
        ? `${body}\n\n(cancelled: ${cancelReason})`
        : `${body}\n\n(cancelled)`;
    } else {
      message = cancelReason ? `Turn cancelled (${cancelReason}).` : "Turn cancelled.";
    }
  } else if (body === undefined) {
    if (detail) {
      message = errText ? `${detail}\n\n${errText}` : detail;
    } else if (errText) {
      message = errText;
    } else if (ev.final_text === "") {
      message = emptyReplyText(ev.stop_reason);
    } else {
      message = unavailableReplyText(ev.stop_reason, ev.final_text_error);
    }
  } else {
    message = body;
    if (detail) {
      message += `\n\n${detail}`;
    }
    if (errText) {
      message += `\n\n${errText}`;
    }
  }

  if (options.recoveredFromDb && !isCancelled && !detail && !errText) {
    message = `${recoveredFromDbWarning(ev.final_text_error)}\n\n${message}`;
  }

  const parsedUsage = ev.usage !== undefined ? parseGooseUsage(ev.usage) : undefined;
  const evModel =
    typeof ev.model === "string" && ev.model.trim() !== "" ? ev.model.trim() : undefined;
  const footer = formatGooseUsageFooter(parsedUsage, {
    includeCost: options.includeCost,
    model: evModel ?? options.model,
  });
  if (footer) {
    message += `\n\n${footer}`;
  }

  if (isCancelled) {
    return {
      message,
      event: "Stop",
      errorKind: undefined,
    };
  }

  if (errText) {
    return {
      message,
      event: "Error",
      errorKind: "goose-turn-failed",
    };
  }

  if (ev.honk_reason === "upstream_restart" || ev.honk_reason === "delivery_unknown") {
    return {
      message,
      event: "Error",
      errorKind: `honk-${ev.honk_reason}`,
    };
  }

  if (ev.honk_reason === "synthesized") {
    if (missingReplyFromHonk) {
      return {
        message,
        event: "Error",
        errorKind: "honk-reply-unavailable",
      };
    }
    return {
      message,
      event: "Stop",
      errorKind: undefined,
    };
  }

  if (ev.stop_reason && ev.stop_reason !== "end_turn" && ev.stop_reason !== "cancelled") {
    return {
      message,
      event: "Error",
      errorKind: `goose-stop-${ev.stop_reason}`,
    };
  }

  if (missingReplyFromHonk) {
    return {
      message,
      event: "Error",
      errorKind: "honk-reply-unavailable",
    };
  }

  return {
    message,
    event: "Stop",
    errorKind: undefined,
  };
}
