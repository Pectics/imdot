import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { Context } from "../config.js";
import { commit, readLocal, setting, type Update } from "../credentials.js";
import { prepareDir } from "../ipc.js";
import { MailFailure } from "../mail-transport.js";

export const gmailKeyName = "IMDOT_GMAIL_CACHE_KEY";
export const clientId = z
  .string()
  .max(255)
  .regex(/^[\w-]+\.apps\.googleusercontent\.com$/);
export const gmailSchema = z.strictObject({
  provider: z.literal("gmail"),
  clientId,
  owner: z.email(),
  dot: z.email(),
  includeText: z.boolean().default(false),
  sentCopy: z.literal("provider").default("provider"),
});
export type GmailConfig = z.infer<typeof gmailSchema>;
type Identity = Pick<GmailConfig, "clientId" | "owner">;
type Storage = Pick<Context, "dir" | "socket">;
export type GmailLogin = Identity & { provider: "gmail"; cache: string };

export const secretField = z
  .string()
  .max(8192)
  .regex(/^[!-~]+$/);
const grant = z.strictObject({
  clientId,
  owner: z.email(),
  subject: z.string().min(1).max(255),
  clientSecret: secretField,
  refreshToken: secretField,
  accessToken: secretField,
  expiresAt: z.int().nonnegative(),
});
export type Grant = z.infer<typeof grant>;
export const reauthorize = () =>
  new MailFailure("rejected", "Gmail 授权已失效或缓存不可用，请重新运行 setup 授权。");

function parseGrant(data: string, identity: Identity) {
  try {
    const parsed = grant.parse(JSON.parse(data));
    if (parsed.clientId === identity.clientId && parsed.owner === identity.owner) return parsed;
  } catch {
    // JSON 和校验错误可能包含凭据。
  }
  throw reauthorize();
}

// 路径区分账号，GCM 附加数据防止把同一密钥下的另一份缓存改名后使用。
function location(ctx: Storage, { clientId, owner }: Identity) {
  prepareDir(ctx);
  const aad = Buffer.from(JSON.stringify(["gmail", 1, clientId, owner]));
  const id = createHash("sha256").update(aad).digest("hex");
  return { path: join(ctx.dir, "gmail-" + id + ".enc"), aad };
}

function cacheKey(key?: string) {
  if (!key || !/^[\w-]{43}$/.test(key)) throw reauthorize();
  return Buffer.from(key, "base64url");
}

export function gmailCache(ctx: Storage, identity: Identity, cache: string, key: string): Update {
  const data = parseGrant(cache, identity);
  const { path, aad } = location(ctx, identity);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cacheKey(key), iv);
  cipher.setAAD(aad);
  const content = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
  const after = Buffer.concat([iv, cipher.getAuthTag(), content]).toString("base64");
  return { path, before: readLocal(path), after };
}

export function readGrant(ctx: Context, identity: Identity) {
  const key = setting(ctx.file, gmailKeyName);
  const { path, aad } = location(ctx, identity);
  const before = readLocal(path);
  if (!key || !before) throw reauthorize();
  let data: Grant;
  try {
    const bytes = Buffer.from(before, "base64");
    if (bytes.toString("base64") !== before) throw reauthorize();
    const decipher = createDecipheriv("aes-256-gcm", cacheKey(key), bytes.subarray(0, 12));
    decipher.setAAD(aad);
    decipher.setAuthTag(bytes.subarray(12, 28));
    const text = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
    data = parseGrant(text, identity);
  } catch {
    throw reauthorize();
  }
  return {
    data,
    save(next: Grant) {
      const update = gmailCache(ctx, identity, JSON.stringify(next), key);
      // 刷新期间 setup 可能重新授权。旧请求既不能覆盖新缓存，也不继续用旧授权发信。
      if (update.before !== before) throw reauthorize();
      commit([update]);
    },
  };
}
