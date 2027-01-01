import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";
import { ProxyPolicy } from "../dist/proxy.js";
import { clientId, redirect } from "../dist/oauth/client.js";
import { child, configFile, freePort, post, until } from "./support.mjs";
import { env, group, incoming, self, snowFixture, status, token } from "./snowluma.mjs";
import { key, localSmtp, password, verifySigned, webhook } from "./notifications.mjs";
import { localTls } from "./tls.mjs";

const gatewayUrl = "http://proxy.imdot.test:3128";
test("统一代理按协议、小写优先级与 NO_PROXY 的主机、端口和域名边界选路", () => {
  const target = "callback.imdot.test";
  assert.equal(new ProxyPolicy({}).forTls(target, 443), undefined);
  assert.equal(new ProxyPolicy({ HTTP_PROXY: gatewayUrl }).forTls(target, 443), gatewayUrl + "/");
  assert.equal(new ProxyPolicy({ HTTPS_PROXY: gatewayUrl, NO_PROXY: "*" }).forTls(target, 443), undefined);
  const policy = new ProxyPolicy({
    http_proxy: "http://other.test",
    HTTPS_PROXY: "https://other.test",
    https_proxy: gatewayUrl,
    NO_PROXY: "*",
    no_proxy: "auth.test, .svc.test, *.web.test, callback.imdot.test:8443, [2606:4700:4700::1111]:443",
  });
  for (const host of [
    "localhost",
    "api.localhost",
    "127.1.2.3",
    "[::1]",
    "::ffff:127.0.0.1",
    "192.168.1.1",
    "172.16.0.4",
    "10.1.2.3",
    "fd00::1",
    "mail",
    "mail.internal",
    "app.local",
    "auth.test",
    "svc.test",
    "api.SVC.test.",
    "demo.web.test",
    "[2606:4700:4700::1111]",
  ])
    assert.equal(policy.forTls(host, 443), undefined, host);
  assert.equal(policy.forTls(target, 8443), undefined);
  for (const host of [target, "notsvc.test", "auth.test.example", "web.test", "93.184.216.34"])
    assert.equal(policy.forTls(host, 443), gatewayUrl + "/", host);
});

test("网关地址校验只提示环境变量名称及格式", async (t) => {
  for (const value of [
    "socks5://private.test",
    "https://private.test:0",
    "http://private.test/path",
    "http://user:%zz@private.test",
    "http://private.test?key=private",
    "https://private.test\nx",
  ]) {
    assert.throws(
      () => new ProxyPolicy({ https_proxy: value }),
      (error) => {
        assert.match(error.message, /HTTPS_PROXY/);
        assert.doesNotMatch(error.message, /private|user|%zz/);
        return true;
      },
    );
  }
  const file = configFile(t, { version: 1 });
  const settings = { HTTPS_PROXY: "socks5://user:private@invalid.test" };
  const result = await child(t, "doctor", file, [], settings).done;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /HTTPS_PROXY/);
  assert.doesNotMatch(result.stderr, /user|private|invalid\.test/);
  assert.equal((await child(t, "doctor", file, ["--offline"], settings).done).code, 0);
});

async function gateway(t, tls) {
  const server = tls ? https.createServer(tls) : http.createServer();
  const sockets = new Set();
  const requests = [];
  const routes = new Map();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("connect", (req, socket, head) => {
    requests.push({
      endpoint: req.url,
      headers: req.headers,
      extra: head.length,
      sni: req.socket.servername,
    });
    socket.on("error", () => socket.destroy());
    const port = routes.get(req.url);
    if (port === "stall" || port === "eof" || port === "tls-stall") {
      if (port !== "stall") socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      socket.once("end", () => socket.destroy());
      if (port === "eof") socket.once("data", () => socket.end());
      socket.resume();
      return;
    }
    if (port === "unreachable") return socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    if (!port) return socket.end("HTTP/1.1 407 Private gateway detail\r\n\r\n");
    const upstream = net.connect(port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      socket.pipe(upstream).pipe(socket);
    });
    // After pipe unhooks its reader, drain the client FIN too.
    upstream.once("close", () => socket.resume());
    upstream.on("error", () => socket.destroy());
    socket.once("close", () => upstream.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const url = (tls ? "https" : "http") + "://fixture:proxy%40pass@127.0.0.1:" + server.address().port;
  return { url, routes, requests, sockets };
}

function clientEnv(cert) {
  return {
    ...env,
    NODE_EXTRA_CA_CERTS: join(cert.dir, "cert.pem"),
    NODE_OPTIONS: "--import=" + new URL("./proxy-hook.mjs", import.meta.url).href,
  };
}

async function service(t, settings, callbackHosts) {
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", port },
    snowluma: { ...snow.config, callbackHosts },
  });
  const proc = child(t, "start", file, [], { ...env, ...settings });
  await until(() => proc.capture.stderr.includes("MCP 已启动") || proc.proc.exitCode !== null, "HTTP ready");
  assert.equal(proc.proc.exitCode, null, proc.capture.stderr);
  await until(async () => (await status(t, file)).snowluma.state === "ready", "local WebSocket");
  const subscribe = async (url) =>
    (
      await post(port, "events/subscribe", {
        name: "snowluma.group_message",
        arguments: { group_id: group },
        delivery: { mode: "webhook", url, secret: key(1) },
      })
    ).body;
  return { snow, file, proc, subscribe };
}

for (const secure of [false, true]) {
  test((secure ? "HTTPS" : "HTTP") + " 网关只收到校验后的 IP，签名挑战和投递使用原主机的 TLS", async (t) => {
    const cert = localTls(t, "DNS:callback.imdot.test,DNS:gateway.imdot.test");
    const hook = await webhook(t, cert.tls);
    const proxy = await gateway(t, secure && cert.tls);
    const callback = new URL(hook.url);
    const targetPort = Number(callback.port);
    if (!secure) callback.port = "";
    const endpoint = "93.184.216.34:" + (callback.port || 443);
    proxy.routes.set(endpoint, targetPort);
    const { snow, file, proc, subscribe } = await service(
      t,
      {
        ...clientEnv(cert),
        ...(secure
          ? { HTTP_PROXY: proxy.url.replace("127.0.0.1", "gateway.imdot.test") }
          : { https_proxy: proxy.url, NODE_USE_ENV_PROXY: "1" }),
      },
      ["callback.imdot.test", "mixed.imdot.test", "wrong.imdot.test"],
    );
    for (const name of ["mixed", "unlisted"]) {
      const denied = await subscribe(callback.href.replace("callback.", name + "."));
      assert.equal(denied.error?.data?.reason, "blocked_address", JSON.stringify(denied));
    }
    assert.equal(proxy.requests.length, 0);
    const invalid = await subscribe(callback.href.replace("callback.", "wrong."));
    assert.equal(invalid.error.data.reason, "connection_failed");
    assert.deepEqual((await status(t, file)).subscriptionChanges.recent.at(-1).challenge, {
      outcome: "failed",
      phase: "tls",
      route: "proxy",
    });
    assert.equal(hook.challenges.length, 0);
    const reply = await subscribe(callback.href);
    assert.ok(reply.result, JSON.stringify(reply.error));
    snow.send(incoming(-123, "fixture event"));
    await until(() => hook.events.length === 1, "local signed delivery");
    for (const request of [hook.challenges[0], hook.events[0]]) {
      verifySigned(request, reply.result.id, key(1));
      assert.equal(request.headers.host, callback.host);
      assert.equal(request.servername, "callback.imdot.test");
      assert.equal(request.headers["proxy-authorization"], undefined);
    }
    assert.equal(proxy.requests.length, 3);
    for (const request of proxy.requests) {
      assert.equal(request.endpoint, endpoint);
      assert.equal(request.headers.host, endpoint);
      assert.equal(request.extra, 0);
      if (secure) assert.equal(request.sni, "gateway.imdot.test");
      assert.equal(
        request.headers["proxy-authorization"],
        "Basic " + Buffer.from("fixture:proxy@pass").toString("base64"),
      );
      assert.doesNotMatch(JSON.stringify(request.headers), /webhook|imdot\.test|secret-url|Bearer/i);
    }
    const report = await status(t, file);
    assert.equal(report.subscriptionChanges.recent.at(-1).effect, "created");
    assert.doesNotMatch(
      JSON.stringify([report, proc.capture]),
      /proxy%40pass|proxy@pass|secret-url|whsec_|Private gateway/,
    );
  });
}

test("CONNECT 拒绝与超时保留独立的阶段诊断，IPv6 公网地址使用方括号", async (t) => {
  const proxy = await gateway(t);
  const { file, proc, subscribe } = await service(t, {
    ...clientEnv(localTls(t)),
    HTTPS_PROXY: proxy.url,
  });
  const denied = await subscribe("https://v6.imdot.test/secret-url");
  assert.equal(denied.error.code, -32015);
  assert.equal(denied.error.data.reason, "proxy_rejected");
  assert.equal(proxy.requests[0].endpoint, "[2606:4700:4700::1111]:443");
  proxy.routes.set("93.184.216.34:443", "stall");
  const timeout = await subscribe("https://callback.imdot.test/secret-url");
  assert.equal(timeout.error.data.reason, "timeout");
  await until(() => !proxy.sockets.size, "CONNECT deadline closes the socket");
  const report = await status(t, file);
  assert.equal(report.events.subscriptions, 0);
  assert.deepEqual(
    report.subscriptionChanges.recent.map((x) => x.challenge),
    [
      { outcome: "failed", phase: "proxy_connect" },
      { outcome: "timeout", phase: "proxy_connect" },
    ],
  );
  assert.equal(proxy.requests.length, 2);
  assert.doesNotMatch(
    JSON.stringify([denied, timeout, report, proc.capture]),
    /proxy%40pass|proxy@pass|secret-url|whsec_|Private gateway/,
  );
});

test("HTTPS 网关证书必须匹配网关主机，验证通过后才能提交 CONNECT", async (t) => {
  const cert = localTls(t, "DNS:callback.imdot.test");
  const proxy = await gateway(t, cert.tls);
  const { file, subscribe } = await service(t, { ...clientEnv(cert), HTTPS_PROXY: proxy.url });
  const result = await subscribe("https://callback.imdot.test/receive");
  assert.equal(result.error.data.reason, "connection_failed");
  assert.equal((await status(t, file)).subscriptionChanges.recent.at(-1).challenge.phase, "proxy_tls");
  assert.equal(proxy.requests.length, 0);
});

test("NO_PROXY 直连仍逐次检查全部地址并验证签名", async (t) => {
  const cert = localTls(t);
  const hook = await webhook(t, cert.tls);
  const proxy = await gateway(t);
  const { subscribe } = await service(t, {
    https_proxy: proxy.url,
    no_proxy: ".imdot.test",
    NODE_USE_ENV_PROXY: "1",
    NODE_OPTIONS: cert.client + " --import=" + new URL("./loopback-hook.mjs", import.meta.url).href,
  });
  const denied = await subscribe(hook.url.replace("callback.", "mixed."));
  assert.equal(denied.error?.data?.reason, "blocked_address", JSON.stringify(denied));
  const valid = await subscribe(hook.url);
  assert.ok(valid.result, JSON.stringify(valid.error));
  verifySigned(hook.challenges[0], valid.result.id, key(1));
  assert.equal(proxy.requests.length, 0);
});

async function origin(t, cert, handle) {
  const server = https.createServer(cert.tls, handle).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return server;
}

function serveSnow(t, server) {
  const wss = new WebSocketServer({ server });
  t.after(() => wss.close());
  wss.on("connection", (socket, req) => {
    assert.equal(req.headers.authorization, "Bearer " + token);
    assert.equal(req.headers["proxy-authorization"], undefined);
    socket.on("message", (raw) => {
      const { action, echo } = JSON.parse(raw);
      const data = action === "get_login_info" ? { user_id: self } : { online: true, good: true };
      socket.send(JSON.stringify({ status: "ok", retcode: 0, data, echo }));
    });
  });
}

test("doctor 通过同一网关完成原生 fetch、远程 WSS 和 SMTP 登录检查", async (t) => {
  const cert = localTls(t, "DNS:chatgpt.com,DNS:ws.imdot.test,DNS:smtp.imdot.test");
  const proxy = await gateway(t);
  const server = await origin(t, cert, (req, res) => {
    assert.equal(req.headers.host, "chatgpt.com");
    assert.equal(req.headers["proxy-authorization"], undefined);
    assert.equal(req.url, new URL(clientId).pathname);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({ client_id: clientId, redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
    );
  });
  serveSnow(t, server);
  const smtp = await localSmtp(t, cert.tls);
  proxy.routes.set("chatgpt.com:443", server.address().port);
  proxy.routes.set("ws.imdot.test:443", server.address().port);
  proxy.routes.set("smtp.imdot.test:465", smtp.config.port);
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", publicOrigin: "https://public.imdot.test" },
    snowluma: { url: "wss://ws.imdot.test/", selfId: self },
    mandatory: {
      email: { ...smtp.config, host: "smtp.imdot.test", port: 465 },
      rules: [{ message_type: "group", group_id: group }],
    },
  });
  const result = await child(t, "doctor", file, ["--client-mode", "cimd"], {
    ...clientEnv(cert),
    IMDOT_SMTP_PASSWORD: password,
    http_proxy: proxy.url,
  }).done;
  assert.deepEqual(
    proxy.requests.map((r) => r.endpoint),
    [...proxy.routes.keys()],
    result.stderr,
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(smtp.auth, 1);
  assert.equal(smtp.mails.length, 0);
  for (const r of proxy.requests) {
    assert.equal(r.headers.authorization, undefined);
    assert.equal(
      r.headers["proxy-authorization"],
      "Basic " + Buffer.from("fixture:proxy@pass").toString("base64"),
    );
  }
});

test("QQ 媒体下载复用地址校验与隧道，保留原主机与重定向限制", async (t) => {
  const cert = localTls(t, "DNS:gchat.qpic.cn");
  const proxy = await gateway(t);
  const server = await origin(t, cert, (req, res) => {
    assert.equal(req.headers.host, "gchat.qpic.cn");
    assert.equal(req.socket.servername, "gchat.qpic.cn");
    if (req.url.endsWith("/redirect"))
      res.writeHead(302, { Location: "https://gchat.qpic.cn/gchatpic_new/end" });
    res.end("fixture");
  });
  proxy.routes.set("93.184.216.34:443", server.address().port);
  await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { downloadQQ } from "./dist/snowluma/media.js";
    import assert from "node:assert/strict";
    const get = path => downloadQQ("https://gchat.qpic.cn/gchatpic_new/" + path, false, AbortSignal.timeout(3000));
    assert.equal((await get("image"))?.toString(), "fixture");
    assert.equal(await get("redirect"), undefined);
  `,
    ],
    { env: { ...clientEnv(cert), HTTPS_PROXY: proxy.url } },
  );
  assert.deepEqual(
    proxy.requests.map((r) => r.endpoint),
    ["93.184.216.34:443", "93.184.216.34:443"],
  );
});

test("每次签名投递重新检查 DNS，重绑定到内网的地址在 CONNECT 前被拒绝", async (t) => {
  const cert = localTls(t, "DNS:rebind.imdot.test");
  const hook = await webhook(t, cert.tls);
  const proxy = await gateway(t);
  proxy.routes.set("[2606:4700:4700::1111]:443", "eof");
  proxy.routes.set("93.184.216.34:443", Number(new URL(hook.url).port));
  const { file, snow, subscribe } = await service(t, {
    ...clientEnv(cert),
    HTTPS_PROXY: new URL(proxy.url).origin,
  });
  const reply = await subscribe("https://rebind.imdot.test/receive");
  assert.ok(reply.result, JSON.stringify(reply.error));
  assert.equal(proxy.requests[0].headers["proxy-authorization"], undefined);
  snow.send(incoming(-124, "fixture event"));
  await until(
    async () => (await status(t, file)).events.lastFailure?.reason === "blocked_address",
    "DNS revalidation",
  );
  assert.equal(hook.challenges.length, 1);
  assert.equal(hook.events.length, 0);
  assert.equal(proxy.requests.length, 2);
});

test("只读检查传递远程 WSS 所需的代理设置，本机 SDK 和 IPC 保持直连", async (t) => {
  const cert = localTls(t);
  const server = await origin(t, cert);
  serveSnow(t, server);
  const proxy = await gateway(t);
  proxy.routes.set("callback.imdot.test:443", server.address().port);
  const file = configFile(t, {
    version: 1,
    snowluma: { url: "wss://callback.imdot.test", selfId: self },
  });
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [cert.client, clientEnv(cert).NODE_OPTIONS, "scripts/verify-readonly.mjs", "-c", file],
    { env: { ...env, https_proxy: proxy.url, http_proxy: proxy.url }, timeout: 25000 },
  );
  assert.match(stdout, /PASS  MCP http/);
  assert.deepEqual(
    proxy.requests.map((r) => r.endpoint),
    ["callback.imdot.test:443"],
  );
});

test("原生 fetch 按 NO_PROXY 的主机和端口直连指定的公网检查地址", async (t) => {
  const cert = localTls(t, "DNS:gateway.imdot.test");
  const proxy = await gateway(t);
  const server = await origin(t, cert, (req, res) => {
    assert.equal(req.url, "/mcp");
    assert.equal(req.headers["proxy-authorization"], undefined);
    res.writeHead(525, { server: "cloudflare" });
    res.end();
  });
  const authority = "gateway.imdot.test:" + server.address().port;
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", publicOrigin: "https://" + authority },
  });
  const result = await child(t, "doctor", file, ["--remote"], {
    ...clientEnv(cert),
    HTTPS_PROXY: proxy.url,
    NO_PROXY: authority,
  }).done;
  assert.match(result.stderr, /Cloudflare HTTP 525/);
  assert.equal(proxy.requests.length, 0);
});

const firstV6 = "[2606:4700:4700::1111]:443";
const otherV6 = "[2606:4700:4700::1001]:443";
const firstV4 = "93.184.216.34:443";
const endpoints = (proxy) => proxy.requests.map((request) => request.endpoint);

test("双栈代理在 TLS EOF 后切换地址族，验证挑战和事件各只提交一次", async (t) => {
  const cert = localTls(t, "DNS:dual.imdot.test");
  const hook = await webhook(t, cert.tls);
  const proxy = await gateway(t);
  proxy.routes.set(firstV6, "eof");
  proxy.routes.set(firstV4, Number(new URL(hook.url).port));
  const { subscribe, snow, file } = await service(t, { ...clientEnv(cert), HTTPS_PROXY: proxy.url });
  const reply = await subscribe("https://dual.imdot.test/receive");
  assert.ok(reply.result, JSON.stringify(reply.error));
  snow.send(incoming(-125, "fixture"));
  await until(async () => (await status(t, file)).events.accepted === 1, "dual-stack delivery");
  assert.deepEqual(endpoints(proxy), [firstV6, firstV4, firstV6, firstV4]);
  assert.equal(hook.challenges.length, 1);
  assert.equal(hook.events.length, 1);
  for (const record of [hook.challenges[0], hook.events[0]]) {
    verifySigned(record, reply.result.id, key(1));
    assert.equal(record.servername, "dual.imdot.test");
    assert.equal(record.headers.host, "dual.imdot.test");
  }
});

test("IPv4 优先时通过 HTTPS 网关从 CONNECT 502 回退 IPv6", async (t) => {
  const cert = localTls(t, "DNS:reverse.imdot.test,IP:127.0.0.1");
  const hook = await webhook(t, cert.tls);
  const proxy = await gateway(t, cert.tls);
  proxy.routes.set(firstV4, "unreachable");
  proxy.routes.set(firstV6, Number(new URL(hook.url).port));
  const { subscribe } = await service(t, { ...clientEnv(cert), HTTPS_PROXY: proxy.url });
  const reply = await subscribe("https://reverse.imdot.test/receive");
  assert.ok(reply.result, JSON.stringify(reply.error));
  assert.deepEqual(endpoints(proxy), [firstV4, firstV6]);
  verifySigned(hook.challenges[0], reply.result.id, key(1));
});

test("拒绝、证书错误、POST 后断线及源站 HTTP 502 均不切换地址", async (t) => {
  const cert = localTls(t, "DNS:dual.imdot.test");
  const proxy = await gateway(t);
  const { subscribe } = await service(t, { ...clientEnv(cert), HTTPS_PROXY: proxy.url });
  const bodies = [];
  const server = await origin(t, cert, async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    bodies.push(JSON.parse(data).type);
    if (req.url === "/lost") return req.socket.destroy();
    res.writeHead(502).end();
  });
  const port = server.address().port;
  proxy.routes.set(firstV4, port);
  assert.equal((await subscribe("https://dual.imdot.test/denied")).error.data.reason, "proxy_rejected");
  assert.deepEqual(endpoints(proxy), [firstV6]);
  proxy.routes.set(firstV6, port);
  assert.equal((await subscribe("https://reverse.imdot.test/wrong")).error.data.reason, "connection_failed");
  assert.deepEqual(endpoints(proxy), [firstV6, firstV4]);
  assert.equal((await subscribe("https://dual.imdot.test/lost")).error.data.reason, "connection_failed");
  assert.equal((await subscribe("https://dual.imdot.test/status")).error.data.reason, "challenge_failed");
  assert.deepEqual(endpoints(proxy), [firstV6, firstV4, firstV6, firstV6]);
  assert.deepEqual(bodies, ["verification", "verification"]);
});

test("候选时间片覆盖 CONNECT 与 TLS，总期限取消时关闭隧道且不再尝试", async (t) => {
  const cert = localTls(t, "DNS:dual.imdot.test");
  const proxy = await gateway(t);
  const server = await origin(t, cert, (_req, res) => res.end("fixture"));
  const probe = async (ms, ok) =>
    promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import assert from "node:assert/strict";
    import {publicHttps} from "./dist/public-https.js";
    const signal=AbortSignal.timeout(${ms});
    const request=publicHttps(new URL("https://dual.imdot.test/"),{headers:{},signal},async res=>{
      let text="";
      for await(const chunk of res) text+=chunk;
      return text;
    });
    if(${ok})assert.equal(await request,"fixture");
    else await assert.rejects(request,err=>err===signal.reason);
  `,
      ],
      { env: { ...clientEnv(cert), HTTPS_PROXY: proxy.url }, timeout: 8000 },
    );
  proxy.routes.set(firstV6, "stall");
  proxy.routes.set(firstV4, "tls-stall");
  proxy.routes.set(otherV6, server.address().port);
  await probe(5000, true);
  assert.deepEqual(endpoints(proxy), [firstV6, firstV4, otherV6]);
  await until(() => !proxy.sockets.size, "stalled sockets closed");
  await probe(1500, false);
  assert.deepEqual(endpoints(proxy).slice(3), [firstV6, firstV4]);
  await until(() => !proxy.sockets.size, "parent cancellation closes TLS");
});
