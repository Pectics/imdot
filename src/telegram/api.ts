import { z } from "zod";
import { PublicError } from "../errors.js";
import { telegramTokenPattern, telegramReads, telegramWrites } from "./config.js";

export { telegramReads };
export type TelegramMethod = (typeof telegramReads)[number] | (typeof telegramWrites)[number];
type Method = TelegramMethod | "getWebhookInfo" | "getUpdates" | "getFile";
const methods = new Set<string>([
  ...telegramReads,
  ...telegramWrites,
  "getWebhookInfo",
  "getUpdates",
  "getFile",
]);
const maxBytes = 4 * 1024 * 1024;
const botUrl = /https?:\/\/api\.telegram\.org\/(?:file\/)?bot\d{1,16}(?::|%(?:25)*3a)[a-z0-9_-]+/gi;
const success = z.object({ ok: z.literal(true), result: z.nonoptional(z.unknown()) });
const messageReceipt = z.object({
  message_id: z
    .int()
    .positive()
    .max(2 ** 31 - 1),
  chat: z.object({ id: z.int() }),
  message_thread_id: z.int().positive().optional(),
  direct_messages_topic: z.object({ topic_id: z.int().positive() }).optional(),
});
const failure = z.object({
  ok: z.literal(false),
  error_code: z.int().min(400).max(599),
  parameters: z.object({ retry_after: z.int().min(1).max(2_147_483).optional() }).optional(),
});

export class TelegramError extends PublicError {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

export function unknownWrite() {
  return new TelegramError("Telegram 写操作结果未知，请先在 Telegram 核实，勿盲目重发。");
}

// A successful HTTP exchange alone does not confirm an operation. Only retain
// the identifiers needed to recognize repeated calls, never the message body.
export function writeReceipt(
  method: string,
  params: Record<string, unknown>,
  response: Record<string, unknown>,
) {
  if (response.ok !== true) throw unknownWrite();
  if (method === "setMessageReaction" || method === "deleteMessage") {
    if (response.result !== true) throw unknownWrite();
    return { ok: true, result: true };
  }
  const message = messageReceipt.safeParse(response.result);
  if (
    !message.success ||
    message.data.chat.id !== params.chat_id ||
    (params.message_thread_id !== undefined &&
      message.data.message_thread_id !== undefined &&
      message.data.message_thread_id !== params.message_thread_id) ||
    (params.direct_messages_topic_id !== undefined &&
      message.data.direct_messages_topic !== undefined &&
      message.data.direct_messages_topic.topic_id !== params.direct_messages_topic_id) ||
    (method === "editMessageText" && message.data.message_id !== params.message_id)
  )
    throw unknownWrite();
  return { ok: true, result: message.data };
}

async function readBytes(response: Response, signal: AbortSignal) {
  if (!response.body) throw new Error();
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error();
      chunks.push(value);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks, size);
  } catch {
    cancel();
    throw new Error();
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function readBody(response: Response, signal: AbortSignal): Promise<unknown> {
  const bytes = await readBytes(response, signal);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export const previewFileId = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);
const previewFile = z.object({
  file_id: previewFileId,
  file_size: z.int().positive().max(maxBytes).optional(),
  file_path: z
    .string()
    .max(512)
    .regex(/^(?:[\w-]+\/)+[\w-]+\.(?:jpeg|jpg|png|webp|gif)$/i),
});

// Neither a provider description nor an exception from fetch is safe to log.
// Even successful results can contain a reflected URL in a nested field or key.
export class TelegramApi {
  readonly #token: string;
  readonly #redact: RegExp;

  constructor(
    token: string,
    private readonly request: typeof fetch = globalThis.fetch,
  ) {
    if (!telegramTokenPattern.test(token))
      throw new PublicError("Telegram 令牌格式错误，请检查 tokenEnv 指定的凭据。");
    this.#token = token;
    const [id, key] = token.split(":");
    this.#redact = new RegExp(id + "(?::|%(?:25)*3[aA])" + key, "g");
  }

  // Only for the optional notification preview. The bot token is part of
  // both URLs; the download path must be a relative Telegram image path.
  async readPreview(fileId: string, signal: AbortSignal) {
    if (!previewFileId.safeParse(fileId).success) return;
    try {
      const result = await this.call("getFile", { file_id: fileId }, signal);
      const file = previewFile.safeParse(result.result).data;
      if (!file || file.file_id !== fileId || signal.aborted) return;
      const response = await this.request(
        "https://api.telegram.org/file/bot" + this.#token + "/" + file.file_path,
        {
          method: "GET",
          signal,
          credentials: "omit",
          redirect: "error",
          referrerPolicy: "no-referrer",
        },
      );
      if (
        response.redirected ||
        response.status !== 200 ||
        Number(response.headers.get("content-length")) > maxBytes
      ) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      return await readBytes(response, signal);
    } catch {
      // A download error must never reveal the token or interrupt getUpdates.
      return;
    }
  }

  async call(method: Method, params: Record<string, unknown>, signal: AbortSignal) {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
      throw new PublicError("Telegram 需要启用 TLS 证书校验。");
    if (!methods.has(method)) throw new PublicError("未知的 Telegram 方法。");
    if (signal.aborted) throw new PublicError("Telegram 请求已取消，操作未提交。");
    const writing = telegramWrites.some((w) => w === method);
    let response: Response;
    let body: unknown;
    try {
      response = await this.request("https://api.telegram.org/bot" + this.#token + "/" + method, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal,
      });
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {});
        throw new Error();
      }
      body = await readBody(response, signal).catch(() => undefined);
    } catch {
      if (writing) throw unknownWrite();
      throw new TelegramError("Telegram 请求中断或超时，请检查网络和 TLS。");
    }
    const refused = failure.safeParse(body);
    const status = response.ok && refused.success ? refused.data.error_code : response.status;
    if (status === 429) {
      const seconds = Number(response.headers.get("retry-after"));
      const retryAfter = Math.max(
        refused.success ? (refused.data.parameters?.retry_after ?? 0) : 0,
        Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 2_147_483 ? seconds : 0,
      );
      throw new TelegramError("Telegram 限流（429），请稍后再试。", status, retryAfter);
    }
    if (status >= 400 && status < 500 && (refused.success || !writing)) {
      const message =
        status === 409
          ? "Telegram 冲突（409），请检查 webhook 或其他轮询进程。"
          : "Telegram 拒绝了请求（" + status + "），请检查令牌、权限和参数。";
      throw new TelegramError(message, status);
    }
    const value = success.safeParse(body);
    if (!response.ok || !value.success || value.data.result === null || signal.aborted) {
      if (writing) throw unknownWrite();
      throw new TelegramError("Telegram 服务或响应异常，请稍后再试。", status);
    }
    try {
      // Re-encode after parsing to cover JSON escapes in both values and keys.
      const json = JSON.stringify(value.data);
      const clean = json.replace(botUrl, "[已隐藏]").replace(this.#redact, "[已隐藏]");
      return clean === json ? value.data : (JSON.parse(clean) as typeof value.data);
    } catch {
      if (writing) throw unknownWrite();
      throw new TelegramError("Telegram 响应格式异常。");
    }
  }
}
