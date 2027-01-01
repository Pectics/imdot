import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { gmailSchema, gmailKeyName } from "./gmail/cache.js";
import { setting } from "./credentials.js";
import { PublicError } from "./errors.js";
import { telegramSchema } from "./telegram/config.js";
import { telegramRuleSchema } from "./telegram/events.js";
import { allReads, allWrites } from "./snowluma/extended/index.js";
import { qqId, ruleSchema } from "./snowluma/filters.js";

import { envName, port, hostName, callbackHosts } from "./config-fields.js";
export { envName, port, hostName };
export const wsUrl = z
  .string()
  .max(1024)
  .refine((value) => {
    if (!/^wss?:\/\//i.test(value) || /[\s\\]/.test(value) || !URL.canParse(value)) return false;
    const url = new URL(value);
    if (url.username || url.password || url.port === "0" || value.includes("?") || value.includes("#"))
      return false;
    return (
      url.protocol === "wss:" ||
      (url.protocol === "ws:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
    );
  });
export { writes } from "./snowluma/actions.js";
export const publicOrigin = z
  .string()
  .max(300)
  .refine((s) => {
    if (!URL.canParse(s) || !/^https:\/\/[^/?#@\\\s]+\/?$/.test(s)) return false;
    const url = new URL(s);
    return (
      url.port !== "0" &&
      hostName.safeParse(url.hostname).success &&
      url.hostname.includes(".") &&
      !/^[0-9.]+$/.test(url.hostname) &&
      !url.hostname.endsWith(".localhost")
    );
  }, "请填写独立的公网 HTTPS 域名，不带路径、查询或凭据。")
  .transform((s) => new URL(s).origin);

const mcpSchema = z.strictObject({
  transport: z.enum(["stdio", "http"]).default("stdio"),
  port: port.default(8787),
  bearerEnv: envName.default("IMDOT_MCP_TOKEN"),
  publicOrigin: publicOrigin.optional().describe("ChatGPT OAuth 专用 HTTPS 源地址，不带 /mcp 路径"),
});
const qqSchema = z.strictObject({
  url: wsUrl.describe("SnowLuma 正向 WS。本机可使用 ws://127.0.0.1，远端使用 wss://，禁止 URL 携带凭据"),
  selfId: qqId.optional().describe("登录 QQ 号。写入、通知及远程配对必须设置"),
  tokenEnv: envName.optional(),
  tokenFile: z
    .string()
    .max(4096)
    .refine(isAbsolute)
    .optional()
    .describe("存放单行 SnowLuma 令牌的绝对路径，不能与 tokenEnv 共用"),
  timeoutMs: z.int().min(500).max(60_000).default(10_000),
  reads: z
    .array(z.enum(allReads))
    .max(allReads.length)
    .optional()
    .describe("公开的 QQ 读取动作。省略时提供原有基础读取工具，扩展读取须显式选择。空数组关闭"),
  writes: z.array(z.enum(allWrites)).max(allWrites.length).default([]),
  writeTargets: z
    .strictObject({
      groups: z.array(qqId).max(1024).default([]),
      users: z.array(qqId).max(1024).default([]),
    })
    .optional(),
  events: z.boolean().default(true),
  callbackHosts,
});
const mailFields = {
  owner: z.email(),
  dot: z.email(),
  includeText: z.boolean().default(false),
};
const smtpSchema = z.strictObject({
  ...mailFields,
  provider: z.literal("smtp").default("smtp"),
  host: hostName,
  port,
  tls: z.enum(["implicit", "starttls"]),
  username: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\r\n]+$/)
    .optional(),
  passwordEnv: envName.default("IMDOT_SMTP_PASSWORD"),
  sentCopy: z.enum(["provider", "bcc-owner"]).default("provider"),
});
const microsoftSchema = z.strictObject({
  ...mailFields,
  provider: z.literal("microsoft"),
  clientId: z.guid(),
  accountId: z.string().min(1).max(512),
  sentCopy: z.literal("provider").default("provider"),
});
// Existing v1 configurations without a provider are SMTP.
const emailSchema = z.union([smtpSchema, microsoftSchema, gmailSchema]);
export const timeZone = z
  .string()
  .min(1)
  .max(80)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("zh-CN", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, "请填写有效时区，例如 Asia/Shanghai 或 UTC");
const notificationPlatforms = z
  .array(z.enum(["snowluma", "telegram"]))
  .min(1)
  .max(2)
  .refine((names) => new Set(names).size === names.length, "通知平台不能重复");
export type MicrosoftConfig = z.infer<typeof microsoftSchema>;
export type SmtpConfig = z.infer<typeof smtpSchema>;

export const configSchema = z
  .strictObject({
    $schema: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe("编辑器使用的 JSON Schema，imdot 不会读取该地址"),
    version: z.literal(1),
    mcp: mcpSchema.prefault({}),
    snowluma: qqSchema.optional(),
    telegram: telegramSchema.optional(),
    notifications: z
      .strictObject({
        platforms: notificationPlatforms.describe(
          "imdot.notification 的来源平台，全部入站会话默认可达，Dot 可设置免打扰",
        ),
        includeText: z.boolean().optional().describe("在通知中心附带正文和名称预览，默认关闭"),
        includeMedia: z.boolean().optional().describe("在自主通知中内嵌图片缩略图和视频封面，默认关闭"),
        timeZone: timeZone.optional().describe("通知中心的显示时区，默认 Asia/Shanghai"),
      })
      .optional(),
    mandatory: z
      .strictObject({
        rules: z
          .array(z.union([ruleSchema, telegramRuleSchema]))
          .min(1)
          .max(128),
        email: emailSchema,
      })
      .optional(),
  })
  .superRefine(({ snowluma, telegram, mandatory, notifications, mcp }, ctx) => {
    if (mcp.publicOrigin && mcp.transport !== "http")
      ctx.addIssue({ code: "custom", path: ["mcp", "publicOrigin"], message: "远程 OAuth 需要 HTTP 传输" });
    if (mcp.publicOrigin && snowluma && !snowluma.selfId)
      ctx.addIssue({ code: "custom", path: ["snowluma", "selfId"], message: "远程 OAuth 必须指定 QQ 号" });
    const usesQQ = mandatory?.rules.some((r) => !("telegram" in r));
    if (usesQQ && !snowluma)
      ctx.addIssue({ code: "custom", path: ["mandatory", "rules"], message: "QQ 规则需要配置 SnowLuma" });
    if (mandatory?.rules.some((r) => "telegram" in r) && !telegram?.polling)
      ctx.addIssue({
        code: "custom",
        path: ["mandatory", "rules"],
        message: "Telegram 规则需要配置机器人并启用 polling",
      });
    if (notifications) {
      if (notifications.platforms.includes("snowluma") && !snowluma?.selfId)
        ctx.addIssue({
          code: "custom",
          path: ["notifications", "platforms"],
          message: "QQ 自主通知需要 snowluma.selfId",
        });
      if (notifications.platforms.includes("telegram") && !telegram?.polling)
        ctx.addIssue({
          code: "custom",
          path: ["notifications", "platforms"],
          message: "Telegram 自主通知需要启用 polling",
        });
    }
    const email = mandatory?.email;
    if (email && email.owner.toLowerCase() === email.dot.toLowerCase()) {
      ctx.addIssue({
        code: "custom",
        path: ["mandatory", "email", "dot"],
        message: "收件人应为 Dot",
      });
    }
    if (snowluma && !snowluma.selfId && (snowluma.events || snowluma.writes.length || usesQQ)) {
      ctx.addIssue({
        code: "custom",
        path: ["snowluma", "selfId"],
        message: "仅无通知的只读模式可省略 QQ 号",
      });
    }
    if (snowluma?.tokenEnv && snowluma.tokenFile) {
      ctx.addIssue({
        code: "custom",
        path: ["snowluma", "tokenEnv"],
        message: "tokenEnv 与 tokenFile 只能选一项",
      });
    }
    const qqEnv = snowluma && !snowluma.tokenFile ? (snowluma.tokenEnv ?? "IMDOT_SNOWLUMA_TOKEN") : undefined;
    const names = [
      mcp.bearerEnv,
      qqEnv,
      telegram?.tokenEnv,
      email?.provider === "smtp" ? email.passwordEnv : undefined,
      gmailKeyName,
      "IMDOT_MICROSOFT_CACHE_KEY",
      "IMDOT_MICROSOFT_CLIENT_ID",
    ].filter(Boolean);
    if (new Set(names).size !== names.length) {
      ctx.addIssue({ code: "custom", path: ["mcp", "bearerEnv"], message: "凭据名称不能重复" });
    }
  });
export type Config = z.infer<typeof configSchema>;
export type SnowLumaConfig = z.infer<typeof qqSchema>;
export type EmailConfig = z.infer<typeof emailSchema>;
export type NotificationPlatform = NonNullable<Config["notifications"]>["platforms"][number];

// Keep the subscription and OAuth scopes independent of owner-only mail rules.
export function notificationScope({ notifications }: Config) {
  if (!notifications) return;
  return {
    platforms: notifications.platforms.toSorted(),
    includeText: notifications.includeText === true,
    includeMedia: notifications.includeMedia === true,
  };
}

export function notificationAccount(config: Config, platform: NotificationPlatform) {
  return platform === "snowluma" ? config.snowluma!.selfId! : config.telegram!.botId;
}

// A notification can include every selected account. An empty intersection
// blocks delivery, an absent list allows any public host.
export function notificationCallbackHosts(config: Config) {
  let hosts: string[] | undefined;
  for (const platform of config.notifications?.platforms ?? []) {
    const allowed = config[platform]?.callbackHosts?.map((host) => host.toLowerCase());
    if (allowed) hosts = hosts?.filter((host) => allowed.includes(host)) ?? allowed;
  }
  return hosts;
}

// Pick the matching native branch for diagnostics without echoing input values,
// arbitrary unknown keys or platform error text.
const issueHints: Partial<Record<z.core.$ZodIssue["code"], string>> = {
  invalid_type: "缺少必填字段或字段类型不符",
  invalid_union: "请核对平台、事件类型、服务商及对应字段",
  invalid_value: "不支持的选项",
  unrecognized_keys: "包含未识别的字段",
  invalid_format: "格式不正确",
  too_small: "数值或长度不足",
  too_big: "数值或长度超出限制",
};
function wrongBranch(issue: z.core.$ZodIssue): boolean {
  if (issue.code === "invalid_value") return issue.path[0] === "provider";
  if (issue.code !== "invalid_union") return false;
  return issue.errors.every((items) => items.some(wrongBranch));
}
function problems(issue: z.core.$ZodIssue, base: PropertyKey[] = []): string[] {
  const path = [...base, ...issue.path];
  if (issue.code === "invalid_union" && issue.errors.length) {
    const possible = issue.errors.filter((items) => !items.some(wrongBranch));
    if (
      possible.length &&
      possible.every((branch) => branch.length === 1 && branch[0]?.code === "invalid_type")
    )
      return problems(possible[0]![0]!, path);
    if (possible.length === 1) return possible[0]!.flatMap((i) => problems(i, path));
  }
  const hint =
    issue.code === "custom" && issue.message !== "Invalid input"
      ? issue.message
      : (issueHints[issue.code] ?? "输入无效");
  return [(path.join(".") || "配置根节点") + " (" + hint + ")"];
}

// Read v1 standalone mail settings only to recover the previous preference
// namespace. The public schema and every saved configuration use the event form.
const previousConfig = z.looseObject({
  notifications: z.looseObject({ email: emailSchema }),
  mandatory: z.undefined().optional(),
});

function readConfig(value: unknown) {
  const prior = previousConfig.safeParse(value).data;
  let recipient: string | undefined;
  if (prior) {
    const { email, ...notifications } = prior.notifications;
    recipient = email.dot;
    value = { ...prior, notifications };
  }
  const result = configSchema.safeParse(value);
  if (!result.success) {
    const list = [...new Set(result.error.issues.flatMap((i) => problems(i)))];
    throw new PublicError(
      "配置有误，请检查 " +
        list.slice(0, 8).join("、") +
        (list.length > 8 ? " 等字段" : "") +
        "。详见 docs/setup.md。",
    );
  }
  const config = result.data;
  recipient ??= config.mandatory?.email.dot;
  const previousOwners: Partial<Record<NotificationPlatform, string>> = {};
  if (recipient && config.notifications) {
    for (const platform of config.notifications.platforms) {
      previousOwners[platform] = createHash("sha256")
        .update(JSON.stringify([platform, notificationAccount(config, platform), recipient.toLowerCase()]))
        .digest("hex");
    }
  }
  return { config, previousOwners };
}

export function parseConfig(value: unknown): Config {
  return readConfig(value).config;
}

export function loadConfig(filename: string) {
  const file = resolve(filename);
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new PublicError("无法读取配置或 JSON 无效，请检查 --config 路径，或先运行 init。");
  }
  const { config, previousOwners } = readConfig(data);
  const dir = resolve(dirname(file), ".imdot");
  const socket = resolve(dir, "daemon.sock");
  // Prevent a front end with a different account or permission set using a stale daemon.
  // Changing just the HTTP port or MCP transport must not force a QQ reconnect.
  const { version, snowluma, telegram, mandatory, mcp } = config;
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        version,
        snowluma,
        telegram,
        mandatory,
        notifications: notificationScope(config),
        publicOrigin: mcp.publicOrigin,
      }),
    )
    .digest("hex");
  return { config, file, dir, socket, fingerprint, previousOwners };
}
export type Context = ReturnType<typeof loadConfig>;

export const bearerPattern = /^[a-zA-Z0-9._~+\/-]{32,512}=*$/;
export const snowTokenPattern = /^[!-~]{1,4096}$/;
export function secret(file: string, name: string, bearer = false): string {
  const value = setting(file, name);
  if (!value || !value.trim() || /[\r\n]/.test(value) || (bearer && !bearerPattern.test(value))) {
    throw new PublicError(
      "请在 setup、.env 或进程环境中设置有效的 " + name + (bearer ? "（至少 32 个随机字符）" : "") + "。",
    );
  }
  return value;
}

export function snowToken(file: string, config: SnowLumaConfig): string {
  let token: string;
  if (config.tokenFile) {
    try {
      token = readFileSync(config.tokenFile, "utf8").trim();
    } catch {
      throw new PublicError("无法读取 snowluma.tokenFile，请检查路径和文件权限。");
    }
  } else token = secret(file, config.tokenEnv ?? "IMDOT_SNOWLUMA_TOKEN");
  if (!snowTokenPattern.test(token)) {
    throw new PublicError("SnowLuma 令牌应为单行可见字符，不含 Bearer 前缀。");
  }
  return token;
}
