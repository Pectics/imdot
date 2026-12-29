import { z } from "zod";

export const envName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,79}$/);
export const port = z.int().min(1).max(65535);
export const hostName = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i);

export const callbackHosts = z
  .array(hostName)
  .min(1)
  .max(32)
  .optional()
  .describe("可选的 HTTPS 回调主机白名单，按完整主机名匹配");
