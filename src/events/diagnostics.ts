import { log, PublicError, safeError } from "../errors.js";
import { knownCallbackReason, type ChallengeReport } from "./webhook.js";

export type ChangeMethod = "events/subscribe" | "events/unsubscribe";

export function isChangeMethod(method: unknown): method is ChangeMethod {
  return method === "events/subscribe" || method === "events/unsubscribe";
}

// These classifications are local diagnostics, never additional MCP error data.
type Category =
  | "invalid_name"
  | "invalid_delivery"
  | "invalid_secret"
  | "invalid_options"
  | "invalid_filter"
  | "not_enabled"
  | "platform_offline"
  | "grant_inactive"
  | "stopping"
  | "cancelled"
  | "store_unavailable"
  | "store_limit"
  | "store_write_failed";

export class SubscriptionError extends PublicError {
  constructor(
    readonly category: Category,
    message: string,
    code = -32603,
  ) {
    super(message, code);
  }
}

export function rpcFailure(code: number, reason?: unknown) {
  // Never echo arbitrary error data, even from a custom callback implementation or the SDK.
  if (!Number.isInteger(code) || code < -32768 || code > -32000) code = -32603;
  const category =
    {
      [-32700]: "parse_error",
      [-32600]: "invalid_request",
      [-32601]: "method_not_found",
      [-32602]: "invalid_params",
      [-32603]: "internal_error",
      [-32015]: knownCallbackReason(reason) ?? "callback_failed",
      [-32020]: "header_mismatch",
      [-32021]: "missing_capability",
      [-32022]: "unsupported_protocol",
    }[code] ?? "protocol_error";
  return { outcome: "error" as const, code, reason: category };
}

export type RpcOutcome = { outcome: "success" | "unknown" } | ReturnType<typeof rpcFailure>;

type Effect =
  "unchanged" | "created" | "renewed" | "removed" | "not_found" | "cancelled_pending" | "removal_pending";

export class SubscriptionChange {
  platform?: "snowluma" | "telegram" | "imdot";
  challenge: ChallengeReport = { outcome: "not_started" };
  effect: Effect = "unchanged";
  previousSubscribe?: number;

  constructor(readonly seq?: number) {}
}

type Entry = SubscriptionChange &
  RpcOutcome & {
    at: string;
    method: ChangeMethod;
    httpSeq?: number;
    durationMs: number;
  };

// One bounded history per daemon, visible only via the private status socket.
// Sequence numbers are generated here, never derived from client IDs or filter data.
export class SubscriptionDiagnostics {
  private sequence = 0;
  private readonly recent: Entry[] = [];
  private readonly subscribe = { pending: 0, succeeded: 0, failed: 0 };
  private readonly unsubscribe = { pending: 0, succeeded: 0, failed: 0 };
  private readonly nextLog = new Map<string, number>();

  get status() {
    return {
      subscribe: { ...this.subscribe },
      unsubscribe: { ...this.unsubscribe },
      recent: [...this.recent],
    };
  }

  async track<T>(
    method: ChangeMethod,
    httpSeq: number | undefined,
    run: (change: SubscriptionChange) => Promise<T>,
  ) {
    const counts = method === "events/subscribe" ? this.subscribe : this.unsubscribe;
    const change = new SubscriptionChange(++this.sequence);
    if (method === "events/unsubscribe") change.challenge.outcome = "not_required";
    const start = performance.now();
    counts.pending++;
    let result: RpcOutcome = { outcome: "success" };
    try {
      const value = await run(change);
      counts.succeeded++;
      return value;
    } catch (error) {
      counts.failed++;
      const { code, reason } = safeError(error);
      result = rpcFailure(code, reason);
      if (error instanceof SubscriptionError) result.reason = error.category;
      throw error;
    } finally {
      counts.pending--;
      const { outcome, phase, route, status, detail } = change.challenge;
      const entry: Entry = {
        seq: change.seq,
        httpSeq,
        method,
        platform: change.platform,
        at: new Date().toISOString(),
        durationMs: Math.round(performance.now() - start),
        ...result,
        challenge: { outcome, phase, route, status, detail },
        effect: change.effect,
        previousSubscribe: change.previousSubscribe,
      };
      this.recent.push(entry);
      if (this.recent.length > 16) this.recent.shift();
      const key = method + result.outcome;
      const now = Date.now();
      if (now >= (this.nextLog.get(key) ?? 0)) {
        this.nextLog.set(key, now + 5000);
        try {
          log("MCP Events · " + JSON.stringify(entry));
        } catch {
          // A closed log sink must not turn a committed subscription into an RPC failure.
        }
      }
    }
  }
}
