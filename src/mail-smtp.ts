import { createTransport, type NodemailerError } from "nodemailer";
import { secret, type Context, type SmtpConfig } from "./config.js";
import { PublicError } from "./errors.js";
import { outbound } from "./proxy.js";
import {
  mailConcurrency,
  mimeContent,
  MailFailure,
  type OutgoingMail,
  withMailTimeout,
} from "./mail-transport.js";

function smtpProblem(info: Partial<NodemailerError>) {
  if (info.code === "EPROXY") return "SMTP 代理连接失败，请检查代理网关和目标端口权限。";
  if (info.code === "EAUTH") return "SMTP 身份验证失败，请检查 SMTP 登录名、授权码及服务商权限。";
  if (info.code === "ETLS") return "SMTP TLS 验证失败，请检查证书与端口模式。";
  if (info.code === "ETIMEDOUT") return "SMTP 连接超时，请检查地址和端口。";
  return "SMTP 连接或投递失败，请检查主机、TLS 及凭据。";
}

function recipientError(errors: NodemailerError[] | undefined, address: string) {
  return errors?.find((error) => error.recipient?.toLowerCase() === address.toLowerCase());
}

function rejection(code: number | undefined, copy?: "accepted" | "rejected") {
  if (code && Number.isInteger(code) && code >= 400 && code < 600) {
    return new MailFailure(code < 500 ? "temporary" : "rejected", "SMTP 服务器返回 " + code + "。", {
      copy,
    });
  }
  return new MailFailure("rejected", "SMTP 未接受 Dot 收件人。");
}

function smtpFailure(error: unknown, message: OutgoingMail) {
  const info = (error ?? {}) as Partial<NodemailerError>;
  // Nodemailer can report the Bcc's 4xx as the overall code even if Dot got 550.
  if (info.command === "RCPT TO" && message.bcc) {
    const dot = recipientError(info.rejectedErrors, message.to);
    const bcc = recipientError(info.rejectedErrors, message.bcc);
    return rejection(dot?.responseCode, (bcc?.responseCode ?? 0) >= 500 ? "rejected" : undefined);
  }
  const code = info.responseCode;
  if (code && Number.isInteger(code) && code >= 400 && code < 600) return rejection(code);
  // CONN alone is also reported on a socket loss *after* DATA. Only retry a
  // connection error when there is evidence that setup had not yet finished.
  if (
    info.code === "EPROXY" ||
    info.originalCode === "EAI_AGAIN" ||
    (info.syscall === "connect" &&
      ["ECONNREFUSED", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH"].includes(info.originalCode ?? "")) ||
    (info.code === "ETIMEDOUT" &&
      ["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"].includes(info.timeoutType ?? ""))
  )
    return new MailFailure("temporary", smtpProblem(info));
  if (["EAUTH", "ETLS", "EDNS", "EENVELOPE", "ECONFIG"].includes(info.code ?? ""))
    return new MailFailure("rejected", smtpProblem(info));
  return new MailFailure("unknown", "SMTP 发件结果未知，请先检查服务商记录。");
}

export function smtpTransport(ctx: Context, config: SmtpConfig) {
  const stop = new AbortController();
  const client = createTransport({
    pool: true,
    maxConnections: mailConcurrency,
    maxMessages: 50,
    maxRequeues: 0,
    proxy: outbound().forTls(config.host, config.port),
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
      try {
        await client.verify();
      } catch (error) {
        throw new PublicError(smtpProblem((error ?? {}) as Partial<NodemailerError>));
      }
    },
    async send(message: OutgoingMail, submitting?: () => void) {
      submitting?.();
      const info = await withMailTimeout(stop.signal, 60_000, (signal) => {
        const { from, to, bcc, subject, headers } = message;
        return client.sendMail({ from, to, bcc, subject, headers, ...mimeContent(message), signal });
      }).catch((error) => {
        throw smtpFailure(error, message);
      });
      const accepted = info.accepted.map((address) => address.toLowerCase());
      const copied = message.bcc && accepted.includes(message.bcc.toLowerCase());
      if (!accepted.includes(message.to.toLowerCase())) {
        const dot = recipientError(info.rejectedErrors, message.to);
        throw rejection(dot?.responseCode, copied ? "accepted" : undefined);
      }
      return { copyFailed: !!message.bcc && !copied };
    },
    close() {
      stop.abort();
      client.close({ force: true });
    },
  };
}
