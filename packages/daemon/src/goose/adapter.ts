/**
 * `CommandDeliveryAdapter` for goose sessions.
 *
 * This is a thin policy layer. The turn lifecycle lives in `GooseSessionRunner`,
 * because an adapter is constructed fresh for every command and cannot hold state
 * that outlives one delivery; what lives HERE is the decision the delivery
 * contract asks for, which is how a failure should be classified.
 *
 * The contract is set out in full in `../adapters/types.ts`. Its two load-bearing
 * rules and how this adapter satisfies them:
 *
 *   `failurePolicy: "surface"` -- opts out of the string-classifying failure
 *   machinery. That machinery reads "fetch failed"/"econnrefused" as proof the
 *   opencode plugin has died and DELETES the session row, its routing assignment
 *   and its channel. Those strings mean nothing of the kind coming from a
 *   goose socket, and a blip must not cost the human their session mapping. The
 *   test suite pins this field, because forgetting it fails silently and
 *   destructively.
 *
 *   Throw ONLY before the send. Redelivery re-runs `deliverCommand` from the top,
 *   so a throw after the prompt has gone would issue a second prompt into a live
 *   turn. Concretely: an unreachable endpoint throws (nothing was sent, and the
 *   60s lease lapse is the retry); a bad token or a wrong port returns ok:false
 *   (permanent -- retrying a 401 every 60s until the command expires a day later
 *   helps nobody); anything at or after the prompt returns ok:false.
 *
 * The preflight is what makes that distinction decidable at all: node's WebSocket
 * collapses a 401 and a refused connection into the same error event, so without
 * an HTTP probe first this adapter could not tell a wrong password from a dead
 * server -- which is exactly the discrimination the contract demands.
 */
import type {
  CommandDeliveryAdapter,
  CommandDeliveryContext,
  CommandDeliveryResult,
} from "../adapters/types.js";
import type { SessionRecord } from "../storage/types.js";
import { IN_REPLY_TO_MAX_CHARS } from "../adapters/goose-pull.js";
import { gooseCommandIn, pinnedCommandRefusal } from "./builtin-commands.js";
import type { GooseImageContent } from "./acp-client.js";
import { classifyReachability, type Reachability } from "./preflight.js";
import type { GooseSessionRunner } from "./session-runner.js";

/**
 * Per-image base64 size limit for goose ACP prompts: 5 MiB base64 (~3.75 MiB
 * decoded). Matches Anthropic's 5 MB base64 image limit (and Bedrock's 3.75 MB
 * decoded limit) so goose never persists an oversized image that the provider
 * rejects on every subsequent turn. Large Slack photos (>1568px) are already
 * thumbnailed by the worker's `pickSlackFile` before reaching the daemon.
 */
export const MAX_GOOSE_IMAGE_BASE64_BYTES = 5 * 1024 * 1024;

export const SUPPORTED_GOOSE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const BASE64_DATA_URL = /^data:[^;,]+(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/;

/**
 * Sniffs the actual image format from the leading magic bytes of a base64
 * payload. Anthropic rejects images whose declared media type disagrees with
 * the bytes (e.g. a Slack WebP thumbnail labelled JPEG, or an HTML error page
 * saved under an image extension).
 */
function sniffImageMime(base64: string): string | null {
  // 16 base64 chars decode to 12 bytes, enough for PNG (8), JPEG (3), GIF (6), WebP (12).
  const head = Buffer.from(base64.slice(0, 16), "base64");
  if (
    head.length >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  ) {
    return "image/png";
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    head.length >= 6 &&
    head[0] === 0x47 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x38 &&
    (head[4] === 0x37 || head[4] === 0x39) &&
    head[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    head.length >= 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function parseGooseImageMedia(
  media: NonNullable<CommandDeliveryContext["media"]>,
): { ok: true; image: GooseImageContent } | { ok: false; error: string } {
  const rawMime = media.mime.split(";")[0]?.trim().toLowerCase() ?? "";
  const declaredMime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  if (!SUPPORTED_GOOSE_IMAGE_MIMES.has(declaredMime)) {
    return {
      ok: false,
      error: `unsupported file type for goose sessions (${media.mime}): only PNG, JPEG, GIF, and WebP images are supported`,
    };
  }
  const match = BASE64_DATA_URL.exec(media.url);
  if (!match) {
    return {
      ok: false,
      error: "could not read image attachment (invalid data URL)",
    };
  }
  const base64 = match[1]!.replace(/\s+/g, "");
  if (base64.length === 0) {
    return {
      ok: false,
      error: "image attachment is empty",
    };
  }
  const decodedBytes = Buffer.byteLength(base64, "base64");
  if (decodedBytes === 0) {
    return {
      ok: false,
      error: "image attachment is empty",
    };
  }
  if (base64.length > MAX_GOOSE_IMAGE_BASE64_BYTES) {
    const mb = (decodedBytes / (1024 * 1024)).toFixed(2);
    return {
      ok: false,
      error: `image is too large for goose sessions (${mb} MB, max 3.75 MB / 5 MB base64)`,
    };
  }
  const sniffedMime = sniffImageMime(base64);
  if (!sniffedMime) {
    return {
      ok: false,
      error: "image attachment is not a valid PNG, JPEG, GIF, or WebP image",
    };
  }
  return {
    ok: true,
    image: { type: "image", data: base64, mimeType: sniffedMime },
  };
}

export interface GooseAcpAdapterOptions {
  /** Resolves (creating if needed) the long-lived runner for this session. */
  runnerFor: (session: SessionRecord) => GooseSessionRunner;
  /**
   * Chat user id allowed to prompt a goose session: the owner's
   * (`PIGEON_PULL_ALLOWED_USER_IDS`, the same set goose-pull uses). When it is
   * non-empty, only those senders get through. When it is empty, a session
   * bound to a topic refuses everyone (that is the case the list exists for),
   * and an unbound one accepts any sender the worker admitted, as before: the
   * list is not configured on devbox or macOS, which run goose sessions.
   */
  allowedSenderIds: ReadonlySet<string>;
  /** Injected for tests; defaults to the real HTTP probe. */
  reachability?: (url: string, token: string) => Promise<Reachability>;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

export class GooseAcpAdapter implements CommandDeliveryAdapter {
  readonly name = "goose-acp";

  /**
   * See the class comment. This is not decoration: without it a goose session
   * inherits the opencode delete-on-connection-error path.
   */
  readonly failurePolicy = "surface" as const;

  constructor(private readonly opts: GooseAcpAdapterOptions) {}

  async deliverCommand(
    session: SessionRecord,
    command: string,
    context: CommandDeliveryContext,
  ): Promise<CommandDeliveryResult> {
    // WHO, first (eng-agent-platform-555.19), and the same rule goose-pull
    // applies. A goose session has a shell and runs as the owner, while the
    // worker's chat allowlist admits every member of an allowed group chat. A
    // missing sender id fails closed: a button tap or an older worker produces
    // it, and neither is evidence of the owner.
    const allowed = this.opts.allowedSenderIds;
    if (allowed.size > 0) {
      const senderId = context.senderId;
      if (!senderId || !allowed.has(senderId)) {
        return {
          ok: false,
          error: "this session only accepts messages from its owner's chat account",
        };
      }
    } else if (session.boundTopicKey) {
      return {
        ok: false,
        error:
          "this session is bound to its topic and accepts only its owner's messages, but this machine "
          + "has no owner configured (PIGEON_PULL_ALLOWED_USER_IDS is empty), so it accepts none",
      };
    }
    // The allowlist proves who SENT a message, not who wrote it. Refused even
    // without a list: a forwarded prompt is someone else's words either way.
    if (context.forwarded) {
      return {
        ok: false,
        error: "forwarded messages are not accepted by this session; type the message yourself",
      };
    }

    // A session bound to its topic (a stall-watch coordinator) gets no goose
    // commands from the chat: one stray /clear would wipe its conversation
    // (555.22, see builtin-commands.ts). Unbound goose sessions are unchanged.
    if (session.boundTopicKey) {
      const gooseCommand = gooseCommandIn(command);
      if (gooseCommand) {
        return { ok: false, error: pinnedCommandRefusal(gooseCommand) };
      }
    }

    const endpoint = session.backendEndpoint;
    if (!endpoint) {
      return {
        ok: false,
        error: "this goose session has no endpoint recorded, so pigeon cannot reach it",
      };
    }

    let images: GooseImageContent[] | undefined;
    if (context.media) {
      const parsed = parseGooseImageMedia(context.media);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      images = [parsed.image];
    }

    const probe = this.opts.reachability ?? classifyReachability;
    // An absent token becomes an empty one deliberately, and both outcomes are
    // then correct: a serve running --dangerously-unauthenticated answers 406
    // (reachable), and an authenticated one answers 401 (auth-failed). Guessing
    // which we are talking to is exactly what the probe is for.
    const reach = await probe(endpoint, session.backendAuthToken ?? "");

    switch (reach.kind) {
      case "auth-failed":
        // Permanent by nature. Throwing would retry a rejected credential every
        // 60s until the command expired, and no amount of retrying fixes a token.
        return {
          ok: false,
          error: `goose rejected pigeon's token for ${endpoint}. Check the session's stored token against the serve's GOOSE_SERVER__SECRET_KEY.`,
          meta: { reach: reach.kind },
        };
      case "not-goose":
        return {
          ok: false,
          error: `${endpoint} answered like something other than a goose serve (HTTP ${reach.status}). Check the port.`,
          meta: { reach: reach.kind, status: reach.status },
        };
      case "unreachable":
        // Nothing was sent, so a throw is safe and is the retry: the poller skips
        // the ack, the 60s lease lapses, and the command comes back. That loop is
        // bounded upstream by MAX_REDELIVERIES in command-ingest, which gives up
        // and reports this error text to the human -- so write it for them.
        throw new Error(`goose serve unreachable at ${endpoint}: ${reach.cause}`);
      case "ok":
        break;
    }

    const runner = this.opts.runnerFor(session);
    const promptText = withReplyContext(command, context);
    return images
      ? runner.deliver(context.commandId, promptText, { images })
      : runner.deliver(context.commandId, promptText);
  }

  // deliverQuestionReply is deliberately NOT implemented. The question-reply path
  // still string-classifies failures and throws independently of failurePolicy,
  // so a "surface" adapter must not offer it until that path is gated too --
  // stated as a precondition in adapters/types.ts.
}

/**
 * The prompt text for a chat message, carrying what it replied to
 * (eng-agent-platform-555.21).
 *
 * A swipe-reply in the chat says "this, about THAT", and the THAT is otherwise
 * lost: goose sees only the human's words, so "yes, do it" answers whichever
 * question the model last asked rather than the one the human picked. The
 * worker forwards the bot message's text (and the part of it the human
 * highlighted, when they did), both capped; they are capped again here, as
 * goose-pull does, so a skewed worker cannot inflate a prompt.
 *
 * A message goose would run as a command is passed through untouched: a
 * preamble would turn it into prose (and `/goal x` would swallow the preamble
 * as its argument). Pinned sessions never get that far; see builtin-commands.
 *
 * The wording does not say who wrote that message: the bot also posts digests,
 * alerts and pigeon's own replies into a topic, and telling the model it wrote
 * one of those invites it to adopt the content as its own plan.
 *
 * Deterministic in its inputs, so a redelivered command produces the same text.
 */
export function withReplyContext(command: string, context: CommandDeliveryContext): string {
  if (gooseCommandIn(command)) return command;
  const cap = (s: string | undefined) => {
    const t = s?.trim();
    return t ? t.slice(0, IN_REPLY_TO_MAX_CHARS) : null;
  };
  const quote = cap(context.inReplyToQuote);
  const replied = cap(context.inReplyTo);
  if (!quote && !replied) return command;
  const lines = quote
    ? [`[Replying to this part of an earlier message in the topic: "${quote}"]`]
    : [`[Replying to this earlier message in the topic: "${replied}"]`];
  return `${lines.join("\n")}\n\n${command}`;
}
