import { createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { child, configFile, freePort, headers, until } from "./support.mjs";
import { self, peer, group, daemonReady, snowFixture, incoming, status } from "./snowluma.mjs";
import { loadConfig, parseConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { checkClient } from "../dist/oauth/server.js";
import { McpEvents } from "../dist/events/service.js";
import { Grants } from "../dist/oauth/store.js";
import { localTls } from "./tls.mjs";
import { webhook, key, verifySigned } from "./notifications.mjs";

const origin = "https://dot.example.invalid";
const client = "https://chatgpt.com/oauth/client.json";
const callback = "https://chatgpt.com/connector_platform_oauth_redirect";
const resource = origin + "/mcp";
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const request = {
  client_id: client,
  resource,
  redirect_uri: callback,
  response_type: "code",
  code_challenge: challenge,
  code_challenge_method: "S256",
  scope: "imdot offline_access",
  state: "test 🔒 &?#",
};

async function fixture(t, snow, mandatory) {
  const port = await freePort();
  const mcp = { transport: "http", port, publicOrigin: origin };
  const file = configFile(t, { version: 1, mcp, snowluma: snow?.config, mandatory });
  const url = "http://127.0.0.1:" + port;
  const start = async () => {
    const server = child(t, "mcp", file, [], {
      NODE_OPTIONS: "--import=" + new URL("./oauth-client.mjs", import.meta.url).href,
    });
    await until(
      () => server.capture.stderr.includes("MCP 已启动") || server.proc.exitCode !== null,
      "frontend ready",
    );
    assert.equal(server.proc.exitCode, null, server.capture.stderr);
    return server;
  };
  const server = await start();
  const form = (path, data, extra = {}) =>
    fetch(url + "/oauth/" + path, {
      method: "POST",
      body: new URLSearchParams(data),
      headers: extra,
      redirect: "manual",
    });
  const authorize = (overrides = {}) =>
    fetch(url + "/oauth/authorize?" + new URLSearchParams({ ...request, ...overrides }), {
      redirect: "manual",
    });
  const flow = async (res = undefined) => {
    res ??= await authorize();
    assert.ok([200, 400].includes(res.status));
    assert.match(res.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
    const html = await res.text();
    assert.ok(!html.includes(request.state));
    const nonce = html.match(/name="nonce" value="([\w-]{43})"/)[1];
    const cookie = res.headers.get("set-cookie");
    assert.match(cookie, /Secure; HttpOnly; SameSite=Lax/);
    return (pair, decision = "allow", opts = {}, duration = "") =>
      form(
        "consent",
        { nonce, pair, decision, duration },
        { Origin: origin, Cookie: cookie.split(";")[0], ...opts },
      );
  };
  const pair = async () => {
    const result = await child(t, "pair", file).done;
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.match(/ ([a-zA-Z0-9_-]{24})\n/)[1];
  };
  const approve = async (duration = "permanent") => {
    const submit = await flow();
    const value = await pair();
    const response = await submit(value, "allow", {}, duration);
    assert.equal(response.status, 303);
    const location = new URL(response.headers.get("location"));
    assert.equal(location.origin + location.pathname, callback);
    assert.equal(location.searchParams.get("iss"), origin);
    assert.equal(location.searchParams.get("state"), request.state);
    const code = location.searchParams.get("code");
    assert.ok(code);
    return { value, code };
  };
  const exchange = (code, extra = {}) =>
    form("token", {
      grant_type: "authorization_code",
      resource,
      code,
      client_id: client,
      code_verifier: verifier,
      redirect_uri: callback,
      ...extra,
    });
  const refresh = (refresh_token, extra = {}) =>
    form("token", { grant_type: "refresh_token", resource, refresh_token, client_id: client, ...extra });
  const call = (token, method = "tools/list", params = {}) =>
    fetch(url + "/mcp", {
      method: "POST",
      headers: { ...headers, Authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  return { port, url, file, start, server, form, authorize, flow, pair, approve, exchange, refresh, call };
}

test("OAuth discovery, browser consent, single-use code, SDK connection, durable rotation and revocation", async (t) => {
  const snow = await snowFixture(t);
  const { url, file, server, start, form, approve, exchange, refresh, call } = await fixture(t, snow);
  await daemonReady(t, file);
  const unauth = await fetch(url + "/mcp", { headers });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get("www-authenticate"), /error="invalid_token"/);
  const initial = await fetch(url + "/mcp");
  assert.equal(initial.status, 401);
  assert.doesNotMatch(initial.headers.get("www-authenticate"), /error=/);
  assert.match(initial.headers.get("www-authenticate"), /scope="imdot"/);
  assert.ok(
    unauth.headers.get("www-authenticate").includes(origin + "/.well-known/oauth-protected-resource/mcp"),
  );
  for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
    const metadata = await (await fetch(url + path)).json();
    assert.equal(metadata.resource, resource);
    assert.deepEqual(metadata.scopes_supported, ["imdot"]);
    assert.deepEqual(metadata.authorization_servers, [origin]);
  }
  const as = await (await fetch(url + "/.well-known/oauth-authorization-server")).json();
  assert.equal(as.issuer, origin);
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.equal(as.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  const { value, code } = await approve("rotate");
  const result = await exchange(code);
  assert.equal(result.status, 200);
  const tokens = await result.json();
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.scope, "imdot offline_access");
  assert.equal((await exchange(code)).status, 400);
  const sdk = new Client({ name: "imdot-auth-test", version: "1" });
  t.after(() => sdk.close());
  await sdk.connect(
    new StreamableHTTPClientTransport(new URL(url + "/mcp"), {
      requestInit: { headers: { Authorization: "Bearer " + tokens.access_token } },
    }),
  );
  const list = await sdk.listTools();
  assert.ok(list.tools.length > 20);
  assert.ok(list.tools.every((tool) => tool._meta.securitySchemes[0].type === "oauth2"));
  assert.equal(
    (await sdk.callTool({ name: "snowluma_get_login_info", arguments: {} })).structuredContent.data.user_id,
    self,
  );
  const context = loadConfig(file);
  await rpc(context, "tools/call", { name: "snowluma_get_status", arguments: {} });
  const report = await rpc(context, "status");
  assert.equal(report.calls.succeeded, 2);
  assert.deepEqual(report.calls.oauth, { succeeded: 1, failed: 0 });
  assert.deepEqual(report.oauth.clients, { cimd: 1, provided: 0 });
  await sdk.close();
  await server.stop();
  const next = await start();
  assert.equal((await call(tokens.access_token)).status, 200);
  const rotated = await (await refresh(tokens.refresh_token)).json();
  assert.ok((await rpc(context, "status")).oauth.recent.refreshedDefault);
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);
  const stale = await call(tokens.access_token);
  assert.equal(stale.status, 401);
  assert.match(stale.headers.get("www-authenticate"), /error="invalid_token"/);
  assert.equal((await call(rotated.access_token)).status, 200);
  assert.equal((await refresh(tokens.refresh_token)).status, 400);
  assert.equal((await call(rotated.access_token)).status, 401);
  assert.equal((await refresh(rotated.refresh_token)).status, 400);
  const ended = (await rpc(context, "status")).oauth;
  assert.equal(ended.sessions, 0);
  assert.ok(ended.recent.revokedOnReuse);
  assert.equal(ended.recent.revokedByClient, undefined);
  const again = await (await exchange((await approve("rotate")).code)).json();
  assert.equal((await form("revoke", { token: again.access_token, client_id: client })).status, 200);
  assert.equal((await refresh(again.refresh_token)).status, 400);
  const db = join(dirname(file), ".imdot", "authorization.sqlite");
  assert.equal(statSync(db).mode & 0o777, 0o600);
  for (const secret of [
    value,
    code,
    verifier,
    tokens.access_token,
    tokens.refresh_token,
    rotated.access_token,
  ]) {
    assert.ok(!readFileSync(db).includes(secret));
    assert.ok(!JSON.stringify([server.capture, next.capture]).includes(secret));
  }
});

test("MCP 2026 每个 HTTP 请求单独校验 OAuth、版本与工具名，直接调用无需初始化", async (t) => {
  const snow = await snowFixture(t);
  const { url, file, approve, exchange, form } = await fixture(t, snow);
  await daemonReady(t, file);
  const context = loadConfig(file);
  const tokens = await (await exchange((await approve()).code)).json();
  assert.equal(tokens.expires_in, undefined);
  assert.equal(tokens.refresh_token, undefined);
  const name = "snowluma_get_status";
  const version = "2026-07-28";
  const send = async (method, params, extra = {}, revision = version) => {
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": revision,
      "io.modelcontextprotocol/clientInfo": { name: "direct", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const response = await fetch(url + "/mcp", {
      method: "POST",
      headers: {
        ...headers,
        Authorization: "Bearer " + tokens.access_token,
        "Mcp-Method": method,
        "MCP-Protocol-Version": revision,
        ...extra,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 23, method, params: { ...params, _meta } }),
    });
    assert.equal(response.headers.get("mcp-session-id"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { status: response.status, body: await response.json() };
  };
  const call = (overrides) => send("tools/call", { name, arguments: {} }, { "Mcp-Name": name, ...overrides });
  assert.equal((await call({ Authorization: "Bearer invalid" })).status, 401);
  assert.equal((await call({ Origin: "https://example.invalid" })).status, 403);
  for (const extra of [
    { "Mcp-Name": "snowluma_get_login_info" },
    { "Mcp-Method": "tools/list" },
    { "MCP-Protocol-Version": "2025-11-25" },
  ]) {
    const mismatch = await call(extra);
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body.error.code, -32020);
  }
  assert.equal((await rpc(context, "status")).calls.succeeded, 0);
  const first = await call();
  assert.equal(first.status, 200);
  assert.equal(first.body.result.resultType, "complete");
  assert.equal(first.body.result.structuredContent.data.online, true);
  const unknown = await send("server/discover", {}, {}, "2099-12-31");
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.code, -32022);
  assert.ok(unknown.body.error.data.supported.includes(version));
  const discovery = (await send("server/discover", {})).body.result;
  assert.deepEqual(discovery.capabilities.events, {});
  assert.ok(discovery.capabilities.extensions["io.modelcontextprotocol/events"]);
  assert.equal(discovery.cacheScope, "private");
  const listed = (await send("tools/list", {})).body.result;
  assert.equal(listed.ttlMs, 0);
  assert.equal(listed.cacheScope, "private");
  assert.deepEqual(listed.tools.find((item) => item.name === name)._meta.securitySchemes, [
    { type: "oauth2", scopes: ["imdot"] },
  ]);
  const revoked = await form("revoke", { client_id: client, token: tokens.access_token });
  assert.equal(revoked.status, 200);
  assert.equal((await call()).status, 401);
  assert.deepEqual((await rpc(context, "status")).calls.oauth, { succeeded: 1, failed: 0 });
});

test("OAuth rejects mismatched redirect, client, resource, browser, consent replay, bad PKCE and stale pairing codes", async (t) => {
  const { form, authorize, flow, pair, approve, exchange } = await fixture(t);
  for (const input of [
    { client_id: "https://attacker.invalid" },
    { redirect_uri: callback + "?a=1" },
    { state: "" },
  ]) {
    const res = await authorize(input);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("location"), null);
  }
  for (const input of [{ resource: origin }, { scope: "other" }, { code_challenge_method: "plain" }]) {
    const res = await authorize(input);
    const location = new URL(res.headers.get("location"));
    assert.ok(location.searchParams.has("error"));
    assert.equal(location.searchParams.get("iss"), origin);
  }
  const submit = await flow();
  const old = await pair();
  const secret = await pair();
  assert.equal((await submit(secret, "allow", { Cookie: "bad" })).status, 403);
  assert.equal((await submit(secret, "allow", { Origin: "https://attacker.invalid" })).status, 403);
  const expired = await submit(old);
  assert.equal(expired.status, 400);
  const retry = await flow(expired);
  assert.equal((await submit(secret)).status, 403);
  const denied = await retry("", "deny");
  assert.equal(new URL(denied.headers.get("location")).searchParams.get("error"), "access_denied");
  const fresh = await flow();
  assert.equal((await fresh(secret)).status, 303);
  assert.equal((await (await flow())(secret)).status, 400);
  const { code } = await approve();
  for (const extra of [
    { resource: origin },
    { client_id: "other" },
    { redirect_uri: "https://example.invalid" },
    { client_secret: "other" },
  ])
    assert.equal((await exchange(code, extra)).status, 400);
  assert.equal((await exchange(code, { code_verifier: verifier.split("").reverse().join("") })).status, 400);
  assert.equal((await exchange(code)).status, 400);
  assert.equal(
    (
      await form("token", [
        ["client_id", client],
        ["client_id", client],
      ])
    ).status,
    400,
  );
});

test("revoking the owner's OAuth grant stops a live subscription across separate processes", async (t) => {
  const snow = await snowFixture(t);
  const { file, approve, exchange, call } = await fixture(t, snow);
  const cert = localTls(t);
  const hook = await webhook(t, cert.tls);
  await daemonReady(t, file, {
    NODE_OPTIONS: cert.client + " --import=" + new URL("./loopback-hook.mjs", import.meta.url).href,
  });
  const tokens = await (await exchange((await approve()).code)).json();
  assert.equal((await status(t, file)).oauth.permanent, 1);
  const subscribe = await call(tokens.access_token, "events/subscribe", {
    name: "snowluma.group_message",
    arguments: {},
    delivery: { mode: "webhook", url: hook.url, secret: key(3) },
  });
  assert.ok((await subscribe.json()).result.id);
  snow.send(incoming(-1, "first"));
  await until(() => hook.events.length === 1, "first delivery");
  assert.equal((await child(t, "revoke", file).done).code, 0);
  assert.equal((await call(tokens.access_token)).status, 401);
  snow.send(incoming(-2, "after revoke"));
  await until(async () => (await status(t, file)).incoming === 2, "second received");
  const state = await status(t, file);
  assert.equal(state.events.suspended, 1);
  assert.equal(state.events.attempts, 1);
  assert.equal(hook.events.length, 1);
});

test("CIMD 续期和重启保留戳一戳订阅，撤销后仅 Graph 继续投递，重新配对隔离旧签名", async (t) => {
  const { clientId, owner, dot, fixture: microsoft } = await import("./microsoft-fixture.mjs");
  const { authorizeMicrosoft, encryptedCache, cacheKeyName } = await import("../dist/microsoft.js");
  const { commit } = await import("../dist/credentials.js");
  const snow = await snowFixture(t);
  const cert = localTls(t);
  const hook = await webhook(t, cert.tls);
  const output = t.mock.method(console, "log", () => {});
  microsoft(t).expired = false;
  const login = await authorizeMicrosoft(clientId, "device");
  globalThis.fetch.mock.restore();
  output.mock.restore();
  const { file, approve, exchange, call, refresh, form } = await fixture(t, snow, {
    email: { provider: "microsoft", accountId: login.accountId, clientId, owner, dot },
    rules: [{ notice_type: "notify", sub_type: "poke", target_self: true }],
  });
  const ctx = loadConfig(file);
  const cacheKey = randomBytes(32).toString("base64url");
  writeFileSync(join(dirname(file), ".env"), cacheKeyName + "=" + cacheKey, { mode: 0o600 });
  commit([encryptedCache(ctx, login, login.cache, cacheKey)]);
  const env = {
    NODE_OPTIONS: [
      cert.client,
      "--import=" + new URL("./loopback-hook.mjs", import.meta.url).href,
      "--import=" + new URL("./microsoft-hook.mjs", import.meta.url).href,
    ].join(" "),
  };
  const daemon = await daemonReady(t, file, env);
  const state = () => rpc(ctx, "status");
  const link = async () => (await exchange((await approve("rotate")).code)).json();
  const subscribe = async (access, secret) => {
    const res = await call(access, "events/subscribe", {
      name: "snowluma.poke",
      arguments: { target_self: true },
      delivery: { mode: "webhook", url: hook.url, secret },
    });
    const { result } = await res.json();
    assert.ok(result?.id);
    return result.id;
  };
  const poke = (n) =>
    snow.send({
      post_type: "notice",
      notice_type: "notify",
      sub_type: "poke",
      time: 1770000000 + n,
      self_id: self,
      group_id: group,
      user_id: peer,
      target_id: self,
    });
  const delivered = (emails, events) =>
    until(async () => {
      const s = await state();
      return s.mandatory.accepted === emails && s.events.accepted === events && !s.events.pending;
    }, "模拟 Graph 和签名回调");

  const first = await link();
  const list = await (await call(first.access_token, "events/list")).json();
  assert.ok(list.result.events.some((event) => event.name === "snowluma.poke"));
  const id = await subscribe(first.access_token, key(1));
  poke(1);
  await delivered(1, 1);
  verifySigned(hook.events[0], id, key(1));
  const rotated = await (await refresh(first.refresh_token)).json();
  assert.ok(rotated.refresh_token);
  await daemon.stop();
  const restarted = await daemonReady(t, file, env);
  assert.equal((await state()).oauth.refreshes, 1);
  poke(2);
  await delivered(1, 1);
  verifySigned(hook.events[1], id, key(1));

  const revoke = await form("revoke", { client_id: client, token: rotated.refresh_token });
  assert.equal(revoke.status, 200);
  assert.equal((await state()).events.suspended, 1);
  poke(3);
  await delivered(2, 1);
  assert.equal(hook.events.length, 2);
  const next = await link();
  assert.equal(await subscribe(next.access_token, key(2)), id);
  assert.equal(hook.challenges.length, 2);
  poke(4);
  await delivered(3, 2);
  verifySigned(hook.events[2], id, key(2));
  assert.equal(hook.events[2].body.timestamp, new Date(1770000004000).toISOString());
  const logs = JSON.stringify([daemon.capture, restarted.capture, await state()]);
  for (const value of [cacheKey, next.access_token, first.refresh_token, key(2), hook.url, owner, dot])
    assert.ok(!logs.includes(value));
});

test("grant expiry, URL validation, account binding and unsafe authorization store", async (t) => {
  for (const publicOrigin of [
    "http://example.org",
    "https://user@example.org",
    "https://example.org/mcp",
    "https://example.org#x",
    "https://127.0.0.1",
    "https://example.org/?a=b",
  ]) {
    assert.throws(
      () => parseConfig({ version: 1, mcp: { transport: "http", publicOrigin } }),
      /publicOrigin/,
    );
  }
  const cfg = {
    version: 1,
    mcp: { transport: "http", publicOrigin: origin },
    snowluma: { url: "ws://127.0.0.1", selfId: self },
  };
  const file = configFile(t, cfg);
  const db = new Grants(loadConfig(file));
  t.after(() => db.close());
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const pair = db.pair();
  now += 301000;
  assert.equal(db.approve(pair, challenge), undefined);
  const code = db.approve(db.pair(), challenge);
  now += 61000;
  assert.equal(db.exchange(code, verifier), undefined);
  const tokens = db.exchange(db.approve(db.pair(), challenge, "rotate"), verifier);
  const header = "Bearer " + tokens.access_token;
  const grant = db.authenticate(header);
  assert.ok(grant);
  writeFileSync(file, JSON.stringify({ ...cfg, snowluma: { ...cfg.snowluma, selfId: self + 1 } }));
  const other = new Grants(loadConfig(file));
  assert.equal(other.authenticate(header), undefined);
  assert.equal(other.active(grant), false);
  other.close();
  now += 3600_000;
  assert.equal(db.authenticate(header), undefined);
  assert.ok(db.active(grant));
  now += 90 * 86400_000;
  assert.equal(db.active(grant), false);
  assert.equal(db.refresh(tokens.refresh_token), undefined);
  const { chmodSync } = await import("node:fs");
  chmodSync(join(dirname(file), ".imdot", "authorization.sqlite"), 0o644);
  assert.throws(() => new Grants(loadConfig(file)), /0600/);
});

test("CIMD validation pins both URLs and requires a compatible client authentication method", async (t) => {
  const doc = {
    client_id: client,
    redirect_uris: [callback],
    token_endpoint_auth_methods_supported: ["none"],
  };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(doc));
  await checkClient();
  for (const bad of [
    { client_id: "other" },
    { redirect_uris: [callback + "suffix"] },
    { token_endpoint_auth_methods_supported: ["private_key_jwt"] },
  ]) {
    fetch.mock.mockImplementation(async () => Response.json({ ...doc, ...bad }));
    await assert.rejects(checkClient(), /元数据/);
  }
});

test("official MCP SDK discovers both metadata documents and completes PKCE and refresh", async (t) => {
  const {
    discoverOAuthProtectedResourceMetadata,
    discoverAuthorizationServerMetadata,
    startAuthorization,
    exchangeAuthorization,
    refreshAuthorization,
  } = await import("@modelcontextprotocol/sdk/client/auth.js");
  const { url, flow, pair, call, authorize } = await fixture(t);
  const fetchFn = (address, init) => {
    const target = new URL(address);
    assert.equal(target.origin, origin);
    return fetch(url + target.pathname + target.search, { ...init, redirect: "manual" });
  };
  const info = await discoverOAuthProtectedResourceMetadata(resource, {}, fetchFn);
  const issuer = info.authorization_servers[0];
  const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
  const clientInformation = { client_id: client, token_endpoint_auth_method: "none" };
  const options = { metadata, clientInformation, resource: new URL(info.resource), fetchFn };
  const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
    ...options,
    redirectUrl: callback,
    scope: "offline_access imdot",
    state: "verification",
  });
  const submit = await flow(await fetchFn(authorizationUrl));
  const redirect = await submit(await pair(), "allow", {}, "rotate");
  const code = new URL(redirect.headers.get("location")).searchParams.get("code");
  const tokens = await exchangeAuthorization(issuer, {
    ...options,
    authorizationCode: code,
    codeVerifier,
    redirectUri: callback,
  });
  const renewed = await refreshAuthorization(issuer, { ...options, refreshToken: tokens.refresh_token });
  assert.equal(renewed.scope, "imdot offline_access");
  assert.equal((await call(renewed.access_token)).status, 200);
  const regular = await authorize({ scope: "imdot" });
  const page = await regular.clone().text();
  assert.match(page, /value="permanent" selected>长期有效，直到撤销/);
  assert.match(page, /pnpm run revoke/);
  assert.doesNotMatch(page, /value="rotate"/);
  const single = await flow(regular);
  const one = await single(await pair());
  const persistent = await exchangeAuthorization(issuer, {
    ...options,
    authorizationCode: new URL(one.headers.get("location")).searchParams.get("code"),
    codeVerifier: verifier,
    redirectUri: callback,
  });
  assert.equal(persistent.scope, "imdot");
  assert.equal(persistent.refresh_token, undefined);
  assert.equal(persistent.expires_in, undefined);
  assert.equal((await call(persistent.access_token)).status, 200);
});

test("ChatGPT 默认永久配对，令牌响应不含到期时间和刷新凭据，重启后仍可撤销", async (t) => {
  const { file, form, start, server, flow, pair, call, exchange, authorize, refresh } = await fixture(t);
  const submit = async (duration) =>
    (await flow(await authorize({ scope: "imdot" })))(await pair(), "allow", {}, duration);
  for (const invalid of ["rotate", "unknown"]) assert.equal((await submit(invalid)).status, 400);
  const retry = await (await flow(await authorize({ scope: "imdot" })))("bad", "allow", {}, "short");
  assert.match(await retry.text(), /value="short" selected/);
  const result = await submit("permanent");
  assert.equal(result.status, 303);
  const code = new URL(result.headers.get("location")).searchParams.get("code");
  await server.stop();
  const restarted = await start();
  const tokens = await (await exchange(code)).json();
  assert.deepEqual(Object.keys(tokens).sort(), ["access_token", "scope", "token_type"]);
  assert.equal(tokens.scope, "imdot");
  assert.equal((await exchange(code)).status, 400);
  assert.equal((await refresh(tokens.access_token)).status, 400);
  const store = new Grants(loadConfig(file));
  t.after(() => store.close());
  assert.equal(store.status.permanent, 1);
  assert.equal(store.status.renewable, 0);
  assert.equal(store.status.activeAccess, 1);
  assert.equal(store.status.firstExpiry, undefined);
  assert.equal(store.status.nextAccessExpiry, undefined);
  assert.ok(store.status.recent.issuedPermanent);
  assert.equal((await call(tokens.access_token)).status, 200);
  await restarted.stop();
  const last = await start();
  assert.equal((await call(tokens.access_token)).status, 200);
  const revoked = await form("revoke", { token: tokens.access_token, client_id: client });
  assert.equal(revoked.status, 200);
  assert.equal((await call(tokens.access_token)).status, 401);
  assert.equal(store.status.sessions, 0);
  assert.equal(store.status.permanent, 0);
  assert.ok(store.status.recent.revokedByClient);
  assert.ok(!JSON.stringify([last.capture, restarted.capture, store.status]).includes(tokens.access_token));
  assert.ok(
    !readFileSync(join(dirname(file), ".imdot", "authorization.sqlite")).includes(tokens.access_token),
  );
});

test("public endpoint doctor exercises a TLS proxy without credentials or platform calls and refuses redirects", async (t) => {
  const https = await import("node:https");
  const http = await import("node:http");
  const { once } = await import("node:events");
  const { file, port } = await fixture(t);
  const cert = localTls(t);
  let redirect = false;
  const requests = [];
  const proxy = https
    .createServer(cert.tls, (req, res) => {
      assert.equal(req.headers.authorization, undefined);
      requests.push(req.url.split("?")[0]);
      if (redirect) {
        res.writeHead(302, { Location: "https://forbidden.example.invalid" });
        return res.end();
      }
      const upstream = http.request(
        {
          host: "127.0.0.1",
          port,
          method: req.method,
          path: req.url,
          headers: { ...req.headers, host: new URL(origin).host },
        },
        (response) => {
          res.writeHead(response.statusCode, response.headers);
          response.pipe(res);
        },
      );
      req.pipe(upstream);
    })
    .listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => {
    proxy.close();
    proxy.closeAllConnections();
  });
  const options = {
    NODE_EXTRA_CA_CERTS: join(cert.dir, "cert.pem"),
    NODE_OPTIONS: "--import=" + new URL("./oauth-proxy.mjs", import.meta.url).href,
    IMDOT_PROXY_TEST_PORT: String(proxy.address().port),
  };
  const good = await child(t, "doctor", file, ["--remote"], options).done;
  assert.equal(good.code, 0, good.stderr + good.stdout);
  assert.deepEqual(requests, [
    "/mcp",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
    "/oauth/authorize",
    "/oauth/token",
  ]);
  redirect = true;
  const denied = await child(t, "doctor", file, ["--remote"], options).done;
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /HTTP 302/);
  assert.equal(requests.length, 6);
  assert.equal((await child(t, "doctor", file, ["--offline", "--remote"]).done).code, 1);
});

test("仅本次访问请求 imdot 时仍轮换刷新令牌，所有者指定的短期授权始终不可续期", async (t) => {
  const { file, flow, pair, approve, exchange, refresh, call } = await fixture(t);
  const store = new Grants(loadConfig(file));
  t.after(() => store.close());
  const submit = await flow();
  const result = await submit(await pair(), "allow", {}, "short");
  const short = await (
    await exchange(new URL(result.headers.get("location")).searchParams.get("code"))
  ).json();
  assert.equal(short.scope, "imdot");
  assert.equal(short.refresh_token, undefined);
  assert.equal(short.expires_in, 3600);
  assert.equal(store.status.renewable, 0);
  assert.equal(store.status.sessions, 1);
  const tokens = await (await exchange((await approve("rotate")).code)).json();
  assert.ok(tokens.refresh_token);
  assert.equal(store.status.renewable, 1);
  const grant = store.authenticate("Bearer " + tokens.access_token);
  const deadline = store.expiresAt(grant);
  const bad = await refresh(tokens.refresh_token, { scope: "imdot unknown" });
  assert.equal((await bad.json()).error, "invalid_scope");
  const reduced = await (await refresh(tokens.refresh_token, { scope: "imdot" })).json();
  assert.equal(reduced.scope, "imdot");
  assert.ok(reduced.refresh_token);
  assert.notEqual(reduced.refresh_token, tokens.refresh_token);
  assert.equal(store.status.sessions, 2);
  assert.equal(store.status.renewable, 1);
  assert.equal((await call(reduced.access_token)).status, 200);
  assert.equal((await call(tokens.access_token)).status, 401);
  const next = await (await refresh(reduced.refresh_token)).json();
  assert.equal(next.scope, "imdot offline_access");
  assert.ok(next.refresh_token);
  assert.equal(store.authenticate("Bearer " + next.access_token), grant);
  assert.equal(store.expiresAt(grant), deadline);
  assert.equal(store.status.refreshes, 2);
  assert.equal((await refresh(tokens.refresh_token)).status, 400);
  assert.equal((await call(next.access_token)).status, 401);
  assert.equal((await refresh(next.refresh_token)).status, 400);
  assert.equal((await call(short.access_token)).status, 200);
});

test("自定义客户端在运行中注册，Basic 与 POST 均需密钥，授权码与刷新令牌隔离", async (t) => {
  const { file, url, authorize, flow, pair, exchange, refresh, call, form } = await fixture(t);
  const path = join(dirname(file), ".imdot", "chatgpt-client.json");
  const output = await child(t, "oauth-client", file).done;
  assert.equal(output.code, 0, output.stderr);
  const raw = readFileSync(path, "utf8");
  const { client_id, client_secret } = JSON.parse(raw);
  assert.ok(!output.stdout.includes(client_secret));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal((await child(t, "oauth-client", file).done).code, 0);
  assert.equal(readFileSync(path, "utf8"), raw);
  const metadata = await (await fetch(url + "/.well-known/oauth-authorization-server")).json();
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, [
    "client_secret_basic",
    "client_secret_post",
    "none",
  ]);
  const submit = await flow(await authorize({ client_id }));
  const result = await submit(await pair(), "allow", {}, "rotate");
  const code = new URL(result.headers.get("location")).searchParams.get("code");
  assert.equal((await exchange(code)).status, 400);
  for (const fields of [
    { client_id },
    { client_id, client_secret: "wrong" },
    { client_id, client_secret, redirect_uri: callback + "invalid" },
  ])
    assert.equal((await exchange(code, fields)).status, 400);
  const basic = { Authorization: "Basic " + Buffer.from(client_id + ":" + client_secret).toString("base64") };
  const params = {
    grant_type: "authorization_code",
    resource,
    code,
    code_verifier: verifier,
    redirect_uri: callback,
  };
  assert.equal((await form("token", { ...params, client_id, client_secret }, basic)).status, 401);
  const tokens = await (await form("token", params, basic)).json();
  assert.equal((await call(tokens.access_token)).status, 200);
  assert.equal((await refresh(tokens.refresh_token)).status, 400);
  const next = await (await refresh(tokens.refresh_token, { client_id, client_secret })).json();
  assert.ok(next.refresh_token);
  await form("revoke", { client_id: client, token: next.access_token });
  assert.equal((await call(next.access_token)).status, 200);
  await form("revoke", { token: next.refresh_token }, basic);
  assert.equal((await call(next.access_token)).status, 401);
  const archive = join(dirname(file), "provided.zip");
  assert.equal((await child(t, "plugin", file, ["-o", archive]).done).code, 0);
  const { unzipSync, strFromU8 } = await import("fflate");
  const manifest = strFromU8(unzipSync(readFileSync(archive))[".mcp.json"]);
  assert.ok(!manifest.includes(client_secret));
  const auth = JSON.parse(manifest).mcpServers.imdot.extensions["com.openai"].auth;
  assert.deepEqual(auth.client, {
    mode: "provided",
    clientId: client_id,
    tokenEndpointAuthMethod: "client_secret_basic",
  });
});

test("自定义客户端只接受本机明确登记的 ChatGPT 回调，轮换让旧表单失效", async (t) => {
  const { file, authorize, flow, pair, exchange } = await fixture(t);
  const register = async (...args) => child(t, "oauth-client", file, args).done;
  for (const uri of [
    callback + "?foo",
    "https://chatgpt.com/connector/oauth/../abc",
    "https://chatgpt.com.example.invalid/connector/oauth/123",
  ])
    assert.equal((await register("--redirect-uri", uri)).code, 1);
  const redirect_uri = "https://chatgpt.com/connector/oauth/cb_local-test";
  assert.equal((await register("--redirect-uri", redirect_uri)).code, 0);
  const read = () => JSON.parse(readFileSync(join(dirname(file), ".imdot", "chatgpt-client.json"), "utf8"));
  const old = read();
  assert.equal((await authorize({ client_id: old.client_id })).status, 400);
  const start = async () => flow(await authorize({ client_id: old.client_id, redirect_uri }));
  const reply = await (await start())(await pair());
  const location = new URL(reply.headers.get("location"));
  assert.equal(location.origin + location.pathname, redirect_uri);
  const response = await exchange(location.searchParams.get("code"), {
    client_id: old.client_id,
    client_secret: old.client_secret,
    redirect_uri,
  });
  assert.equal(response.status, 200);
  const pending = await start();
  assert.equal((await register("--rotate")).code, 0);
  assert.notEqual(old.client_id, read().client_id);
  assert.equal((await pending(await pair())).status, 400);
  assert.equal((await authorize({ client_id: old.client_id, redirect_uri })).status, 400);
});

test("备用客户端损坏时 CIMD 仍能发现、配对、续期和撤销，修复后恢复自定义客户端", async (t) => {
  const { file, url, authorize, flow, approve, exchange, refresh, call, form, pair, server } =
    await fixture(t);
  assert.equal((await child(t, "oauth-client", file).done).code, 0);
  const path = join(dirname(file), ".imdot", "chatgpt-client.json");
  const original = readFileSync(path, "utf8");
  const { client_id, client_secret } = JSON.parse(original);
  const pending = await flow(await authorize({ client_id }));
  const methods = async () =>
    (await (await fetch(url + "/.well-known/oauth-authorization-server")).json())
      .token_endpoint_auth_methods_supported;
  writeFileSync(path, "{broken");
  assert.deepEqual(await methods(), ["none"]);
  assert.equal((await authorize({ client_id })).status, 400);
  const rejected = await pending(await pair());
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error, "invalid_client");
  const tokens = await (await exchange((await approve("rotate")).code)).json();
  assert.ok(tokens.refresh_token);
  const invalid = await refresh(tokens.refresh_token, { client_id, client_secret });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, "invalid_client");
  const next = await (await refresh(tokens.refresh_token)).json();
  assert.equal((await call(next.access_token)).status, 200);
  assert.equal((await form("revoke", { token: next.refresh_token, client_id: client })).status, 200);
  assert.equal((await call(next.access_token)).status, 401);
  assert.equal(server.capture.stderr.match(/已停用自定义 OAuth 客户端/g)?.length, 1);
  assert.ok(!server.capture.stderr.includes(client_secret));
  writeFileSync(path, original);
  assert.ok((await methods()).includes("client_secret_basic"));
  assert.equal((await authorize({ client_id })).status, 200);
});

test("短期授权限制订阅的 refreshBefore，长期授权不会因一小时访问令牌过期而停发", async (t) => {
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", publicOrigin: "https://dot.example.invalid" },
    snowluma: { url: "ws://127.0.0.1", selfId: self, events: true },
  });
  const ctx = loadConfig(file);
  const grants = new Grants(ctx);
  t.after(() => grants.close());
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const verifier = "p".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  function issue(offline) {
    const code = grants.approve(grants.pair(), challenge, offline ? "rotate" : "short");
    const tokens = grants.exchange(code, verifier);
    return { id: grants.authenticate("Bearer " + tokens.access_token), tokens };
  }
  const short = issue(false),
    long = issue(true);
  const post = async (_row, _id, body) => ({ status: 200, body });
  const service = new McpEvents(
    ctx.dir,
    ctx.config.snowluma,
    () => true,
    post,
    (id) => grants.expiresAt(id) ?? false,
  );
  t.after(() => service.close());
  async function subscribe(record, address) {
    const { refreshBefore } = await service.change(
      {
        name: "snowluma.poke",
        delivery: { mode: "webhook", url: "https://example.invalid/" + address, secret: key(2) },
      },
      false,
      record.id,
    );
    return Date.parse(refreshBefore);
  }
  const expires = await subscribe(short, "short");
  assert.equal(expires, now + 3600_000);
  assert.equal(await subscribe(long, "long"), now + 86400_000);
  assert.equal(service.status.subscriptions, 2);
  now = expires;
  assert.equal(service.status.subscriptions, 1);
  assert.equal(service.status.suspended, 0);
  assert.equal(grants.authenticate("Bearer " + long.tokens.access_token), undefined);
  const next = grants.refresh(long.tokens.refresh_token, "imdot");
  assert.ok(next.refresh_token);
  assert.equal(await subscribe(long, "long"), now + 86400_000);
  now += 3600_000;
  assert.equal(service.status.subscriptions, 1);
  assert.equal(grants.authenticate("Bearer " + next.access_token), undefined);
  const again = grants.refresh(next.refresh_token, "imdot");
  assert.equal(grants.authenticate("Bearer " + again.access_token), long.id);
  assert.equal(again.scope, "imdot");
  assert.ok(again.refresh_token);
});
