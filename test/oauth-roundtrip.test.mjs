import assert from "node:assert/strict";
import test from "node:test";
import { auth, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { registered } from "../dist/oauth/client.js";
import { Grants } from "../dist/oauth/store.js";
import { daemonReady, group, snowFixture } from "./snowluma.mjs";
import { child, configFile, freePort, httpFrontend } from "./support.mjs";

const origin = "https://dot.example.invalid";
const callback = "https://chatgpt.com/connector/oauth/cb_roundtrip";
const serverUrl = new URL(origin + "/mcp");

async function authorize(t, ctx, fetchFn, rotate = false) {
  const { client_id, client_secret, redirect_uri } = registered(ctx);
  assert.equal(redirect_uri, callback);
  let authorizationUrl, verifier, tokens;
  const authProvider = {
    redirectUrl: callback,
    clientMetadata: { redirect_uris: [callback], scope: rotate ? "imdot offline_access" : "imdot" },
    clientInformation: () => ({
      client_id,
      client_secret,
      token_endpoint_auth_method: "client_secret_basic",
    }),
    state: () => "roundtrip",
    redirectToAuthorization: (url) => {
      // The default SDK uses the resource challenge. Compatibility clients
      // can additionally request offline_access as a base scope.
      assert.equal(url.searchParams.get("scope"), "imdot");
      if (rotate) url.searchParams.set("scope", "imdot offline_access");
      authorizationUrl = url;
    },
    saveCodeVerifier: (value) => (verifier = value),
    codeVerifier: () => verifier,
    saveTokens: (value) => (tokens = value),
    tokens: () => tokens,
    invalidateCredentials: () => (tokens = undefined),
  };
  const client = new Client({ name: "imdot-oauth-roundtrip", version: "1" });
  t.after(() => client.close());
  const transport = () => new StreamableHTTPClientTransport(serverUrl, { authProvider, fetch: fetchFn });
  const initial = transport();
  await assert.rejects(client.connect(initial), UnauthorizedError);

  const page = await fetchFn(authorizationUrl);
  assert.equal(page.status, 200);
  const nonce = (await page.text()).match(/name="nonce" value="([\w-]{43})"/)[1];
  const pairing = await child(t, "pair", ctx.file).done;
  assert.equal(pairing.code, 0, pairing.stderr);
  const pair = pairing.stdout.match(/ ([\w-]{24})\n/)[1];
  const consent = await fetchFn(origin + "/oauth/consent", {
    method: "POST",
    headers: { Origin: origin, Cookie: page.headers.get("set-cookie").split(";")[0] },
    body: new URLSearchParams({ nonce, pair, decision: "allow", duration: rotate ? "rotate" : "permanent" }),
  });
  assert.equal(consent.status, 303);
  const location = new URL(consent.headers.get("location"));
  assert.equal(location.origin + location.pathname, callback);
  assert.equal(location.searchParams.get("state"), authProvider.state());
  assert.equal(location.searchParams.get("iss"), origin);
  await initial.finishAuth(location.searchParams.get("code"));
  await client.connect(transport());
  return { client, authProvider, transport };
}

test("默认范围下 SDK 重连沿用长期令牌，无须再访问授权或令牌端点", async (t) => {
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", port, publicOrigin: origin },
    snowluma: { ...snow.config, reads: ["get_status"], writes: [], events: false },
  });
  const ctx = loadConfig(file);
  assert.equal((await child(t, "oauth-client", file, ["--redirect-uri", callback]).done).code, 0);
  await daemonReady(t, file);
  const front = await httpFrontend(t, file);
  const oauthRequests = [];
  const fetchFn = (address, init) => {
    const url = new URL(address);
    assert.equal(url.origin, origin);
    if (url.pathname.startsWith("/oauth/")) oauthRequests.push(url.pathname);
    return fetch("http://127.0.0.1:" + port + url.pathname + url.search, { ...init, redirect: "manual" });
  };
  const { client, authProvider, transport } = await authorize(t, ctx, fetchFn);
  const tokens = authProvider.tokens();
  assert.equal(tokens.scope, "imdot");
  assert.equal(tokens.expires_in, undefined);
  assert.equal(tokens.refresh_token, undefined);
  const check = async (sdk) => {
    const result = await sdk.callTool({ name: "snowluma_get_status", arguments: {} });
    assert.equal(result.structuredContent.data.online, true);
  };
  await check(client);
  await client.close();
  await front.stop();
  await httpFrontend(t, file);
  const later = Date.now() + 100 * 86400_000;
  t.mock.method(Date, "now", () => later);
  const reconnect = new Client({ name: "imdot-reconnect", version: "1" });
  t.after(() => reconnect.close());
  await reconnect.connect(transport());
  await check(reconnect);
  assert.deepEqual(oauthRequests, ["/oauth/authorize", "/oauth/consent", "/oauth/token"]);
  const { oauth, calls } = await rpc(ctx, "status");
  assert.equal(oauth.permanent, 1);
  assert.equal(oauth.refreshes, 0);
  assert.equal(calls.oauth.succeeded, 2);
});

test("OAuth SDK retry across refresh writes once through the daemon and enforces targets and revocation", async (t) => {
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", port, publicOrigin: origin },
    snowluma: {
      ...snow.config,
      reads: [],
      events: false,
      writes: ["send_group_msg", "send_msg", "bot_exit"],
      writeTargets: { groups: [group] },
    },
  });
  const ctx = loadConfig(file);
  const provision = await child(t, "oauth-client", file, ["--redirect-uri", callback]).done;
  assert.equal(provision.code, 0, provision.stderr);
  await daemonReady(t, file);
  await httpFrontend(t, file);

  // Keep the advertised issuer and resource intact. Never follow the callback off loopback.
  const fetchFn = (address, init) => {
    const url = new URL(address);
    assert.equal(url.origin, origin);
    return fetch("http://127.0.0.1:" + port + url.pathname + url.search, { ...init, redirect: "manual" });
  };
  const { client, authProvider } = await authorize(t, ctx, fetchFn, true);
  const grants = new Grants(ctx);
  t.after(() => grants.close());
  const original = authProvider.tokens();
  const grant = grants.authenticate("Bearer " + original.access_token);
  assert.ok(grant);
  assert.ok(original.refresh_token);
  const name = "snowluma_send_group_msg";
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [name, "snowluma_send_msg"],
  );
  for (const tool of tools)
    assert.deepEqual(tool._meta.securitySchemes, [{ type: "oauth2", scopes: ["imdot"] }]);

  const message = "fixture only [CQ:at,qq=all]";
  const send = (group_id, idempotency_key) => ({ name, arguments: { group_id, message, idempotency_key } });
  const request = send(group, "original");
  const writes = [];
  snow.respond = ({ action, params }, reply) => {
    writes.push({ action, params });
    reply({ message_id: -writes.length });
  };
  const first = await client.callTool(request);
  assert.deepEqual(first.structuredContent, { status: "ok", retcode: 0, data: { message_id: -1 } });

  assert.equal(await auth(authProvider, { serverUrl, fetchFn }), "AUTHORIZED");
  const renewed = authProvider.tokens();
  assert.notEqual(renewed.refresh_token, original.refresh_token);
  assert.equal(grants.authenticate("Bearer " + original.access_token), undefined);
  assert.equal(grants.authenticate("Bearer " + renewed.access_token), grant);
  assert.deepEqual((await client.callTool(request)).structuredContent, first.structuredContent);

  const extra = {
    name: "snowluma_send_msg",
    arguments: { group_id: group, message: "additional fixture", idempotency_key: "extra" },
  };
  const extraResult = await client.callTool(extra);
  assert.deepEqual(extraResult.structuredContent?.data, { message_id: -2 });
  assert.deepEqual((await client.callTool(extra)).structuredContent, extraResult.structuredContent);
  // A fresh key ensures that a key conflict cannot mask a missing target check.
  const denied = await client.callTool(send(group + 1, "other-target"));
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /写入目标不在授权范围/);

  const { client_id, client_secret } = authProvider.clientInformation();
  const revoke = await fetchFn(origin + "/oauth/revoke", {
    method: "POST",
    body: new URLSearchParams({ client_id, client_secret, token: renewed.refresh_token }),
  });
  assert.equal(revoke.status, 200);
  const revoked = send(group, "after-revoke");
  await assert.rejects(client.callTool(revoked), UnauthorizedError);
  // The daemon must also reject a grant passed over IPC before it can submit a write.
  await assert.rejects(rpc(ctx, "tools/call", revoked, grant), /OAuth 授权已失效/);
  const { calls, oauth } = await rpc(ctx, "status");
  assert.equal(oauth.sessions, 0);
  assert.equal(calls.succeeded, 4);
  assert.equal(calls.failed, 1);
  assert.deepEqual(calls.oauth, { succeeded: 4, failed: 1 });
  assert.deepEqual(writes, [
    { action: "send_group_msg", params: { group_id: group, message, auto_escape: true } },
    { action: "send_msg", params: { group_id: group, message: "additional fixture", auto_escape: true } },
  ]);
});
