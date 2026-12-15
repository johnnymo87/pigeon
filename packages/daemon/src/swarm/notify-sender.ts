import type { StorageDb } from "../storage/database";
import type { SwarmMessageRecord } from "../storage/swarm-repo";
import { makeMsgId } from "../ids";
import { bankOrInsertSwarmMessage } from "./bank-or-insert";

/** Kind used for system notifications sent back to a sender whose message
 *  could not be delivered. Also used as the loop guard: a delivery.failed
 *  message that itself fails must NOT spawn another notification. */
export const DELIVERY_FAILED_KIND = "delivery.failed";

/** Kind used for non-terminal notices sent back to a sender when swarm mail
 *  has waited past the threshold behind a turn pigeon cannot steer into. */
export const DELIVERY_DELAYED_KIND = "delivery.delayed";

/**
 * What we actually OBSERVED about the payload in the target's transcript at
 * the moment we gave up. This is the discriminator for the sender-facing
 * notice, and it must be an observation rather than an inference.
 *
 *   "absent"      we read the transcript and our envelope is NOT in it
 *   "present"     we read the transcript and our envelope IS in it
 *   "unobserved"  we never got a usable look (delivery failed before handoff,
 *                 or the transcript was unreadable)
 */
export type DeliveryEvidence = "absent" | "present" | "unobserved";

/**
 * The sender-facing failure taxonomy. It is cut along what is actually
 * OBSERVABLE, because the sender acts on this text and the wrong verb makes
 * them do the wrong thing -- in either direction:
 *
 *   NOT RECEIVED       tells them to resend. Wrong when the payload is
 *                      sitting in the target's transcript: they duplicate it.
 *                      This was the pigeon-3m5 complaint.
 *   DO NOT RESEND      tells them to stop. Wrong when the payload never
 *                      landed: the message is stranded forever and the sender
 *                      has been talked out of the one action that would fix
 *                      it. This is the strictly WORSE error of the two.
 *
 * So the cut is on observed `evidence`, NOT on `handedOffAt`. handedOffAt only
 * records that `prompt_async` returned 2xx, and we know exactly what that is
 * worth: "a fiber was forked", nothing more (pigeon-usbg). The watchdog has a
 * whole branch for handed-off rows whose payload is provably NOT in the
 * transcript -- its own comment there reads "the 2xx lied". Keying the notice
 * on handedOffAt would make that branch tell the sender the opposite of what
 * the watchdog just observed four times over.
 *
 * `unobserved` falls back to handedOffAt, which is the best available signal
 * when nobody ever managed to read the transcript.
 *
 * Note what is deliberately ABSENT: a "dropped because the target was busy"
 * category. That is an inference, not an observation -- the transcript cannot
 * separate "dropped" from "started and has produced nothing yet" (the same
 * ambiguity documented on findSilentInFlight). It stays an internal recovery
 * trigger and is never asserted to a sender.
 */
/** Did the payload reach the target? The rule {@link formatFailureNotice} words its notice by. */
export function payloadLanded(evidence: DeliveryEvidence, handedOffAt: number | null): boolean {
  return evidence === "present" ? true : evidence === "absent" ? false : handedOffAt !== null;
}

export function formatFailureNotice(
  failed: Pick<SwarmMessageRecord, "msgId" | "handedOffAt">,
  target: string,
  reason: string,
  evidence: DeliveryEvidence = "unobserved",
): string {
  const landed = payloadLanded(evidence, failed.handedOffAt);
  if (!landed) {
    return (
      `DELIVERY FAILED: your swarm message ${failed.msgId} to ${target} ` +
      `was never delivered and was NOT received. Reason: ${reason}. ` +
      `Nothing was written to the target, so it is safe to resend.`
    );
  }
  return (
    `DELIVERY UNCONFIRMED: your swarm message ${failed.msgId} to ${target} ` +
    `was handed to the target session, but we could not confirm it was read. ` +
    `Reason: ${reason}. The payload IS present in the target's transcript and ` +
    `will be in the context of its next turn, so it may still be acted on. ` +
    `Do NOT resend it -- that would deliver a second copy. If it is urgent, ` +
    `reach the target another way.`
  );
}

/**
 * Failure notice formatter for banked pull messages that expired unread.
 *
 * For pull sessions, pigeon has no transcript observation, only whether
 * the message was collected by /pull/drain and whether it was acknowledged.
 */
export function formatPullFailureNotice(
  msgId: string,
  target: string,
  reason: string,
  claimCount: number,
): string {
  if (claimCount === 0) {
    return (
      `DELIVERY FAILED: your swarm message ${msgId} to ${target} ` +
      `was never collected and was NOT received. Reason: ${reason}. ` +
      `Nothing reached the target, so it is safe to resend.`
    );
  }
  return (
    `DELIVERY UNCONFIRMED: your swarm message ${msgId} to ${target} ` +
    `was handed to the target ${claimCount} time(s) but it never confirmed receiving it, and it has now expired. ` +
    `Reason: ${reason}. It may or may not have been acted on. ` +
    `Resend only if a duplicate would be harmless; otherwise reach the target another way.`
  );
}

export interface FailedNoticeTarget {
  msgId: string;
  fromSession: string;
  toSession?: string | null;
  channel?: string | null;
  kind?: string;
  handedOffAt?: number | null;
}

/**
 * Enqueue a system notification back to the original sender when their
 * message could not be delivered (terminal failure). The sender's only
 * prior signal was the optimistic ack at send time, so without this a
 * terminal failure is invisible to them.
 *
 * Shared by {@link SwarmArbiter} (delivery-time failures) and the delivery
 * watchdog (post-handoff verification failures).
 */
export function notifySenderOfFailure(
  storage: StorageDb,
  failed: FailedNoticeTarget,
  reason: string,
  now: number,
  evidence: DeliveryEvidence = "unobserved",
  customPayload?: string,
  /**
   * The reason code reported to the worker when `failed` arrived by relay. Omitted, it is
   * derived from whether the payload landed. Pass it where that derivation would be wrong: a
   * target that is not on this machine at all (`not_on_receiver`), or a pull row collected but
   * never confirmed (`unconfirmed_on_receiver`).
   */
  relayReason?: string,
): void {
  // RELAYED IN (pigeon-k0qn.6), and FIRST, before both guards below: the sender is on another
  // machine, so a local `from='pigeon'` row addressed to it could only be relayed, which the
  // relay route refuses. The worker mints the sender's failure item instead. This must precede
  // the delivery.failed loop guard because that guard is about notices WE minted; a relayed
  // message may carry any kind, and the worker never answers its own failure items.
  // Matched on from and to as well as msg_id: pull_inbox and swarm_messages are separate
  // tables, so a local row could reuse a relayed row's id.
  const inbound = storage.relayInbound.get(failed.msgId);
  if (inbound && inbound.fromSession === failed.fromSession && inbound.toSession === (failed.toSession ?? null)) {
    const code =
      relayReason ??
      (payloadLanded(evidence, failed.handedOffAt ?? null) ? "unconfirmed_on_receiver" : "not_delivered_on_receiver");
    if (storage.relayInbound.queueFailure(failed.msgId, code, now)) {
      console.warn(
        `[notify-sender] relayed message ${failed.msgId} from ${inbound.fromMachine} failed here (${code}); reporting to the worker`,
      );
    }
    return;
  }

  // Loop guard: a failed delivery.failed notification must not spawn another.
  if (failed.kind === DELIVERY_FAILED_KIND) return;
  // Only route notifications to a real session sender. `from` is not
  // guaranteed to be a session id (channels, coordinators), and a
  // non-ses_ / non-gse_ target is unroutable anyway.
  if (!/^(ses|gse)_[A-Za-z0-9_-]+$/.test(failed.fromSession)) return;

  const target = failed.toSession ?? failed.channel ?? "(unknown target)";
  const payload =
    customPayload ??
    formatFailureNotice(
      { msgId: failed.msgId, handedOffAt: failed.handedOffAt ?? null },
      target,
      reason,
      evidence,
    );
  const msgId = makeMsgId();
  const result = bankOrInsertSwarmMessage(
    storage,
    {
      msgId,
      fromSession: "pigeon",
      toSession: failed.fromSession,
      channel: null,
      kind: DELIVERY_FAILED_KIND,
      priority: "normal",
      replyTo: failed.msgId,
      payload,
    },
    now,
  );
  if (result.status === "refused") {
    console.warn(
      `[notify-sender] delivery.failed refused for ${failed.fromSession}: ${result.error}`,
    );
  }
}

export function formatDelayedNotice(opts: {
  msgIds: readonly string[];
  toSession: string;
  backendSessionId: string;
  waitDuration: string;
}): string {
  const { msgIds, toSession, backendSessionId, waitDuration } = opts;
  const targetDesc =
    backendSessionId && backendSessionId !== toSession
      ? `${toSession} (goose ${backendSessionId})`
      : toSession;
  const steerTarget = backendSessionId || toSession;
  const ackFlags = msgIds.map((id) => `--swarm-msg ${id}`).join(" ");
  const steerCmd = `honk steer ${steerTarget} "<text>" ${ackFlags}`;
  if (msgIds.length === 1) {
    return (
      `DELIVERY DELAYED: your swarm message ${msgIds[0]} to ${targetDesc} ` +
      `has been queued for ${waitDuration} behind a turn pigeon cannot steer into. ` +
      `It will deliver when that turn ends. ` +
      `To slip a message into the running turn by hand without duplicating it at turn end: ${steerCmd}`
    );
  }
  return (
    `DELIVERY DELAYED: ${msgIds.length} swarm messages (${msgIds.join(", ")}) to ${targetDesc} ` +
    `have been queued (oldest ${waitDuration}) behind a turn pigeon cannot steer into. ` +
    `They will deliver when that turn ends. ` +
    `To slip a message into the running turn by hand without duplicating them at turn end: ${steerCmd}`
  );
}
