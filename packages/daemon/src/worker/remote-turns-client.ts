/**
 * HTTP client for the worker's remote turn-event relay routes (eng-agent-platform-ul4.30).
 * Wire shapes match packages/worker/src/remote-turns.ts.
 *
 * Never throws. Every call is bounded with a 10s timeout.
 */

export const REMOTE_TURNS_TIMEOUT_MS = 10_000;

export interface RemoteTurnEventBody {
  event_id: string;
  to_machine: string;
  session_id: string;
  type: "turn.started" | "turn.ended";
  upstream_id: string;
  seq: number;
  at_ms: number;
  launch_id?: string | null;
  from_session?: string | null;
  tag?: string | null;
  directory?: string | null;
  title?: string | null;
  cwd?: string | null;
  native_id?: string | null;
  prompt_text?: string | null;
  final_text?: string | null;
  stop_reason?: string | null;
  honk_reason?: string | null;
  error?: string | null;
  usage?: Record<string, unknown> | null;
}

export interface RemoteTurnAckItem {
  from_machine: string;
  event_id: string;
  outcome: "delivered" | "refused";
}

export type RemoteTurnSendAnswer =
  | { kind: "accepted"; duplicate: boolean }
  | { kind: "permanent"; code: string; detail: string; status: number }
  | { kind: "transient"; detail: string };

export interface RemoteTurnsClientConfig {
  workerUrl: string;
  apiKey: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

const PERMANENT_CODES = new Set([
  "invalid",
  "same_machine",
  "event_id_conflict",
  "not_accepted",
]);

export class RemoteTurnsClient {
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly config: RemoteTurnsClientConfig) {
    this.fetchFn = config.fetchFn ?? fetch;
    this.timeoutMs = config.timeoutMs ?? REMOTE_TURNS_TIMEOUT_MS;
  }

  private async post(path: string, body: unknown): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchFn(`${this.config.workerUrl}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** `POST /turns/relay`. Never throws. */
  async send(body: RemoteTurnEventBody): Promise<RemoteTurnSendAnswer> {
    let response: Response;
    try {
      response = await this.post("/turns/relay", body);
    } catch (err) {
      return {
        kind: "transient",
        detail: `turns relay request failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let parsed: { error?: unknown; detail?: unknown; duplicate?: unknown } = {};
    try {
      parsed = (await response.json()) as typeof parsed;
    } catch {
      // ignore non-json
    }

    if (response.status === 202 || (response.ok && response.status !== 204)) {
      return { kind: "accepted", duplicate: parsed.duplicate === true };
    }

    // 404 means the worker predates /turns/relay — pause & retry rather than drop.
    if (response.status === 404) {
      return { kind: "transient", detail: "worker_too_old (404)" };
    }

    const code = typeof parsed.error === "string" ? parsed.error : "";
    const detail = typeof parsed.detail === "string" ? parsed.detail : code || `status ${response.status}`;

    if (PERMANENT_CODES.has(code)) {
      return { kind: "permanent", code, detail, status: response.status };
    }

    return { kind: "transient", detail };
  }

  /** `POST /turns/relay/ack`. Never throws. */
  async ack(items: RemoteTurnAckItem[]): Promise<boolean> {
    if (items.length === 0) return true;
    try {
      const response = await this.post("/turns/relay/ack", { items });
      return response.ok;
    } catch {
      return false;
    }
  }
}
