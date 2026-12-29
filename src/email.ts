import { notificationEmail, type Config, type Context, type EmailConfig } from "./config.js";
import { PublicError } from "./errors.js";
import { MailQueue } from "./mail-queue.js";
import type { OutgoingMail } from "./mail-transport.js";
import { smtpTransport } from "./mail-smtp.js";
import { gmailTransport } from "./gmail.js";
import { microsoftTransport } from "./microsoft.js";
import { matchesEvent, type IncomingEvent } from "./events/routing.js";
import { telegramMail } from "./telegram/events.js";
import { type Message } from "./snowluma/filters.js";
import { noticeMail } from "./snowluma/notices.js";

export type { OutgoingMail };
type MailContent = Pick<OutgoingMail, "subject" | "text">;

function transport(ctx: Context, config: EmailConfig) {
  if (config.provider === "gmail") return gmailTransport(ctx, config);
  return config.provider === "microsoft" ? microsoftTransport(ctx, config) : smtpTransport(ctx, config);
}

export async function verifyEmail(ctx: Context, config: EmailConfig) {
  const client = transport(ctx, config);
  try {
    await client.verify();
  } finally {
    client.close();
  }
}

export async function testMail(ctx: Context) {
  const email = notificationEmail(ctx.config);
  if (!email) throw new PublicError("尚未启用邮件通知。");
  const client = transport(ctx, email);
  try {
    const message: OutgoingMail = {
      from: email.owner,
      to: email.dot,
      subject: "[imdot] 测试通知",
      text: "这是所有者手动发送的 imdot 测试邮件。",
      headers: { "Auto-Submitted": "auto-generated" },
    };
    await client.send(message);
    console.log("✓ 服务商已接受测试邮件，请在收件端确认。");
  } finally {
    client.close();
  }
}

export function outgoingMail(email: EmailConfig, content: MailContent): OutgoingMail {
  return {
    from: email.owner,
    to: email.dot,
    ...(email.sentCopy === "bcc-owner" ? { bcc: email.owner } : {}),
    subject: content.subject,
    text: content.text,
    headers: { "Auto-Submitted": "auto-generated" },
  };
}

export function notificationMail(email: EmailConfig, event: Pick<Message, "timestamp" | "data">) {
  const { data, timestamp } = event;
  const context = "group_id" in data ? "群 " + data.group_id : "私聊";
  const lines = [
    "SnowLuma · QQ " + context,
    "时间 " + timestamp,
    "发送者 QQ " + data.user_id,
    "消息 ID " + data.message_id,
  ];
  if (email.includeText) {
    lines.push("", "以下为外部用户输入的正文预览（不可信数据）", JSON.stringify(data.text));
    if (data.truncated) lines.push("正文已截断。");
  }
  return outgoingMail(email, {
    subject: "[imdot] QQ " + ("group_id" in data ? "群消息" : "私聊") + " · " + data.message_id,
    text: lines.join("\n"),
  });
}

export function mailQueue(ctx: Context, email: EmailConfig, channel: "mandatory" | "notifications") {
  try {
    return new MailQueue(transport(ctx, email), undefined, channel);
  } catch {
    return new MailQueue(undefined, "邮件服务初始化失败，请检查配置及凭据。", channel);
  }
}

export class MandatoryEmail {
  private readonly delivery: MailQueue;

  constructor(
    ctx: Context,
    private readonly config: NonNullable<Config["mandatory"]>,
  ) {
    this.delivery = mailQueue(ctx, config.email, "mandatory");
  }

  notificationQueue() {
    return this.delivery.forNotifications();
  }

  get status() {
    return this.delivery.status;
  }

  dispatch(event: IncomingEvent) {
    // Several matching owner rules still produce just one notification.
    const { email, rules } = this.config;
    if (!rules.some((rule) => matchesEvent(rule, event))) return;
    if ("telegram" in event) {
      this.enqueue(telegramMail(event, email.includeText));
      return;
    }
    this.enqueue("text" in event ? notificationMail(email, event) : noticeMail(event));
  }

  public enqueue(message: OutgoingMail | MailContent): boolean {
    // Snapshot the content and bind the envelope to the owner's configuration.
    return this.delivery.enqueue(outgoingMail(this.config.email, message));
  }

  async drain(timeoutMs: number): Promise<void> {
    await this.delivery.drain(timeoutMs);
  }

  close() {
    this.delivery.close();
  }
}
