import { PublicError } from "./errors.js";

export const mailConcurrency = 2;

export type MailContent = {
  subject: string;
  text: string;
};

export type OutgoingMail = MailContent & {
  from: string;
  to: string;
  bcc?: string;
  headers: { "Auto-Submitted": string };
};

// Only transport adapters may classify an outcome. Never pass a remote response
// body, SMTP reply text, address, file path or underlying exception to this class.
export class MailFailure extends PublicError {
  constructor(
    readonly kind: "temporary" | "rejected" | "unknown",
    message: string,
    readonly details: { retryAfterMs?: number; copy?: "accepted" | "rejected" } = {},
  ) {
    super(message);
  }
}

export type MailTransport = {
  send(message: OutgoingMail, submitting: () => void): Promise<{ copyFailed: boolean }>;
  close(): void;
};

// Clear each timer as soon as its operation settles. AbortSignal.timeout()
// otherwise retains per-operation timer state for the entire timeout window.
export async function withMailTimeout<T>(
  parent: AbortSignal,
  timeoutMs: number | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent.throwIfAborted();
  if (!timeoutMs) return run(parent);
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException("邮件操作超时。", "TimeoutError")),
    timeoutMs,
  );
  timer.unref();
  try {
    return await run(AbortSignal.any([parent, deadline.signal]));
  } finally {
    clearTimeout(timer);
  }
}

export function retryAfter(headers: Headers) {
  const value = headers.get("retry-after")?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}
