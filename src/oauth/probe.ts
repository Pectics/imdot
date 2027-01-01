import { OAuthMetadataSchema, OAuthProtectedResourceMetadataSchema } from "@modelcontextprotocol/core";
import { z } from "zod";
import type { Context } from "../config.js";
import { PublicError } from "../errors.js";
import { clientId, redirect, registered } from "./client.js";
import { readDocument } from "./document.js";

export type ClientMode = "auto" | "cimd" | "provided";

// fetch wraps network failures. Keep error text, addresses and certificates
// private, including when the failing peer is a configured proxy.
function networkHint(error: unknown) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  if (!(cause instanceof Error)) return;
  const code = (cause as NodeJS.ErrnoException).code ?? "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN")
    return "DNS 解析失败。检查本机系统解析、代理主机与公网 DNS。";
  if (
    /^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_)/.test(code)
  )
    return "TLS 校验或握手失败。核对系统 DNS、站点和 HTTPS 代理的证书链、主机名与系统时间。";
  if (code === "ECONNREFUSED") return "连接被拒绝。检查公网 HTTPS 监听端口和出站代理。";
  if (cause.name === "TimeoutError" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT")
    return "请求超时。检查防火墙、代理选路与上游响应时间。";
}

// CIMD must work even with an unreadable backup. Only expose public fields
// of a matching registration to the exporter and the diagnostic requests.
export function selectCustomClient(ctx: Context, mode: ClientMode) {
  if (mode === "cimd") return;
  const client = registered(ctx);
  if (client) return { client_id: client.client_id, redirect_uri: client.redirect_uri };
  if (mode === "provided")
    throw new PublicError(
      "未找到与当前 mcp.publicOrigin 匹配的自定义 OAuth 客户端，请先运行 imdot oauth-client。",
    );
}

// Exercise the public reverse proxy from this host. No private credentials,
// client account, authorization code, real grant or platform call is needed.
export async function probePublic(ctx: Context, mode: ClientMode = "auto") {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
    throw new PublicError("ChatGPT OAuth 需要启用 TLS 证书校验。");
  const origin = ctx.config.mcp.publicOrigin;
  if (!origin) throw new PublicError("请先在 setup 中选择 ChatGPT 远程 OAuth 并设置公网 HTTPS 域名。");
  const custom = selectCustomClient(ctx, mode);
  const { client_id, redirect_uri } = custom ?? { client_id: clientId, redirect_uri: redirect };
  const { randomId } = await import("./store.js");
  const resource = origin + "/mcp";
  const metadata = origin + "/.well-known/oauth-protected-resource/mcp";
  console.log("公网 OAuth · 从本机访问公开域名。ChatGPT 的入站可达性仍需从客户端发起请求核对。");
  let stage = "公网 HTTPS 与 /mcp";
  const request = async (url: string, options: RequestInit = {}) => {
    const response = await fetch(url, {
      ...options,
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 525 && response.headers.get("server")?.toLowerCase() === "cloudflare") {
      void response.body?.cancel().catch(() => {});
      throw new PublicError(
        stage + "检查收到 Cloudflare HTTP 525。请检查 Cloudflare 到源站的 TLS 握手及代理日志，再重新检查。",
      );
    }
    if ([502, 503, 504].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      throw new PublicError(
        stage +
          "检查收到 HTTP " +
          response.status +
          "。请确认 imdot HTTP 前端已启动并保持运行，反向代理能连接 127.0.0.1:" +
          ctx.config.mcp.port +
          "。服务恢复后在 ChatGPT 重新发现 OAuth 设置。",
      );
    }
    return response;
  };
  try {
    const res = await request(resource, {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    void res.body?.cancel().catch(() => {});
    const challenge = res.headers.get("www-authenticate");
    if (
      res.status !== 401 ||
      !challenge?.startsWith("Bearer ") ||
      !challenge.includes('resource_metadata="' + metadata + '"')
    )
      throw new PublicError(
        "公网 /mcp 没有返回预期的 OAuth 挑战（HTTP " +
          res.status +
          "）。请检查认证、Host、路径和代理响应头。",
      );
    console.log("✓ 公网 /mcp · 未授权请求返回 HTTP 401 和 OAuth 发现地址");
    stage = "受保护资源元数据";
    const info = OAuthProtectedResourceMetadataSchema.parse(await readDocument(await request(metadata)));
    if (info.resource !== resource || info.authorization_servers?.[0] !== origin) throw new Error();
    stage = "OAuth 发现文档";
    const doc = OAuthMetadataSchema.parse(
      await readDocument(await request(origin + "/.well-known/oauth-authorization-server")),
    );
    if (
      !info.scopes_supported?.includes("imdot") ||
      !doc.scopes_supported?.includes("imdot") ||
      !doc.scopes_supported?.includes("offline_access") ||
      !doc.grant_types_supported?.includes("refresh_token")
    )
      throw new PublicError(
        "发现文档缺少 imdot、offline_access 或 refresh_token，请核对部署版本和代理缓存。",
      );
    if (
      !custom &&
      (doc.client_id_metadata_document_supported !== true ||
        doc.authorization_response_iss_parameter_supported !== true ||
        !doc.token_endpoint_auth_methods_supported?.includes("none"))
    )
      throw new PublicError(
        "公网授权服务器没有声明完整的 ChatGPT CIMD 支持，请核对服务版本、代理和 OAuth 发现文档。",
      );
    if (
      doc.issuer !== origin ||
      doc.authorization_endpoint !== origin + "/oauth/authorize" ||
      doc.token_endpoint !== origin + "/oauth/token" ||
      !doc.code_challenge_methods_supported?.includes("S256") ||
      !doc.response_types_supported.includes("code") ||
      !doc.grant_types_supported.includes("authorization_code") ||
      (custom &&
        !["client_secret_basic", "client_secret_post"].every((method) =>
          doc.token_endpoint_auth_methods_supported?.includes(method),
        ))
    )
      throw new Error();
    console.log(
      "✓ OAuth 元数据 HTTP 200 · 授权服务器与资源地址一致，支持 PKCE · " + (custom ? "provided" : "cimd"),
    );
    stage = custom ? "自定义 OAuth 客户端授权页" : "授权页与 ChatGPT 客户端元数据";
    const fields = new URLSearchParams({
      client_id,
      redirect_uri,
      response_type: "code",
      resource,
      scope: "imdot",
      code_challenge_method: "S256",
      code_challenge: randomId(),
      state: randomId(),
    });
    const consent = await request(origin + "/oauth/authorize?" + fields);
    void consent.body?.cancel().catch(() => {});
    if (
      consent.status !== 200 ||
      !consent.headers.get("content-type")?.startsWith("text/html") ||
      !consent.headers.get("set-cookie")?.includes("__Host-imdot-consent=")
    )
      throw new Error();
    stage = "令牌端点";
    const invalid = await request(origin + "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        client_id,
        resource,
        grant_type: "authorization_code",
        redirect_uri,
        code: randomId(),
        code_verifier: randomId(),
      }),
    });
    const rejection = z.object({ error: z.string() }).parse(await readDocument(invalid, 400));
    if (rejection.error !== (custom ? "invalid_client" : "invalid_grant")) throw new Error();
    console.log(
      custom
        ? "✓ 自定义 OAuth 授权页可达，令牌端点拒绝缺少密钥的请求。未发送客户端密钥。"
        : "✓ 授权页可达，令牌端点拒绝无效授权码。未连接账号、创建授权或订阅。",
    );
  } catch (error) {
    if (error instanceof PublicError) throw error;
    const hint = networkHint(error);
    if (hint) throw new PublicError(stage + " · " + hint);
    throw new PublicError(stage + "检查失败。请检查 DNS、TLS、反向代理的路由与响应头及服务出站网络。");
  }
}
