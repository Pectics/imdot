import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import { hostName, notificationEmail, type EmailConfig, type SmtpConfig } from "./config.js";
import { PublicError, safeError } from "./errors.js";
import { bundledClientId, type Login } from "./microsoft.js";
import { authorizeGmail } from "./gmail.js";
import { toPort, type Questions } from "./prompts.js";
import type { Draft } from "./wizard-draft.js";
import { ownerRules } from "./wizard-rules.js";

function signIn(clientId: string, method: "browser" | "device") {
  const worker = new Worker(new URL("./login-worker.js", import.meta.url), {
    workerData: { clientId, method },
  });
  return new Promise<Login>((resolve, reject) => {
    const cancel = () => reject(new PublicError("已取消本次登录，其他设置已保留。"));
    const timer = setTimeout(cancel, 15 * 60_000);
    process.once("SIGINT", cancel);
    worker.once("message", ({ login, error }) => (login ? resolve(login) : reject(new PublicError(error))));
    worker.once("error", () => reject(new PublicError("无法启动 Microsoft 登录。")));
    worker.once("exit", () => {
      clearTimeout(timer);
      process.off("SIGINT", cancel);
      reject(new PublicError("Microsoft 登录已中断。"));
    });
  }).finally(() => worker.terminate());
}

async function microsoftSetup(q: Questions, draft: Draft, existing?: EmailConfig) {
  const old = existing?.provider === "microsoft" ? existing : undefined;
  let clientId = old?.clientId ?? (draft.value("IMDOT_MICROSOFT_CLIENT_ID")?.trim() || bundledClientId);
  const remote =
    process.env.SSH_CONNECTION ||
    process.env.VSCODE_IPC_HOOK_CLI ||
    (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
  for (;;) {
    const ready = z.guid().safeParse(clientId).success;
    if (!ready)
      console.log("  IMDOT_MICROSOFT_CLIENT_ID 格式无效。请选择 imdot 默认应用或输入自己的应用 ID。");
    const action = await q.choose(
      "Microsoft 登录",
      [
        ...(old ? [{ value: "keep" as const, name: "保留 " + old.owner + " 的授权" }] : []),
        ...(ready
          ? [
              { value: "browser" as const, name: "打开本机浏览器登录" },
              {
                value: "device" as const,
                name: "使用设备码登录",
                description: "可在另一台电脑或手机上登录。",
              },
            ]
          : []),
        ...(clientId !== bundledClientId ? [{ value: "default" as const, name: "使用 imdot 默认应用" }] : []),
        { value: "custom", name: "使用自己的 Microsoft 应用" },
        { value: "back", name: "返回邮箱选择" },
      ],
      old?.clientId === clientId ? "keep" : !ready ? "default" : remote ? "device" : "browser",
    );
    if (action === "back") return;
    if (action === "keep" && old) return old;
    if (action === "default") {
      clientId = bundledClientId;
      continue;
    }
    if (action === "custom") {
      clientId = await q.ask(
        "应用程序（客户端）ID",
        z.union([z.guid(), z.literal("")]),
        "从 Entra 应用注册中复制 GUID，留空返回。",
        "",
      );
      if (!clientId) return;
      continue;
    }
    if (action !== "browser" && action !== "device") continue;
    try {
      console.log("  等待 Microsoft 登录并授权 imdot 发送邮件…（Ctrl+C 返回）");
      const login = await signIn(clientId, action);
      console.log("✓ 已授权 " + login.owner);
      draft.login = login;
      const { clientId: id, owner, accountId, provider } = login;
      return { clientId: id, owner, accountId, provider, sentCopy: "provider" as const };
    } catch (error) {
      console.error("✗ " + safeError(error).message);
    }
  }
}

async function smtpSetup(q: Questions, draft: Draft, old?: SmtpConfig) {
  const host = await q.ask("SMTP 主机名", hostName, "例如 smtp.example.com，无需协议或端口。", old?.host);
  const tls = await q.choose(
    "传输加密",
    [
      { value: "implicit", name: "直接 TLS（通常为 465）" },
      { value: "starttls", name: "STARTTLS（通常为 587）" },
    ],
    old?.tls,
  );
  const smtpPort = await q.ask(
    "SMTP 端口",
    toPort,
    "端口范围 1–65535。",
    tls === old?.tls ? String(old.port) : tls === "implicit" ? "465" : "587",
  );
  const owner = await q.ask("你的发件邮箱", z.email(), "填写 Dot 能识别的所有者邮箱。", old?.owner);
  const username = await q.ask(
    "SMTP 登录名",
    z.string().min(1).max(255),
    "通常为完整邮箱名。",
    old?.owner === owner ? (old.username ?? owner) : owner,
  );
  const passwordEnv = old?.passwordEnv ?? "IMDOT_SMTP_PASSWORD";
  await draft.credential(q, "SMTP 密码或授权码", passwordEnv, /^[^\r\n\0]+$/, "请输入单行密码或授权码。");
  return { provider: "smtp" as const, host, port: smtpPort, tls, owner, username, passwordEnv };
}

async function gmailSetup(q: Questions, draft: Draft, existing?: EmailConfig) {
  if (existing?.provider === "gmail" && (await q.yes("保留 " + existing.owner + " 的 Gmail 授权？", true)))
    return existing;
  console.log("  需要本机浏览器和你自己的 Google 桌面应用。申请步骤见 docs/gmail.md。");
  const path = await q.ask(
    "桌面应用客户端 JSON 文件路径",
    z.string().max(4096),
    "只输入文件路径，请勿粘贴 JSON 或密钥。留空返回。",
    "",
  );
  if (!path) return;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    console.log("  请在本机浏览器中登录 Google 并授权 Gmail 发件。Ctrl+C 可返回。");
    const login = await authorizeGmail(resolve(path), controller.signal);
    draft.login = login;
    console.log("✓ 已授权 " + login.owner);
    return {
      provider: login.provider,
      clientId: login.clientId,
      owner: login.owner,
      sentCopy: "provider" as const,
    };
  } catch (error) {
    console.error("✗ " + safeError(error).message);
    return;
  } finally {
    process.off("SIGINT", cancel);
  }
}

export async function mailboxSetup(q: Questions, draft: Draft): Promise<EmailConfig | undefined> {
  const old = notificationEmail(draft.config);
  for (;;) {
    const provider = await q.choose(
      "发件服务商",
      [
        {
          value: "microsoft",
          name: "Microsoft Outlook / Hotmail / Microsoft 365",
          description: "登录 Microsoft，授权通过 Graph 发信。",
        },
        {
          value: "gmail",
          name: "Gmail · Google OAuth",
          description: "使用自己的桌面应用客户端，通过浏览器授权。",
        },
        { value: "smtp", name: "其他邮箱 · SMTP", description: "输入服务器设置和密码或授权码。" },
        { value: "skip", name: old ? "保留原配置" : "暂不启用邮件" },
      ],
      old?.provider,
    );
    if (provider === "skip") return;
    const sender =
      provider === "microsoft"
        ? await microsoftSetup(q, draft, old)
        : provider === "gmail"
          ? await gmailSetup(q, draft, old)
          : await smtpSetup(q, draft, old?.provider === "smtp" ? old : undefined);
    if (!sender) continue;
    const dot = await q.ask(
      "Dot 收件邮箱",
      z.email().refine((v) => v.toLowerCase() !== sender.owner.toLowerCase()),
      "在 Dot 通信设置中核对收件地址，应与发件人不同。",
      old?.dot,
    );
    const delivery =
      sender.provider !== "smtp"
        ? sender
        : {
            ...sender,
            sentCopy: await q.choose(
              "发件副本",
              [
                { value: "provider", name: "由服务商管理" },
                { value: "bcc-owner", name: "额外密送给自己" },
              ],
              old?.sentCopy,
            ),
          };
    console.log("  开启正文预览后，邮件和发件副本会包含聊天内容片段。关闭后仍会包含来源、时间等信息。");
    const includeText = await q.yes("附带外部消息正文预览？", old?.includeText);
    return { ...delivery, dot, includeText };
  }
}

export async function setupRules(q: Questions, draft: Draft, email: EmailConfig) {
  const config = draft.config;
  const eligible = config.snowluma?.selfId ? config : { ...config, snowluma: undefined };
  draft.setNotifications(email, { rules: await ownerRules(q, eligible) });
}

export async function emailSetup(q: Questions, draft: Draft) {
  const { mandatory, notifications } = draft.config;
  const email = await mailboxSetup(q, draft);
  if (!email) return;
  const keep = mandatory
    ? await q.yes("保留已有的 " + mandatory.rules.length + " 条通知规则？", true)
    : !!notifications;
  if (keep) draft.setNotifications(email);
  else await setupRules(q, draft, email);
}
