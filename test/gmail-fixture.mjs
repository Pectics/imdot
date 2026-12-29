import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commit, updateEnv } from "../dist/credentials.js";
import { authorizeGmail, gmailCache, gmailKeyName, gmailSchema, gmailTransport } from "../dist/gmail.js";

export const clientId = "12345-synthetic.apps.googleusercontent.com";
export const owner = "owner@example.invalid";
export const dot = "dot@example.invalid";
export const config = gmailSchema.parse({ provider: "gmail", clientId, owner, dot });
export const sendScope = "https://www.googleapis.com/auth/gmail.send";
export const code = "private-code/+=-";
export const mail = {
  from: owner,
  to: dot,
  subject: "[imdot] 测试通知",
  text: "外部消息正文预览\n第二行 🚀",
  headers: { "Auto-Submitted": "auto-generated" },
};

export function callback(url, fields = { code }, { path = "/", method = "GET", host, repeat } = {}) {
  const params = new URL(url).searchParams;
  const redirect = new URL(params.get("redirect_uri"));
  assert.equal(redirect.protocol, "http:");
  assert.equal(redirect.hostname, "127.0.0.1");
  assert.match(redirect.port, /^[1-9]\d*$/);
  assert.equal(redirect.pathname, "/");
  const query = new URLSearchParams({ state: params.get("state"), ...fields });
  if (repeat) query.append(repeat, query.get(repeat));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: Number(redirect.port),
        path: path + "?" + query,
        headers: { Host: host ?? redirect.host },
        method,
        agent: false,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

export function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "gmail-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.property(process, "env", {});
  const dir = join(root, ".imdot");
  const file = join(root, "imdot.json");
  const ctx = { file, dir, socket: join(dir, "daemon.sock") };
  const path = join(root, "private-client.json");
  const installed = {
    client_id: clientId,
    client_secret: "private-client-secret",
    auth_uri: "https://untrusted.example.invalid/auth",
    token_uri: "https://untrusted.example.invalid/token",
    redirect_uris: ["https://untrusted.example.invalid/redirect"],
  };
  writeFileSync(path, JSON.stringify({ installed }), { mode: 0o600 });
  const state = {
    ctx,
    path,
    installed,
    grants: [],
    identities: [],
    sent: [],
    requests: [],
    token: {
      token_type: "Bearer",
      expires_in: 3600,
      scope: "openid https://www.googleapis.com/auth/userinfo.email " + sendScope,
      refresh_token: "private-refresh",
      id_token: "private-ignored-id-token",
    },
    account: { email: owner, sub: "private-sub", email_verified: true },
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    state.requests.push({ url, ...options });
    if (url === "https://oauth2.googleapis.com/token") {
      state.grants.push(new URLSearchParams(options.body));
      if (state.onToken) return state.onToken(options);
      return Response.json({ ...state.token, access_token: "private-access-" + state.grants.length });
    }
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
      state.identities.push(options);
      if (state.onIdentity) return state.onIdentity(options);
      return Response.json(state.account);
    }
    if (url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
      state.sent.push(options);
      if (state.onSend) return state.onSend(options);
      return Response.json({ id: "private-id" });
    }
    throw new Error("unexpected network request");
  });
  state.login = (launch = callback, signal) => authorizeGmail(path, signal, launch);
  return state;
}

export async function channel(t, { expiring = false } = {}) {
  const state = fixture(t);
  if (expiring) state.token.expires_in = 1;
  const login = await state.login();
  state.token.expires_in = 3600;
  const key = randomBytes(32).toString("base64url");
  const { ctx } = state;
  const update = gmailCache(ctx, config, login.cache, key);
  commit([
    update,
    updateEnv(ctx.file, undefined, new Map([[gmailKeyName, key]])),
    { path: ctx.file, after: JSON.stringify(config) },
  ]);
  const transport = gmailTransport(ctx, config);
  t.after(() => transport.close());
  return Object.assign(state, { transport, login, key, update });
}

export function failure(kind, pattern, retryAfterMs) {
  return (error) => {
    assert.equal(error.kind, kind);
    assert.match(error.message, pattern);
    if (retryAfterMs !== undefined) assert.equal(error.details.retryAfterMs, retryAfterMs);
    assert.doesNotMatch(error.message + JSON.stringify(error), /private-|example\.invalid|\.enc|Bearer/);
    return true;
  };
}
