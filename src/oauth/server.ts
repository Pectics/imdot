import type { IncomingMessage, ServerResponse } from "node:http";
import {
  OAuthClientInformationFullSchema,
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
} from "@modelcontextprotocol/core";
import { z } from "zod";
import type { Context } from "../config.js";
import { readText } from "../ipc.js";
import { log, PublicError } from "../errors.js";
import { Grants, randomId, type GrantDuration } from "./store.js";
import { consent } from "./page.js";
import { readDocument } from "./document.js";

import { clientId, redirect, registered, authenticateClient } from "./client.js";
export { clientId, redirect };
// Only fetch the pinned CIMD. A locally registered client needs no outbound request.
const clientDocument = OAuthClientInformationFullSchema.extend({
  client_id: z.literal(clientId),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});

export async function checkClient() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
    throw new PublicError("ChatGPT OAuth 需要启用 TLS 证书校验。");
  try {
    const res = await fetch(clientId, {
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { Accept: "application/json" },
    });
    const doc = clientDocument.parse(await readDocument(res));
    const methods = doc.token_endpoint_auth_methods_supported ?? [doc.token_endpoint_auth_method];
    if (
      !methods.includes("none") ||
      !doc.redirect_uris.includes(redirect) ||
      (doc.grant_types && !doc.grant_types.includes("authorization_code")) ||
      (doc.response_types && !doc.response_types.includes("code"))
    )
      throw new Error();
  } catch {
    throw new PublicError("无法验证 ChatGPT 客户端元数据，请检查到 chatgpt.com 的 HTTPS 连接及回调设置。");
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function parameters(text: string) {
  const params = new URLSearchParams(text);
  if (params.size !== new Set(params.keys()).size) return;
  return Object.fromEntries(params);
}

const scopes = ["imdot", "offline_access"];
function validScope(scope: string | undefined) {
  if (!scope) return true;
  const requested = scope.split(" ");
  return requested.includes("imdot") && requested.every((value) => scopes.includes(value));
}
const binding = (id: string, callback: string) => (id ? JSON.stringify([id, callback]) : "");
type Flow = {
  client: string;
  callback: string;
  offline: boolean;
  state: string;
  challenge: string;
  expires: number;
  cookie: string;
};
const codeFormat = /^[\w-]{43}$/;
const verifierFormat = /^[A-Za-z0-9._~-]{43,128}$/;
const cookieName = "__Host-imdot-consent";

export class ChatGptAuth {
  readonly grants: Grants;
  readonly challenge: string;
  private readonly origin: string;
  private readonly resource: string;
  private readonly flows = new Map<string, Flow>();
  private checkedUntil = 0;
  private checking?: Promise<void>;
  private registrationProblem = false;
  private windowStart = 0;
  private requests = 0;

  constructor(private readonly ctx: Context) {
    this.grants = new Grants(ctx);
    this.origin = ctx.config.mcp.publicOrigin!;
    this.resource = this.origin + "/mcp";
    this.challenge =
      'Bearer resource_metadata="' +
      this.origin +
      '/.well-known/oauth-protected-resource/mcp", scope="imdot"';
  }

  // Loading a backup registration must not be a dependency of the public
  // ChatGPT client. Fail closed for the confidential client only, including
  // any pending consent flow, and pick up a repaired file without a restart.
  private customClient() {
    try {
      const client = registered(this.ctx);
      this.registrationProblem = false;
      return client;
    } catch (error) {
      if (!(error instanceof PublicError)) throw error;
      if (!this.registrationProblem) log("已停用自定义 OAuth 客户端。" + error.message);
      this.registrationProblem = true;
      return undefined;
    }
  }

  private async verifyClient() {
    if (this.checkedUntil > Date.now()) return;
    this.checking ??= checkClient()
      .then(() => {
        this.checkedUntil = Date.now() + 15 * 60_000;
      })
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  private result(
    res: ServerResponse,
    callback: string,
    state: string,
    outcome: { error: string } | { code: string },
  ) {
    const target = new URL(callback);
    target.search = new URLSearchParams({ ...outcome, state, iss: this.origin }).toString();
    res.writeHead(303, { Location: target.href });
    res.end();
  }

  private page(res: ServerResponse, flow: Flow, retry = false, duration: GrantDuration = "permanent") {
    const nonce = randomId();
    this.flows.set(nonce, flow);
    res.setHeader(
      "Set-Cookie",
      cookieName + "=" + flow.cookie + "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=600",
    );
    res.writeHead(retry ? 400 : 200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://chatgpt.com",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
    });
    res.end(consent(nonce, retry, flow.offline, duration, !!this.ctx.config.notifications));
  }

  private async authorize(res: ServerResponse, query: string) {
    const p = parameters(query);
    if (!p || !p.client_id || !p.state || p.state.length > 2048 || Object.hasOwn(p, "client_secret"))
      return json(res, 400, { error: "invalid_request" });
    const custom = p.client_id === clientId ? undefined : this.customClient();
    const callback = custom?.redirect_uri ?? redirect;
    if (p.client_id !== (custom?.client_id ?? clientId) || p.redirect_uri !== callback)
      return json(res, 400, { error: "invalid_request" });
    if (
      p.response_type !== "code" ||
      p.code_challenge_method !== "S256" ||
      !p.code_challenge ||
      !codeFormat.test(p.code_challenge) ||
      (p.response_mode && p.response_mode !== "query")
    )
      return this.result(res, callback, p.state, { error: "invalid_request" });
    if (!validScope(p.scope)) return this.result(res, callback, p.state, { error: "invalid_scope" });
    if (p.resource !== this.resource) return this.result(res, callback, p.state, { error: "invalid_target" });
    try {
      if (!custom) await this.verifyClient();
    } catch {
      return this.result(res, callback, p.state, { error: "temporarily_unavailable" });
    }
    const now = Date.now();
    for (const [nonce, flow] of this.flows) if (flow.expires <= now) this.flows.delete(nonce);
    if (this.flows.size >= 128) return json(res, 429, { error: "temporarily_unavailable" });
    this.page(res, {
      client: custom?.client_id ?? "",
      callback,
      state: p.state,
      offline: !!p.scope?.includes("offline_access"),
      challenge: p.code_challenge,
      cookie: randomId(),
      expires: now + 600_000,
    });
  }

  private approve(req: IncomingMessage, res: ServerResponse, p: Record<string, string>) {
    const flow = p.nonce && this.flows.get(p.nonce);
    if (
      !flow ||
      flow.expires <= Date.now() ||
      req.headers.origin !== this.origin ||
      !req.headers.cookie?.split(/;\s*/).includes(cookieName + "=" + flow.cookie)
    )
      return json(res, 403, { error: "invalid_request" });
    this.flows.delete(p.nonce!);
    if (p.decision !== "allow")
      return this.result(res, flow.callback, flow.state, { error: "access_denied" });
    if (flow.client) {
      const current = this.customClient();
      if (current?.client_id !== flow.client || current.redirect_uri !== flow.callback)
        return json(res, 400, { error: "invalid_client" });
    }
    const duration = p.duration || "permanent";
    if (duration !== "permanent" && duration !== "short" && !(flow.offline && duration === "rotate"))
      return json(res, 400, { error: "invalid_request" });
    const code = this.grants.approve(
      p.pair?.trim() ?? "",
      flow.challenge,
      duration,
      binding(flow.client, flow.callback),
    );
    if (!code) return this.page(res, flow, true, duration);
    res.setHeader("Set-Cookie", cookieName + "=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
    this.result(res, flow.callback, flow.state, { code });
  }

  private token(res: ServerResponse, p: Record<string, string>, client: string, callback: string) {
    if (!validScope(p.scope)) return json(res, 400, { error: "invalid_scope" });
    if (p.resource !== this.resource) return json(res, 400, { error: "invalid_target" });
    let tokens;
    if (p.grant_type === "authorization_code") {
      if (
        p.redirect_uri !== callback ||
        !p.code ||
        !codeFormat.test(p.code) ||
        !p.code_verifier ||
        !verifierFormat.test(p.code_verifier)
      )
        return json(res, 400, { error: "invalid_grant" });
      tokens = this.grants.exchange(p.code, p.code_verifier, client);
    } else if (p.grant_type === "refresh_token") {
      if (!p.refresh_token || !codeFormat.test(p.refresh_token))
        return json(res, 400, { error: "invalid_grant" });
      const scope = !p.scope
        ? undefined
        : p.scope.includes("offline_access")
          ? "imdot offline_access"
          : "imdot";
      tokens = this.grants.refresh(p.refresh_token, scope, client);
    } else return json(res, 400, { error: "unsupported_grant_type" });
    return tokens ? json(res, 200, tokens) : json(res, 400, { error: "invalid_grant" });
  }

  async handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Referrer-Policy", "no-referrer");
    const raw = req.url ?? "";
    const path = raw.split("?", 1)[0]!;
    if (req.method === "GET") {
      if (
        path === "/.well-known/oauth-protected-resource/mcp" ||
        path === "/.well-known/oauth-protected-resource"
      )
        return json(
          res,
          200,
          OAuthProtectedResourceMetadataSchema.parse({
            resource: this.resource,
            resource_name: "imdot",
            authorization_servers: [this.origin],
            scopes_supported: ["imdot"],
            bearer_methods_supported: ["header"],
          }),
        );
      if (path === "/.well-known/oauth-authorization-server") {
        const methods = this.customClient()
          ? ["client_secret_basic", "client_secret_post", "none"]
          : ["none"];
        return json(
          res,
          200,
          OAuthMetadataSchema.parse({
            issuer: this.origin,
            authorization_endpoint: this.origin + "/oauth/authorize",
            token_endpoint: this.origin + "/oauth/token",
            revocation_endpoint: this.origin + "/oauth/revoke",
            authorization_response_iss_parameter_supported: true,
            client_id_metadata_document_supported: true,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            token_endpoint_auth_methods_supported: methods,
            revocation_endpoint_auth_methods_supported: methods,
            code_challenge_methods_supported: ["S256"],
            scopes_supported: scopes,
          }),
        );
      }
    }
    if (!["/oauth/authorize", "/oauth/consent", "/oauth/token", "/oauth/revoke"].includes(path))
      return json(res, 404, { error: "not_found" });
    // Single-owner service. Do not trust forwarded client IPs to set limits.
    if (Date.now() - this.windowStart >= 60_000) {
      this.requests = 0;
      this.windowStart = Date.now();
    }
    if (++this.requests > 120) return json(res, 429, { error: "temporarily_unavailable" });
    if (path === "/oauth/authorize" && req.method === "GET")
      return this.authorize(res, raw.slice(path.length + 1));
    if (req.method !== "POST" || raw !== path || path === "/oauth/authorize")
      return json(res, 405, { error: "invalid_request" });
    if (
      req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded"
    )
      return json(res, 415, { error: "invalid_request" });
    const p = parameters(await readText(req, 16 * 1024));
    if (!p) return json(res, 400, { error: "invalid_request" });
    if (path === "/oauth/consent") return this.approve(req, res, p);
    const custom = p.client_id === clientId ? undefined : this.customClient();
    const id = authenticateClient(req.headers.authorization, p, custom);
    if (!id) {
      if (req.headers.authorization !== undefined) {
        res.setHeader("WWW-Authenticate", 'Basic realm="imdot"');
        return json(res, 401, { error: "invalid_client" });
      }
      return json(res, 400, { error: "invalid_client" });
    }
    const callback = id === clientId ? redirect : custom!.redirect_uri;
    const client = binding(id === clientId ? "" : id, callback);
    if (path === "/oauth/token") return this.token(res, p, client, callback);
    if (!p.token) return json(res, 400, { error: "invalid_request" });
    this.grants.revoke(p.token, client);
    res.writeHead(200);
    res.end();
  }
}
