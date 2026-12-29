import { unauthorized } from "./auth";
import { slackChatId, slackWorkspaceForMachine } from "./chat/slack-config";
import { slackConversationUrl } from "./chat/slack-url";
import { authenticate, checkActsAs } from "./credentials";
import { StorageError, withD1 } from "./d1";
import { resolveTopic } from "./topic-manager";
import { getBySession } from "./topics";

export async function handleTopicEnsure(
  db: D1Database,
  env: Env,
  request: Request,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const principal = await authenticate(request, env);
  if (!principal) {
    return unauthorized();
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }

  const record = body as Record<string, unknown>;
  const { sessionId } = record;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    return Response.json({ error: "sessionId must be a non-empty string" }, { status: 400 });
  }

  if (record.dir !== undefined && typeof record.dir !== "string") {
    return Response.json({ error: "dir must be a string" }, { status: 400 });
  }
  const dir = (record.dir as string | undefined) ?? "";

  if (record.title !== undefined && typeof record.title !== "string") {
    return Response.json({ error: "title must be a string" }, { status: 400 });
  }
  const title = (record.title as string | undefined) ?? "";

  if (record.provisional !== undefined && typeof record.provisional !== "boolean") {
    return Response.json({ error: "provisional must be a boolean" }, { status: 400 });
  }
  const provisional = (record.provisional as boolean | undefined) ?? false;

  try {
    const session = await withD1(
      "topicEnsure.getSession",
      db
        .prepare("SELECT machine_id FROM sessions WHERE session_id = ?")
        .bind(sessionId)
        .first<{ machine_id: string }>(),
    );
    if (!session) {
      return Response.json({ error: "unknown_session" }, { status: 404 });
    }

    const actsAsError = checkActsAs(principal, env, session.machine_id);
    if (actsAsError) {
      return actsAsError;
    }

    let bound: unknown = null;
    try {
      bound = await withD1(
        "topicEnsure.checkBinding",
        db
          .prepare("SELECT 1 FROM named_topic_bindings WHERE session_id = ?")
          .bind(sessionId)
          .first(),
      );
    } catch (err) {
      if (err instanceof StorageError && /no such table: named_topic_bindings/i.test(String(err.cause))) {
        bound = null;
      } else {
        throw err;
      }
    }
    if (bound) {
      return Response.json({ error: "session_bound_to_named_topic" }, { status: 409 });
    }

    const ws = slackWorkspaceForMachine(env, session.machine_id);
    if (!ws) {
      return Response.json({ error: "no_transport" }, { status: 503 });
    }

    const chatId = slackChatId(ws);
    // Keep resolveTopic alive under waitUntil if the caller disconnects mid-create
    // (e.g. daemon timeout or restart), so a Slack channel created before disconnect
    // still finalizes its D1 row instead of leaving an orphan that causes a duplicate.
    const resolvePromise = resolveTopic(db, {
      sessionId,
      machineId: session.machine_id,
      chatId,
      dir,
      title,
      provisional,
      env,
    });
    ctx?.waitUntil(resolvePromise.then(() => undefined, () => undefined));
    const res = await resolvePromise;

    if (!res.ok) {
      return Response.json(
        { ok: false, error: "rate_limited", retryAfter: res.retryAfter },
        { status: 429 },
      );
    }

    if (res.messageThreadId === null) {
      return Response.json(
        {
          ok: false,
          error: "topic_unavailable",
          reason: res.reason ?? "unknown",
          transient: res.transient,
          ...(res.createError !== undefined ? { createError: res.createError } : {}),
        },
        { status: 502 },
      );
    }

    let url: string | null = null;
    try {
      url = await slackConversationUrl(db, env, chatId, res.messageThreadId);
    } catch (err) {
      console.warn("[worker] topicEnsure url lookup failed", {
        sessionId,
        chatId,
        messageThreadId: res.messageThreadId,
        error: String(err),
      });
    }

    let name: string | null = null;
    try {
      const topic = await getBySession(db, sessionId);
      name = topic?.name ?? null;
    } catch (err) {
      console.warn("[worker] topicEnsure topic lookup failed", {
        sessionId,
        error: String(err),
      });
    }

    return Response.json({
      ok: true,
      chatId,
      messageThreadId: res.messageThreadId,
      url,
      name,
    });
  } catch (err) {
    if (err instanceof StorageError) {
      return Response.json({ error: "storage unavailable" }, { status: 503 });
    }
    throw err;
  }
}
