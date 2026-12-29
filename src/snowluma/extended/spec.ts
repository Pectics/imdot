import { z } from "zod";
import { messageId, qqId } from "../filters.js";

// Every write must declare how a configured writeTargets policy can be checked.
// Account-wide operations are unavailable under a conversation-only grant.
export type Scope = "group" | "user" | "session" | "message" | "account" | "request" | "forward";
export type Args = Record<string, unknown>;
export type Options = {
  description?: string;
  destructive?: boolean;
  idempotent?: boolean;
  receipt?: z.ZodType;
  // Native parameters are built only after the strict input has been validated.
  prepare?: (args: Args, selfId: number) => Args;
};
export function read<const N extends string>(
  action: N,
  title: string,
  schema: z.ZodObject,
  options: Options = {},
) {
  return { action, title, schema, options, access: "read" as const, scope: undefined };
}
export function write<const N extends string>(
  action: N,
  title: string,
  scope: Scope,
  schema: z.ZodObject,
  options: Options = {},
) {
  return { action, title, schema, options, access: "write" as const, scope };
}

export const groupId = qqId.describe("目标群号");
export const userId = qqId.describe("目标 QQ 号");
export const msgId = messageId.meta({ not: { const: 0 } }).describe("非零 32 位消息 ID，保留负号");
export const text = (max = 4096) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/\S/)
    .refine((v) => v.isWellFormed() && !v.includes("\0"));
export const resource = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^(?![a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)(?!.*\.\.)(?!.*[\\\s\x00-\x1f\x7f]).+$/);
export const count = z.int().min(1).max(100);
export const fileRef = z
  .string()
  .max(384 * 1024)
  .regex(
    /^(?:upload:\/\/[A-Za-z0-9_-]{24,64}|base64:\/\/(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=))$/,
  )
  .describe("来自本次上传的 upload:// 引用，或 base64:// 编码的小文件。不要传入主机路径或下载网址");
export const uploaded = z
  .string()
  .regex(/^upload:\/\/[A-Za-z0-9_-]{24,64}$/)
  .describe("本次运行中 upload_file_stream 返回的 upload:// 引用");
