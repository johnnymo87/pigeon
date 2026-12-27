/**
 * Slash-command parsing shared by every chat ingress (chat-transport phase 2, bead pigeon-4ogz.1;
 * spec §5 "Slash commands"). The Slack ingress (pigeon-4ogz.4) uses it, as the
 * Telegram webhook did before it was deleted (pigeon-4ogz.13).
 *
 * Input is the command text AFTER transport-specific normalisation. Output names the command; resolving which session
 * it is about, and replying, stay with the caller.
 *
 * `null` means "not one of our commands": the caller treats the text as an ordinary message,
 * exactly as before this module existed. A malformed /launch or /tag is NOT null (those answer
 * with usage, never fall through), which is unchanged too.
 */
import { parseLaunchMessage, type LaunchCommand } from "../launch-command";
import { parseTagArgs, type TagCommand } from "../tag-command";

/** Command types a session command queues (`commands.command_type`). */
export type SessionCommandType =
  | "kill"
  | "interrupt"
  | "compact"
  | "mcp_list"
  | "mcp_enable"
  | "mcp_disable"
  | "model_list"
  | "model_set";

export type QuotePick =
  | { kind: "since" }
  | { kind: "prev" }
  | { kind: "last"; n: number }
  | { kind: "more" }
  | { kind: "time"; from: string };

export function quotePickLabel(pick: QuotePick, full: boolean): string {
  let text: string;
  switch (pick.kind) {
    case "since":
      text = "since your last message";
      break;
    case "prev":
      text = "since your previous message";
      break;
    case "last":
      text = `last ${pick.n}`;
      break;
    case "more":
      text = "more since last /quote";
      break;
    case "time":
      text = `since ${pick.from}`;
      break;
  }
  return full ? `${text} (full)` : text;
}

export type ChatCommand =
  | { kind: "launch"; launch: LaunchCommand }
  /**
   * A command about one session. `arg` is the queued `command` column (an MCP server name, a
   * provider/model, or ""). `target`, when present, is the optional leading `<session-id>`: a full
   * id or a prefix, resolved by `resolveSessionRef`. Without it the session comes from context
   * (swipe-reply or topic on Telegram, the channel on Slack).
   */
  | { kind: "session"; type: SessionCommandType; arg: string; target?: string }
  | { kind: "rename"; title: string | undefined }
  | { kind: "tag"; args: TagCommand }
  | { kind: "quote"; pick: QuotePick; full: boolean; target?: string; notes?: string }
  /**
   * A session command whose arguments do not parse (`/kill now`, `/kill ses_e7128` with a
   * too-short id, `/mcp`). Answered with `SESSION_COMMAND_USAGE_TEXT`, never forwarded: the same
   * rule /launch and /tag carry, and the one that matters once `<session-id>` arguments are
   * invited, because a near-miss would otherwise be injected into the session as a prompt.
   */
  | { kind: "usage"; command: string; message?: string };

export const SESSION_COMMAND_USAGE_TEXT = [
  "Usage (the session id is optional: a full ses_/gse_ id or at least 8 characters of one;",
  "without it, the session you replied to or whose topic this is):",
  "/kill [<session-id>]",
  "/interrupt [<session-id>]",
  "/compact [<session-id>]",
  "/mcp [<session-id>] list | enable <server> | disable <server>",
  "/model [<session-id>] [<provider/model>]",
  "/quote [<session-id>] [N|prev|more|since <time>|full] [<notes>]",
].join("\n");

/** Command names whose malformed forms answer with usage (`/killall` is not one of them). */
const SESSION_COMMAND_NAME_RE = /^\/(kill|interrupt|compact|mcp|quote)(?=$|\s)/;

/**
 * A session reference: an opencode (`ses_`) or goose (`gse_`) id, whole or cut short after at
 * least 8 characters, the same floor mention-links uses (coordinators write `ses_e71285de`).
 * The leading `ses_`/`gse_` keeps it from ever being mistaken for a server or model name, and from
 * looking like a flag.
 */
const REF = "((?:ses|gse)_[A-Za-z0-9_-]{8,})";
export const SESSION_REF_RE = new RegExp(`^${REF}$`);

const KILL_RE = new RegExp(`^\\/(kill|interrupt|compact)(?:\\s+${REF})?$`);
const MCP_LIST_RE = new RegExp(`^\\/mcp(?:\\s+${REF})?\\s+list$`);
const MCP_TOGGLE_RE = new RegExp(`^\\/mcp(?:\\s+${REF})?\\s+(enable|disable)\\s+(\\S+)$`);
const MODEL_RE = new RegExp(`^\\/model(?:\\s+${REF})?(?:\\s+(\\S+))?$`);
const RENAME_RE = /^\/rename(?:\s+([\s\S]*))?$/;
const TAG_RE = /^\/tag(?:\s+([\s\S]*))?$/;

function session(type: SessionCommandType, arg: string, target: string | undefined): ChatCommand {
  return target ? { kind: "session", type, arg, target } : { kind: "session", type, arg };
}

const SHORT_SESSION_REF_RE = /^(?:ses|gse)_[A-Za-z0-9_-]*$/;
const QUOTE_SEP_RE = /^(?:--|\u2014)(?=$|\s)/;

function peekFirstLineToken(s: string): { token: string; afterToken: string } | null {
  const m = s.match(/^([^\s]+)([\s\S]*)$/);
  if (!m) return null;
  return { token: m[1]!, afterToken: m[2]! };
}

function isValidQuoteN(token: string): number | null {
  if (!/^\d+$/.test(token)) return null;
  const n = Number(token);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : null;
}

function consumeQuoteSeparator(s: string): { notes: string } | "bare" | null {
  const m = s.match(QUOTE_SEP_RE);
  if (!m) return null;
  const after = s.slice(m[0].length).trim();
  return after.length > 0 ? { notes: after } : "bare";
}

function consumeTrailingFull(rest: string): string | null {
  const trailing = peekFirstLineToken(rest);
  if (!trailing || (trailing.token !== "full" && trailing.token !== "all")) return null;
  const after = trailing.afterToken.replace(/^[ \t]+/, "");
  if (
    after.length === 0 ||
    after.startsWith("\n") ||
    after.startsWith("\r") ||
    QUOTE_SEP_RE.test(after)
  ) {
    return after;
  }
  return null;
}

type SinceTimeParse =
  | { kind: "time"; from: string; rest: string }
  | { kind: "error"; message: string }
  | { kind: "prose" };

function stripTrailingTimePunct(token: string): string {
  return token.replace(/[,;:.?!]+$/, "");
}

function parseValidHHMM(token: string): string | null {
  const m = token.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return `${m[1]!.padStart(2, "0")}:${m[2]!}`;
}

function looksLikeMistypedTime(raw: string, clean: string): boolean {
  return (
    /^\d+:/.test(raw) ||
    /^:\d+/.test(raw) ||
    /^\d{4}-\d{1,2}-\d{1,2}[T ]\d/.test(raw) ||
    /^\d{1,4}[-/]\d{1,2}(?:[-/]\d{1,4})?$/.test(clean) ||
    /^\d{1,2}(?:am|pm)$/i.test(clean)
  );
}

function parseSinceTime(afterSince: string): SinceTimeParse {
  let afterHoriz = afterSince.replace(/^[ \t]+/, "");
  if (afterHoriz.length === 0 || afterHoriz.startsWith("\n") || afterHoriz.startsWith("\r")) {
    return {
      kind: "error",
      message:
        'Expected a time after "since" (HH:MM or MM-DD HH:MM, e.g. /quote since 00:07 or /quote since 12-27 00:07). Use -- before notes starting with "since".',
    };
  }

  // Allow pasting a quote header prefix (`# 12-27 00:07` or `#12-27 00:07`).
  let hadHash = false;
  if (afterHoriz.startsWith("#")) {
    hadHash = true;
    afterHoriz = afterHoriz.slice(1).replace(/^[ \t]+/, "");
    if (afterHoriz.length === 0 || afterHoriz.startsWith("\n") || afterHoriz.startsWith("\r")) {
      return { kind: "prose" };
    }
  }

  const tok1 = peekFirstLineToken(afterHoriz);
  if (!tok1) {
    return hadHash
      ? { kind: "prose" }
      : {
          kind: "error",
          message:
            'Expected a time after "since" (HH:MM or MM-DD HH:MM, e.g. /quote since 00:07 or /quote since 12-27 00:07). Use -- before notes starting with "since".',
        };
  }

  const clean1 = stripTrailingTimePunct(tok1.token);

  const hhmm = parseValidHHMM(clean1);
  if (hhmm !== null) {
    return { kind: "time", from: hhmm, rest: tok1.afterToken };
  }

  const md = clean1.match(/^(\d{1,2})-(\d{1,2})$/);
  if (md) {
    const afterTok1Horiz = tok1.afterToken.replace(/^[ \t]+/, "");
    const tok2 =
      afterTok1Horiz.length > 0 && !afterTok1Horiz.startsWith("\n") && !afterTok1Horiz.startsWith("\r")
        ? peekFirstLineToken(afterTok1Horiz)
        : null;
    if (tok2) {
      const clean2 = stripTrailingTimePunct(tok2.token);
      const hhmm2 = parseValidHHMM(clean2);
      if (hhmm2 !== null) {
        const month = Number(md[1]);
        const day = Number(md[2]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
          return {
            kind: "time",
            from: `${md[1]!.padStart(2, "0")}-${md[2]!.padStart(2, "0")} ${hhmm2}`,
            rest: tok2.afterToken,
          };
        }
        return {
          kind: "error",
          message: `Invalid date/time "${clean1} ${clean2}" — use HH:MM or MM-DD HH:MM (e.g. /quote since 00:07 or /quote since 12-27 00:07). Use -- before notes starting with "since".`,
        };
      }
      if (/^\d+:/.test(tok2.token) || /^:\d+/.test(tok2.token) || /^\d{1,2}(?:am|pm)$/i.test(clean2)) {
        return {
          kind: "error",
          message: `Invalid time "${tok1.token} ${tok2.token}" — use HH:MM or MM-DD HH:MM (e.g. /quote since 00:07 or /quote since 12-27 00:07). Use -- before notes starting with "since".`,
        };
      }
    }
    if (/^\d{2}-\d{2}$/.test(clean1)) {
      return {
        kind: "error",
        message: `Invalid time "${clean1}" — date needs a time in MM-DD HH:MM format (e.g. /quote since 12-27 00:07). Use -- before notes starting with "since".`,
      };
    }
    return { kind: "prose" };
  }

  // Catch `since 7 am` / `since 12 pm`
  if (/^\d{1,2}$/.test(clean1)) {
    const afterTok1Horiz = tok1.afterToken.replace(/^[ \t]+/, "");
    const tok2 =
      afterTok1Horiz.length > 0 && !afterTok1Horiz.startsWith("\n") && !afterTok1Horiz.startsWith("\r")
        ? peekFirstLineToken(afterTok1Horiz)
        : null;
    if (tok2 && /^(?:am|pm)$/i.test(stripTrailingTimePunct(tok2.token))) {
      return {
        kind: "error",
        message: `Invalid time "${tok1.token} ${tok2.token}" — use 24-hour HH:MM or MM-DD HH:MM (e.g. /quote since 00:07 or /quote since 12-27 00:07). Use -- before notes starting with "since".`,
      };
    }
  }

  if (looksLikeMistypedTime(tok1.token, clean1)) {
    return {
      kind: "error",
      message: `Invalid time "${tok1.token}" — use HH:MM or MM-DD HH:MM (e.g. /quote since 00:07 or /quote since 12-27 00:07). Use -- before notes starting with "since".`,
    };
  }

  return { kind: "prose" };
}

function parseQuoteCommand(text: string): ChatCommand | null {
  if (!/^\/quote(?=$|\s)/.test(text)) return null;
  let rest = text.slice("/quote".length).replace(/^[ \t]+/, "");

  if (rest.length === 0) {
    return { kind: "quote", pick: { kind: "since" }, full: false };
  }
  if (rest.startsWith("\n") || rest.startsWith("\r")) {
    const notes = rest.trim();
    return notes
      ? { kind: "quote", pick: { kind: "since" }, full: false, notes }
      : { kind: "quote", pick: { kind: "since" }, full: false };
  }

  let target: string | undefined;
  let full = false;
  let pick: QuotePick = { kind: "since" };

  const finish = (notesRaw: string): ChatCommand => {
    const notes = notesRaw.trim();
    return {
      kind: "quote",
      pick,
      full,
      ...(target ? { target } : {}),
      ...(notes ? { notes } : {}),
    };
  };

  // 1. Optional target session id
  const first = peekFirstLineToken(rest);
  if (first) {
    if (SESSION_REF_RE.test(first.token)) {
      target = first.token;
      rest = first.afterToken.replace(/^[ \t]+/, "");
    } else if (SHORT_SESSION_REF_RE.test(first.token)) {
      return null;
    }
  }

  if (rest.length === 0 || rest.startsWith("\n") || rest.startsWith("\r")) {
    return finish(rest);
  }

  const sep1 = consumeQuoteSeparator(rest);
  if (sep1 === "bare") return null;
  if (sep1 !== null) return finish(sep1.notes);

  // 2. Optional `full` / `all` (only consumed when followed by end, newline, `--`/`—`, `prev`, `more`, `since` + non-prose, or integer)
  const tokFull = peekFirstLineToken(rest);
  if (tokFull && (tokFull.token === "full" || tokFull.token === "all")) {
    const afterHoriz = tokFull.afterToken.replace(/^[ \t]+/, "");
    const nextTok = peekFirstLineToken(afterHoriz);
    const shouldConsumeFull =
      afterHoriz.length === 0 ||
      afterHoriz.startsWith("\n") ||
      afterHoriz.startsWith("\r") ||
      QUOTE_SEP_RE.test(afterHoriz) ||
      (nextTok !== null &&
        (nextTok.token === "prev" ||
          nextTok.token === "more" ||
          (nextTok.token.toLowerCase() === "since" && parseSinceTime(nextTok.afterToken).kind !== "prose") ||
          isValidQuoteN(nextTok.token) !== null ||
          (/^-?\d+$/.test(nextTok.token) && nextTok.afterToken.trim() === "")));
    if (shouldConsumeFull) {
      full = true;
      rest = afterHoriz;
    }
  }

  if (rest.length === 0 || rest.startsWith("\n") || rest.startsWith("\r")) {
    return finish(rest);
  }

  const sep2 = consumeQuoteSeparator(rest);
  if (sep2 === "bare") return null;
  if (sep2 !== null) return finish(sep2.notes);

  // 3. Optional `prev`, `more`, `since <time>`, or `N` (1..1000)
  const tokPick = peekFirstLineToken(rest);
  if (tokPick) {
    if (tokPick.token === "prev") {
      pick = { kind: "prev" };
      rest = tokPick.afterToken.replace(/^[ \t]+/, "");
    } else if (tokPick.token === "more") {
      pick = { kind: "more" };
      rest = tokPick.afterToken.replace(/^[ \t]+/, "");
      // Also accept `/quote more full` / `/quote more all` (matching honk chat `:quote more full`).
      if (!full) {
        const afterTrailing = consumeTrailingFull(rest);
        if (afterTrailing !== null) {
          full = true;
          rest = afterTrailing;
        }
      }
    } else if (tokPick.token.toLowerCase() === "since") {
      const parsedSince = parseSinceTime(tokPick.afterToken);
      if (parsedSince.kind === "error") {
        return { kind: "usage", command: "quote", message: parsedSince.message };
      }
      if (parsedSince.kind === "time") {
        pick = { kind: "time", from: parsedSince.from };
        rest = parsedSince.rest.replace(/^[ \t]+/, "");
        if (!full) {
          const afterTrailing = consumeTrailingFull(rest);
          if (afterTrailing !== null) {
            full = true;
            rest = afterTrailing;
          }
        }
      }
    } else if (/^-?\d+$/.test(tokPick.token)) {
      const n = isValidQuoteN(tokPick.token);
      if (n !== null) {
        pick = { kind: "last", n };
        rest = tokPick.afterToken.replace(/^[ \t]+/, "");
      } else if (tokPick.afterToken.trim() === "") {
        return null;
      }
    }
  }

  if (rest.length === 0 || rest.startsWith("\n") || rest.startsWith("\r")) {
    return finish(rest);
  }

  const sep3 = consumeQuoteSeparator(rest);
  if (sep3 === "bare") return null;
  if (sep3 !== null) return finish(sep3.notes);

  return finish(rest);
}

export function parseChatCommand(text: string): ChatCommand | null {
  if (typeof text !== "string" || !text.startsWith("/")) return null;

  const launch = parseLaunchMessage(text);
  if (launch) return { kind: "launch", launch };

  const kill = text.match(KILL_RE);
  if (kill) return session(kill[1] as SessionCommandType, "", kill[2]);

  const rename = text.match(RENAME_RE);
  if (rename) return { kind: "rename", title: rename[1]?.trim() || undefined };

  const mcpList = text.match(MCP_LIST_RE);
  if (mcpList) return session("mcp_list", "", mcpList[1]);

  const mcpToggle = text.match(MCP_TOGGLE_RE);
  if (mcpToggle) {
    return session(mcpToggle[2] === "enable" ? "mcp_enable" : "mcp_disable", mcpToggle[3]!, mcpToggle[1]);
  }

  const model = text.match(MODEL_RE);
  if (model) {
    const firstArg = model[2];
    // Unchanged rule: only an argument containing "/" sets a model; anything else lists.
    return firstArg && firstArg.includes("/")
      ? session("model_set", firstArg, model[1])
      : session("model_list", "", model[1]);
  }

  const tag = text.match(TAG_RE);
  if (tag) return { kind: "tag", args: parseTagArgs(tag[1]) };

  const quote = parseQuoteCommand(text);
  if (quote) return quote;

  // /model always parses (any single argument without "/" lists), so it never reaches here.
  const named = text.match(SESSION_COMMAND_NAME_RE);
  if (named) return { kind: "usage", command: named[1]! };

  return null;
}

/** The ack posted once a session command is queued. One wording for every transport. */
export function sessionCommandAck(
  cmd: { type: SessionCommandType; arg: string },
  sessionId: string,
  machineId: string,
): string {
  const on = `session \`${sessionId}\` on ${machineId}...`;
  switch (cmd.type) {
    case "kill":
      return `Killing ${on}`;
    case "interrupt":
      return `Interrupting ${on}`;
    case "compact":
      return `Compacting ${on}`;
    case "mcp_list":
      return `Listing MCP servers for ${on}`;
    case "mcp_enable":
      return `Enabling MCP server \`${cmd.arg}\` for ${on}`;
    case "mcp_disable":
      return `Disabling MCP server \`${cmd.arg}\` for ${on}`;
    case "model_set":
      return `Setting model to \`${cmd.arg}\` for ${on}`;
    case "model_list":
      return `Listing models for ${on}`;
  }
}
