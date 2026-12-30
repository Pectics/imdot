import { createTransport } from "nodemailer";
import type { Context } from "./config.js";
import { checkIdentity, exchange, submit } from "./gmail/api.js";
import { readGrant, reauthorize, type GmailConfig } from "./gmail/cache.js";
import { MailFailure, mimeContent, withMailTimeout, type OutgoingMail } from "./mail-transport.js";

export { gmailSchema, gmailCache, gmailKeyName, type GmailConfig, type GmailLogin } from "./gmail/cache.js";
export { authorizeGmail } from "./gmail/oauth.js";

type Message = Pick<OutgoingMail, "subject" | "text" | "to" | "rich">;

export function gmailTransport(ctx: Context, config: GmailConfig) {
  const stop = new AbortController();
  const mime = createTransport({
    streamTransport: true,
    buffer: true,
    newline: "windows",
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  let refreshing: Promise<string> | undefined;

  async function token(verify = false) {
    try {
      stop.signal.throwIfAborted();
      // 只合并真正的刷新请求，以免恰好并发的发件跳过 doctor 的在线身份核验。
      if (refreshing) return await refreshing;
      const { data, save } = readGrant(ctx, config);
      if (data.expiresAt > Date.now() + 60_000) {
        if (verify)
          await withMailTimeout(stop.signal, 30_000, (signal) =>
            checkIdentity(data.accessToken, signal, data),
          );
        return data.accessToken;
      }
      refreshing = withMailTimeout(stop.signal, 30_000, async (signal) => {
        const next = await exchange(data, signal);
        signal.throwIfAborted();
        save(next);
        return next.accessToken;
      }).finally(() => {
        refreshing = undefined;
      });
      return await refreshing;
    } catch (error) {
      if (error instanceof MailFailure) throw error;
      throw reauthorize();
    }
  }

  async function encode({ subject, text, rich }: Message) {
    try {
      if (typeof subject !== "string" || typeof text !== "string" || /[\r\n\0]/.test(subject))
        throw new Error();
      // Gmail 按 MIME 信头确定所有收件人。只取配置中的地址，不透传其他信头或附件。
      const { message } = await mime.sendMail({
        from: config.owner,
        to: config.dot,
        subject,
        ...mimeContent({ subject, text, rich }),
        headers: { "Auto-Submitted": "auto-generated" },
      });
      if (!Buffer.isBuffer(message)) throw new Error();
      return message.toString("base64url");
    } catch {
      throw new MailFailure("rejected", "无法生成 Gmail 通知邮件，尚未发件。");
    }
  }

  return {
    async verify() {
      await token(true);
    },
    async send(message: Message, submitting?: () => void) {
      const bearer = await token();
      const raw = await encode(message);
      return withMailTimeout(stop.signal, 60_000, (signal) => submit(raw, bearer, signal, submitting));
    },
    close() {
      stop.abort();
      mime.close();
    },
  };
}
