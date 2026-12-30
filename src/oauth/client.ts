import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Context } from "../config.js";
import { commit } from "../credentials.js";
import { PublicError } from "../errors.js";
import { prepareDir } from "../ipc.js";

export const clientId = "https://chatgpt.com/oauth/client.json";
export const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const callback = z.union([
  z.literal(redirect),
  z.string().regex(/^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,200}$/),
]);
const record = z.strictObject({
  client_id: z.string().regex(/^imdot_[\w-]{22}$/),
  client_secret: z.string().regex(/^[\w-]{43}$/),
  redirect_uri: callback,
  resource: z.string(),
});
export type RegisteredClient = z.infer<typeof record>;
const pathFor = (ctx: Context) => join(ctx.dir, "chatgpt-client.json");

function read(ctx: Context) {
  const path = pathFor(ctx);
  try {
    const dir = lstatSync(ctx.dir, { throwIfNoEntry: false });
    if (!dir) return;
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077) throw new Error();
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        stat.mode & 0o077 ||
        stat.size > 4096
      )
        throw new Error();
      const raw = readFileSync(fd, "utf8");
      return { raw, client: record.parse(JSON.parse(raw)) };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new PublicError("无法加载 .imdot/chatgpt-client.json，请检查内容、所有者及 0600 权限。");
  }
}

export function registered(ctx: Context) {
  const origin = ctx.config.mcp.publicOrigin;
  if (!origin) return;
  const row = read(ctx);
  if (row?.client.resource === origin + "/mcp") return row.client;
}

// Only the local owner can provision a confidential client. No secret is
// returned over HTTP, embedded in a plugin, or emitted to the terminal.
export function provision(ctx: Context, uri?: string, rotate = false) {
  const origin = ctx.config.mcp.publicOrigin;
  if (!origin) throw new PublicError("请先配置 ChatGPT 远程 OAuth 的 mcp.publicOrigin。");
  if (uri !== undefined && !callback.safeParse(uri).success)
    throw new PublicError("请提供 ChatGPT 管理页面显示的完整 HTTPS 回调地址。");
  prepareDir(ctx);
  const row = read(ctx);
  const resource = origin + "/mcp";
  if (row && row.client.resource !== resource && !rotate)
    throw new PublicError("已有客户端属于其他域名。确认要替换后可使用 oauth-client --rotate。");
  const previous = rotate ? undefined : row?.client;
  const client: RegisteredClient = {
    client_id: previous?.client_id ?? "imdot_" + randomBytes(16).toString("base64url"),
    client_secret: previous?.client_secret ?? randomBytes(32).toString("base64url"),
    redirect_uri: uri ?? previous?.redirect_uri ?? redirect,
    resource,
  };
  const path = pathFor(ctx);
  if (!previous || client.redirect_uri !== previous.redirect_uri)
    commit([{ path, before: row?.raw, after: JSON.stringify(client, null, 2) + "\n" }]);
  console.log("用户自定义 OAuth 客户端 · " + resource);
  console.log("客户端 ID  " + client.client_id);
  console.log("客户端密钥请在本机打开 " + path + " 查看 client_secret。请勿粘贴到聊天中。");
  console.log("回调地址  " + client.redirect_uri);
  console.log("令牌认证  client_secret_basic 或 client_secret_post");
  console.log("基础授权范围  imdot（默认长期有效，直到撤销）");
  if (rotate) console.log("已更换客户端凭据。若需撤销已签发的授权，请运行 imdot revoke。");
}

export function authenticateClient(
  header: string | undefined,
  p: Record<string, string>,
  client?: RegisteredClient,
) {
  if (Object.hasOwn(p, "client_assertion") || Object.hasOwn(p, "client_assertion_type")) return;
  if (header === undefined && p.client_id === clientId && !Object.hasOwn(p, "client_secret")) return clientId;
  if (!client) return;
  let id = p.client_id,
    secret = p.client_secret;
  if (header !== undefined) {
    const match = /^Basic ([a-zA-Z0-9+/]+={0,2})$/i.exec(header);
    if (!match || Object.hasOwn(p, "client_secret")) return;
    const encoded = Buffer.from(match[1]!, "base64");
    if (encoded.toString("base64") !== match[1]) return;
    // Generated IDs and secrets contain only URI-unreserved characters.
    const parts = encoded.toString("utf8").split(":");
    if (parts.length !== 2 || (id !== undefined && id !== parts[0])) return;
    [id, secret] = parts;
  }
  if (id !== client.client_id || !secret || !/^[\w-]{43}$/.test(secret)) return;
  if (timingSafeEqual(Buffer.from(secret), Buffer.from(client.client_secret))) return id;
}
