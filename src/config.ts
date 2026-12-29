import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { setting } from "./credentials.js";
import { PublicError } from "./errors.js";
import { qqId, ruleSchema } from "./snowluma/filters.js";

export const envName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,79}$/);
export const port = z.int().min(1).max(65535);
export const hostName = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i);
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
export const writes = ["send_group_msg", "send_private_msg", "set_msg_emoji_like", "delete_msg"] as const;

const mcpSchema = z.strictObject({
  transport: z.enum(["stdio", "http"]).default("stdio"),
  port: port.default(8787),
  bearerEnv: envName.default("IMDOT_MCP_TOKEN"),
});
const qqSchema = z.strictObject({
  url: wsUrl,
  selfId: qqId.optional(),
  tokenEnv: envName.optional(),
  tokenFile: z.string().max(4096).refine(isAbsolute).optional(),
  timeoutMs: z.int().min(500).max(60_000).default(10_000),
  writes: z.array(z.enum(writes)).max(writes.length).default([]),
  events: z.boolean().default(true),
  callbackHosts: z.array(hostName).min(1).max(32).optional(),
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
const emailSchema = z.union([smtpSchema, microsoftSchema]);
export type MicrosoftConfig = z.infer<typeof microsoftSchema>;
export type SmtpConfig = z.infer<typeof smtpSchema>;

export const configSchema = z
  .strictObject({
    version: z.literal(1),
    mcp: mcpSchema.prefault({}),
    snowluma: qqSchema.optional(),
    mandatory: z
      .strictObject({
        rules: z.array(ruleSchema).min(1).max(128),
        email: emailSchema,
      })
      .optional(),
  })
  .superRefine(({ snowluma, mandatory, mcp }, ctx) => {
    if (mandatory && !snowluma)
      ctx.addIssue({ code: "custom", path: ["mandatory"], message: "需要配置 SnowLuma" });
    if (mandatory && mandatory.email.owner.toLowerCase() === mandatory.email.dot.toLowerCase()) {
      ctx.addIssue({ code: "custom", path: ["mandatory", "email", "dot"], message: "收件人应为 Dot" });
    }
    if (snowluma && !snowluma.selfId && (snowluma.events || snowluma.writes.length || mandatory)) {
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
      mandatory?.email.provider === "smtp" ? mandatory.email.passwordEnv : undefined,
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

export function parseConfig(value: unknown): Config {
  const result = configSchema.safeParse(value);
  if (!result.success) {
    const problems = result.error.issues.map(
      (i) =>
        (i.path.join(".") || "配置根节点") +
        " (" +
        (i.code === "custom" && i.message !== "Invalid input" ? i.message : i.code) +
        ")",
    );
    throw new PublicError("配置有误，请检查 " + problems.join("、") + "。详见 docs/setup.md。");
  }
  return result.data;
}

export function loadConfig(filename: string) {
  const file = resolve(filename);
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new PublicError("无法读取配置或 JSON 无效，请检查 --config 路径，或先运行 init。");
  }
  const config = parseConfig(data);
  const dir = resolve(dirname(file), ".imdot");
  const socket = resolve(dir, "daemon.sock");
  // Prevent a front end with a different account or permission set using a stale daemon.
  // Changing just the HTTP port or MCP transport must not force a QQ reconnect.
  const { version, snowluma, mandatory } = config;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ version, snowluma, mandatory }))
    .digest("hex");
  return { config, file, dir, socket, fingerprint };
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
