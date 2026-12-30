import { PublicError } from "./errors.js";

export const mailConcurrency = 2;

export type InlineImage = {
  cid: string;
  filename: string;
  content: Buffer;
};

export type MailContent = {
  subject: string;
  text: string;
  rich?: { html: string; images: InlineImage[] };
};

export type OutgoingMail = MailContent & {
  from: string;
  to: string;
  bcc?: string;
  headers: { "Auto-Submitted": string };
};

// Only internally rendered HTML and in-memory JPEG bytes are MIME parts.
// Never spread raw segment data, URLs or local file paths into Nodemailer.
export function mimeContent({ text, rich }: MailContent) {
  if (!rich) return { text };
  return {
    text,
    html: rich.html,
    attachments: rich.images.map(({ cid, filename, content }) => ({
      cid,
      filename,
      content,
      contentType: "image/jpeg",
      contentDisposition: "inline" as const,
    })),
  };
}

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
