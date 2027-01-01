import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { dirname, join } from "node:path";
import test from "node:test";
import { loadConfig } from "../dist/config.js";
import { listenIpc } from "../dist/ipc.js";
import { ChatGptAuth, clientId, redirect } from "../dist/oauth/server.js";
import { probePublic } from "../dist/oauth/probe.js";
import { child, configFile } from "./support.mjs";
import { localTls } from "./tls.mjs";

const config = { version: 1, mcp: { transport: "http", publicOrigin: "https://dot.example.invalid" } };
const discovery = { NODE_OPTIONS: "--import=" + new URL("./oauth-client.mjs", import.meta.url).href };
// The proxy hook rejects any request outside the synthetic imdot origin, including CIMD discovery.
const proxy = { NODE_OPTIONS: "--import=" + new URL("./oauth-proxy.mjs", import.meta.url).href };

test("公网检查区分未启动、发现故障和无法自动续期，不回显代理正文", async (t) => {
  const ctx = loadConfig(configFile(t, config));
  const origin = config.mcp.publicOrigin;
  const metadata = origin + "/.well-known/oauth-protected-resource/mcp";
  const scopes_supported = ["imdot", "offline_access"];
  const details = {
    issuer: origin,
    authorization_endpoint: origin + "/oauth/authorize",
    token_endpoint: origin + "/oauth/token",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    scopes_supported,
  };
  let response;
  let extra = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === origin + "/mcp")
      return new Response("private proxy diagnostic", {
        status: typeof response === "number" ? response : 401,
        headers: { "WWW-Authenticate": 'Bearer resource_metadata="' + metadata + '"' },
      });
    if (url === metadata)
      return Response.json({ resource: origin + "/mcp", authorization_servers: [origin], scopes_supported });
    if (url === origin + "/.well-known/oauth-authorization-server") return response;
    extra++;
    throw new Error();
  });
  for (const status of [502, 503, 504]) {
    response = status;
    await assert.rejects(probePublic(ctx, "cimd"), (error) => {
      assert.match(error.message, new RegExp("HTTP " + status + ".*前端已启动.*127.0.0.1:8787"));
      assert.ok(!error.message.includes("private proxy diagnostic"));
      return true;
    });
  }
  for (const bad of [
    { token_endpoint_auth_methods_supported: ["client_secret_basic"] },
    { client_id_metadata_document_supported: false },
    { authorization_response_iss_parameter_supported: false },
  ]) {
    response = Response.json({ ...details, ...bad });
    await assert.rejects(probePublic(ctx, "cimd"), /CIMD/);
  }
  response = Response.json({ ...details, scopes_supported: ["imdot"] });
  await assert.rejects(probePublic(ctx, "cimd"), /offline_access/);
  response = Response.json({ ...details, padding: "x".repeat(65536) });
  await assert.rejects(probePublic(ctx, "cimd"), /OAuth 发现文档/);
  response = new Response("private proxy diagnostic", { status: 525, headers: { server: "cloudflare" } });
  await assert.rejects(probePublic(ctx, "cimd"), (error) => {
    assert.match(error.message, /OAuth 发现文档.*Cloudflare HTTP 525.*TLS/);
    return !error.message.includes("private proxy diagnostic");
  });
  assert.equal(extra, 0);
});

test("公网探测只显示 DNS、TCP、TLS 或超时分类", async (t) => {
  const ctx = loadConfig(configFile(t, config));
  let code;
  t.mock.method(globalThis, "fetch", async () => {
    const cause = Object.assign(new Error("PRIVATE_NETWORK_OR_CERT"), { code });
    throw new Error("PRIVATE_URL", { cause });
  });
  for (const [value, hint] of [
    ["ENOTFOUND", /DNS 解析失败/],
    ["ECONNREFUSED", /连接被拒绝/],
    ["ERR_TLS_CERT_ALTNAME_INVALID", /TLS 校验.*证书链/],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", /TLS 校验/],
    ["UND_ERR_CONNECT_TIMEOUT", /请求超时/],
  ]) {
    code = value;
    await assert.rejects(probePublic(ctx, "cimd"), (error) => {
      assert.match(error.message, hint);
      assert.doesNotMatch(error.message, /PRIVATE|example.invalid/);
      return true;
    });
  }
});

async function fixture(t) {
  const file = configFile(t, config);
  const callback = "https://chatgpt.com/connector/oauth/backup";
  const result = await child(t, "oauth-client", file, ["--redirect-uri", callback]).done;
  assert.equal(result.code, 0, result.stderr);
  const path = join(dirname(file), ".imdot", "chatgpt-client.json");
  return { file, path, backup: JSON.parse(readFileSync(path, "utf8")) };
}

test("doctor checks CIMD even with a backup and never needs the backup in cimd mode", async (t) => {
  const { file, path } = await fixture(t);
  const run = (args, env = proxy) => child(t, "doctor", file, args, env).done;
  for (const args of [[], ["--client-mode=auto"], ["--client-mode", "provided"]]) {
    const result = await run(args);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /provided/);
  }
  const cimd = ["--client-mode", "cimd"];
  const blocked = await run(cimd);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /客户端元数据/);
  writeFileSync(path, "invalid JSON");
  const checked = await run(cimd, discovery);
  assert.equal(checked.code, 0, checked.stderr);
  assert.match(checked.stdout, /cimd/);
  assert.equal((await run(["--offline"])).code, 0);
  assert.equal((await run(["--offline", ...cimd])).code, 0);
  const offline = await run(["--offline", "--client-mode", "provided"]);
  assert.equal(offline.code, 1);
  assert.match(offline.stderr, /--offline/);
});

test("client mode rejects invalid values, unrelated commands and missing or mismatched registrations", async (t) => {
  const file = configFile(t, config);
  for (const args of [[], ["--remote"]]) {
    const missing = await child(t, "doctor", file, [...args, "--client-mode", "provided"], discovery).done;
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /oauth-client/);
  }
  const { file: other, path, backup } = await fixture(t);
  writeFileSync(path, JSON.stringify({ ...backup, resource: "https://other.example.invalid/mcp" }));
  const mismatch = await child(t, "doctor", other, ["--remote", "--client-mode=provided"], discovery).done;
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.stderr, /oauth-client/);
  const invalid = await child(t, "doctor", file, ["--client-mode="], discovery).done;
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /--client-mode/);
  const unrelated = await child(t, "catalog", file, ["--client-mode", "auto"]).done;
  assert.equal(unrelated.code, 1);
  assert.match(unrelated.stderr, /参数组合/);
  const local = configFile(t, { version: 1 });
  assert.equal((await child(t, "doctor", local, ["--client-mode=auto"], discovery).done).code, 0);
  for (const mode of ["cimd", "provided"]) {
    const result = await child(t, "doctor", local, ["--client-mode", mode], discovery).done;
    assert.equal(result.code, 1);
    assert.match(result.stderr, /publicOrigin/);
  }
});

test("remote doctor uses the selected client and callback at both OAuth endpoints without a secret", async (t) => {
  const { file, backup } = await fixture(t);
  const auth = new ChatGptAuth(loadConfig(file));
  t.after(() => auth.grants.close());
  const metadata = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, clientId);
    return Response.json({
      client_id: clientId,
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
    });
  });
  const cert = localTls(t);
  const requests = [];
  const server = createServer(cert.tls, (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    if (req.url === "/mcp") {
      res.writeHead(401, { "WWW-Authenticate": auth.challenge });
      return res.end();
    }
    if (req.url.startsWith("/oauth/authorize?"))
      requests.push(new URL(req.url, config.mcp.publicOrigin).searchParams);
    if (req.url === "/oauth/token") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => requests.push(new URLSearchParams(body)));
    }
    return auth.handle(req, res);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const env = {
    ...proxy,
    NODE_EXTRA_CA_CERTS: join(cert.dir, "cert.pem"),
    IMDOT_PROXY_TEST_PORT: String(server.address().port),
  };
  for (const mode of ["auto", "provided", "cimd"]) {
    const result = await child(t, "doctor", file, ["--remote", "--client-mode", mode], env).done;
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.ok(!(result.stdout + result.stderr).includes(backup.client_secret));
    assert.match(result.stdout, /从本机访问公开域名.*入站可达性.*客户端/);
    assert.match(result.stdout, /HTTP 401.*OAuth/);
    assert.match(result.stdout, /元数据 HTTP 200/);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].get("scope"), "imdot");
    for (const fields of requests.splice(0)) {
      assert.equal(fields.get("client_id"), mode === "cimd" ? clientId : backup.client_id);
      assert.equal(fields.get("redirect_uri"), mode === "cimd" ? redirect : backup.redirect_uri);
      assert.equal(fields.has("client_secret"), false);
    }
    assert.equal(metadata.mock.callCount(), mode === "cimd" ? 1 : 0);
  }
  const events = configFile(t, {
    ...config,
    snowluma: { selfId: 23987456, url: "ws://127.0.0.1:9" },
  });
  const ipc = await listenIpc(loadConfig(events), async ({ method }) => {
    assert.equal(method, "status");
    return { ready: true, oauth: { sessions: 1, activeAccess: 1 }, events: { subscriptions: 0 } };
  });
  t.after(() => ipc.close());
  const checked = await child(t, "doctor", events, ["--events", "--remote", "--client-mode", "cimd"], env)
    .done;
  assert.equal(checked.code, 0, checked.stderr + checked.stdout);
  assert.match(checked.stdout, /2020-12.*20 项/);
  assert.match(checked.stdout, /有效授权 1/);
  assert.match(checked.stdout, /元数据 HTTP 200/);
  assert.equal(requests.length, 2);
  assert.equal(auth.grants.status.sessions, 0);
  assert.doesNotMatch(
    checked.stdout + checked.stderr,
    /23987456|example.invalid|connector_platform_oauth_redirect/,
  );
});
