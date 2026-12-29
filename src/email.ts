import { createTransport } from "nodemailer";
import { secret, type Config, type Context, type EmailConfig, type SmtpConfig } from "./config.js";
import { PublicError, log, safeError } from "./errors.js";
import { type Message, matches } from "./snowluma/filters.js";
import { microsoftTransport } from "./microsoft.js";

function smtp(ctx: Context, config: SmtpConfig) {
  const client = createTransport({
    pool: true,
    maxConnections: 2,
    maxMessages: 50,
    maxRequeues: 0,
    host: config.host,
    port: config.port,
    secure: config.tls === "implicit",
    requireTLS: config.tls === "starttls",
    tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
    auth: { user: config.username ?? config.owner, pass: secret(ctx.file, config.passwordEnv) },
    forceAuth: true,
    disableUrlAccess: true,
    disableFileAccess: true,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 15_000,
    dnsTimeout: 8000,
  });
  return {
    async verify() {
      await client.verify();
    },
    async send(message: OutgoingMail) {
      const info = await client.sendMail({ ...message, signal: AbortSignal.timeout(60_000) });
      const accepted = info.accepted.map((address) => address.toLowerCase());
      if (!accepted.includes(message.to.toLowerCase())) throw new PublicError("SMTP 未接受 Dot 收件人。");
      return { copyFailed: !!message.bcc && !accepted.includes(message.bcc.toLowerCase()) };
    },
    close() {
      client.close({ force: true });
    },
  };
}

type OutgoingMail = ReturnType<typeof notificationMail>;
function transport(ctx: Context, config: EmailConfig) {
  return config.provider === "microsoft" ? microsoftTransport(ctx, config) : smtp(ctx, config);
}

function mailError(error: unknown) {
  if (error instanceof PublicError) return error;
  const info = error as { code?: string; responseCode?: number };
  const category =
    info.code === "EAUTH"
      ? "身份验证失败，请检查 SMTP 登录名、授权码及服务商权限"
      : info.code === "ETLS"
        ? "TLS 验证失败，请检查证书与端口模式"
        : info.code === "ETIMEDOUT"
          ? "连接超时，请检查地址和端口"
          : typeof info.responseCode === "number"
            ? "邮件服务器返回 " + info.responseCode
            : "连接或投递失败，请检查主机、TLS 及凭据";
  return new PublicError("SMTP " + category + "。");
}

export async function verifyEmail(ctx: Context, config: EmailConfig) {
  const client = transport(ctx, config);
  try {
    await client.verify();
  } catch (error) {
    throw mailError(error);
  } finally {
    client.close();
  }
}

export async function testMail(ctx: Context) {
  const email = ctx.config.mandatory?.email;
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
  } catch (error) {
    throw mailError(error);
  } finally {
    client.close();
  }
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
  return {
    from: email.owner,
    to: email.dot,
    ...(email.sentCopy === "bcc-owner" ? { bcc: email.owner } : {}),
    subject: "[imdot] QQ " + ("group_id" in data ? "群消息" : "私聊") + " · " + data.message_id,
    text: lines.join("\n"),
    headers: { "Auto-Submitted": "auto-generated" },
  };
}

export class MandatoryEmail {
  private readonly transport?: ReturnType<typeof transport>;
  private readonly counts = { attempts: 0, accepted: 0, failed: 0, pending: 0, copyFailures: 0 };
  private problem?: string;

  constructor(
    ctx: Context,
    private readonly config: NonNullable<Config["mandatory"]>,
  ) {
    try {
      this.transport = transport(ctx, config.email);
    } catch (error) {
      this.problem = safeError(error).message;
      log(this.problem);
    }
  }

  get status() {
    return { ...this.counts, problem: this.problem };
  }

  dispatch(event: Message) {
    // The owner configured a set of alternatives. A match attempts one email even
    // if several rules match, regardless of MCP subscription state.
    if (!this.config.rules.some((rule) => matches(rule, event))) return;
    this.counts.attempts++;
    this.counts.pending++;
    void this.send(notificationMail(this.config.email, event))
      .catch((error) => {
        this.counts.failed++;
        this.problem = mailError(error).message;
        log("Mandatory Email · " + this.problem);
      })
      .finally(() => {
        this.counts.pending--;
      });
  }

  private async send(message: OutgoingMail) {
    if (!this.transport) throw new PublicError(this.problem ?? "未配置邮件服务。");
    const { copyFailed } = await this.transport.send(message);
    this.counts.accepted++;
    this.problem = undefined;
    if (copyFailed) {
      this.counts.copyFailures++;
      log("SMTP 已接受 Dot 邮件，所有者密送副本未被接受。");
    }
  }

  close() {
    this.transport?.close();
  }
}
