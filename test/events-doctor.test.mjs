import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../dist/config.js";
import { diagnoseStatus } from "../dist/events/doctor-status.js";
import { listenIpc } from "../dist/ipc.js";
import { fixture } from "./notification-server.mjs";
import { incoming, group } from "./snowluma.mjs";
import { child, configFile, post, until } from "./support.mjs";
import timeout from "./fixtures/events-status.json" with { type: "json" };

const hook = {
  NODE_OPTIONS: "--import=" + new URL("./events-doctor-hook.mjs", import.meta.url).href,
  HTTPS_PROXY: "socks5://PRIVATE_PROXY.invalid",
};
const config = {
  version: 1,
  mcp: { transport: "http", publicOrigin: "https://private.invalid" },
  snowluma: { url: "ws://127.0.0.1:9", selfId: 97153264, tokenFile: "/synthetic-token" },
};
const subscribe = "events/subscribe";
const unsubscribe = "events/unsubscribe";
function findings(status) {
  const rows = [];
  diagnoseStatus(status, (mark, text) => rows.push(mark + " " + text));
  return rows.join("\n");
}

test("doctor --events --offline uses both MCP handlers, all schemas and no credentials", async (t) => {
  const file = configFile(t, {
    ...config,
    telegram: { botId: 81234567, polling: true, events: true },
    notifications: { platforms: ["snowluma", "telegram"] },
  });
  writeFileSync(join(dirname(file), ".env"), "IMDOT_MCP_TOKEN=PRIVATE_TOKEN\n");
  const result = await child(t, "doctor", file, ["--events", "--offline"], hook).done;
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /initialize · capabilities.events/);
  assert.match(result.stdout, /server\/discover · capabilities.events · io.modelcontextprotocol\/events/);
  assert.match(result.stdout, /QQ 10、Telegram 4、imdot.notification 1/);
  assert.match(result.stdout, /2020-12.*30 项编译通过/);
  assert.doesNotMatch(result.stderr + result.stdout, /private|97153264|81234567|synthetic-token/i);
  assert.equal(existsSync(join(dirname(file), ".imdot")), false);
});

test("diagnose 20 Draft-07 roots, nested JSON Schema errors, external references and webhook descriptors", async (t) => {
  const file = configFile(t, config);
  const run = (name) =>
    child(t, "doctor", file, ["--events", "--offline"], { ...hook, IMDOT_SCHEMA_FIXTURE: name }).done;
  for (const [name, pattern] of [
    ["draft7", /20 项根 \$schema.*Draft-07.*重新扫描/],
    ["invalid", /2 项无法按 2020-12.*events\[0\].inputSchema/],
    ["webhook", /events\/list 本机发现失败.*webhook/],
  ]) {
    const result = await run(name);
    assert.equal(result.code, 1, result.stderr + result.stdout);
    assert.match(result.stdout, pattern);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_|private.invalid|unexpected doctor I\/O/);
  }
  const supported = await run("explicit");
  assert.equal(supported.code, 0, supported.stdout + supported.stderr);
});

test("notification callback policies must have a common trusted host", async (t) => {
  for (const [allowed, code] of [
    ["PRIVATE-QQ.invalid", 0],
    ["private-bot.invalid", 1],
  ]) {
    const file = configFile(t, {
      ...config,
      snowluma: { ...config.snowluma, events: false, callbackHosts: ["private-qq.invalid"] },
      telegram: { botId: 81234567, polling: true, callbackHosts: [allowed] },
      notifications: { platforms: ["telegram", "snowluma"] },
    });
    const result = await child(t, "doctor", file, ["--events", "--offline"], hook).done;
    assert.equal(result.code, code, result.stdout + result.stderr);
    assert.match(result.stdout, /QQ 0、Telegram 0、imdot.notification 1/);
    if (code) assert.match(result.stdout, /callbackHosts 没有交集/);
    assert.doesNotMatch(result.stdout + result.stderr, /private/i);
  }
});

test("offline, live and snapshot inputs stay separate and provide specific entry-point guidance", async (t) => {
  const file = configFile(t, config);
  const run = (args, path = file) => child(t, "doctor", path, args, hook).done;
  const empty = await run(["--events", "--offline"], configFile(t, { version: 1 }));
  assert.equal(empty.code, 1);
  assert.match(empty.stdout, /事件目录为空.*imdot init/);
  const missing = await run(["--events"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /无法读取常驻进程状态.*--offline/);
  assert.equal(existsSync(join(dirname(file), ".imdot")), false);
  for (const flags of [
    ["--status-stdin"],
    ["--events", "--status-stdin", "--remote"],
    ["--events", "--status-stdin", "--offline"],
    ["--events", "--client-mode", "provided"],
  ]) {
    const invalid = await run(flags);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /参数组合/);
  }
  assert.equal((await child(t, "status", file, ["--events"]).done).code, 1);
  assert.match((await run(["--help"])).stdout, /doctor --events/);
});

test("doctor reads only status via private IPC, preserves the fingerprint and hides upstream text", async (t) => {
  const file = configFile(t, config);
  const ctx = loadConfig(file);
  const requests = [];
  const server = await listenIpc(ctx, async (request) => {
    requests.push(request);
    return timeout;
  });
  t.after(() => server.close());
  const run = () => child(t, "doctor", file, ["--events"], { ...hook, IMDOT_FIXTURE_IPC: "1" }).done;
  const result = await run();
  assert.equal(result.code, 1, result.stderr + result.stdout);
  assert.match(
    result.stdout,
    /HTTP 200 · JSON-RPC error · -32015.*challenge timeout · tcp.*HTTPS_PROXY.*NO_PROXY/s,
  );
  assert.doesNotMatch(result.stdout + result.stderr, /private|97153264|unexpected/i);
  assert.deepEqual(requests, [{ method: "status", params: {} }]);
  writeFileSync(file, JSON.stringify({ ...config, snowluma: { ...config.snowluma, selfId: 82134985 } }));
  const mismatch = await run();
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.stdout, /配置不一致.*运行版本.*--status-stdin/);
  assert.doesNotMatch(mismatch.stdout + mismatch.stderr, /82134985|97153264/);
  assert.equal(requests.length, 1);
});

test("piped status distinguishes HTTP 200 from RPC failure and strips untrusted fields", async (t) => {
  const pipe = (input) =>
    child(t, "doctor", "/missing-config", ["--events", "--status-stdin"], hook, input).done;
  const data = structuredClone(timeout);
  const privateValue = "https://private.invalid/PRIVATE?token=whsec_PRIVATE";
  data.mcp = { url: privateValue };
  data.snowluma.problem = privateValue;
  data.oauth.id = privateValue;
  data.subscriptionChanges.recent[0].challenge.extra = privateValue;
  data.subscriptionChanges.recent[0].url = privateValue;
  data.httpRequests[subscribe].lastRpc.message = privateValue;
  data.events.lastFailure = { reason: privateValue };
  const result = await pipe(JSON.stringify(data));
  assert.equal(result.code, 1);
  assert.match(result.stdout, /status 快照/);
  assert.match(result.stdout, /HTTP 200 · JSON-RPC error · -32015 · timeout.*tcp.*直连/s);
  assert.doesNotMatch(result.stdout + result.stderr, /private|whsec_|missing-config|unexpected/i);
  for (const malformed of [
    privateValue,
    JSON.stringify({ ready: true, other: privateValue }),
    JSON.stringify({ ready: true, events: { subscriptions: privateValue } }),
    "x".repeat(512 * 1024 + 1),
  ]) {
    const rejected = await pipe(malformed);
    assert.equal(rejected.code, 1);
    assert.match(rejected.stderr, /解析失败|无法识别|过大/);
    assert.doesNotMatch(rejected.stdout + rejected.stderr, /private|whsec_|missing-config/i);
  }
});

test("status preserves the boundary between HTTP admission, RPC dispatch and the latest challenge", () => {
  const data = structuredClone(timeout);
  data.httpRequests[subscribe] = {
    received: 2,
    lastStatus: 400,
    lastRpc: { httpSeq: 2, outcome: "error", code: -32020, reason: "header_mismatch" },
  };
  const early = findings(data);
  assert.match(early, /HTTP 400 · JSON-RPC error · -32020.*没有可关联.*Mcp-Method.*Mcp-Name/s);
  assert.doesNotMatch(early, /challenge timeout|HTTPS_PROXY/);
  data.httpRequests[subscribe] = {
    received: 3,
    lastStatus: 200,
    lastRpc: { httpSeq: 3, outcome: "unknown" },
  };
  const unknown = findings(data);
  assert.match(unknown, /HTTP 200 · JSON-RPC unknown/);
  assert.doesNotMatch(unknown, /✓ events\/subscribe|challenge timeout/);
  data.httpRequests["events/list"] = {
    received: 1,
    lastStatus: 200,
    lastRpc: { outcome: "error", code: -32601, reason: "method_not_found" },
  };
  assert.match(findings(data), /✗ events\/list.*HTTP 200 · JSON-RPC error.*-32601.*重新扫描/);
  data.httpRequests["events/list"] = { received: 1, lastStatus: 200 };
  assert.match(findings(data), /· events\/list 最近一次 · HTTP 200 · JSON-RPC 未记录/);
  delete data.httpRequests;
  assert.match(findings(data), /独立前端或 stdio.*\n.*challenge timeout · tcp/);
});

test("callback phases, response problems, permissions and storage yield stage-specific actions", () => {
  const data = structuredClone(timeout);
  const trace = data.subscriptionChanges.recent[0];
  delete data.httpRequests;
  for (const [phase, action] of [
    ["dns", /系统 DNS.*AAAA/],
    ["tcp", /直连.*HTTPS_PROXY.*NO_PROXY/],
    ["proxy_tcp", /代理主机解析/],
    ["proxy_tls", /代理自身的证书链/],
    ["proxy_connect", /CONNECT 权限/],
    ["tls", /目标 TLS.*DNS.*SNI/],
    ["request", /响应头/],
    ["response", /回调 HTTP 状态/],
    ["challenge", /原样返回 challenge/],
  ]) {
    trace.challenge = { outcome: "failed", phase };
    assert.match(findings(data), action);
  }
  trace.challenge = { outcome: "failed", phase: "tls", route: "proxy" };
  assert.match(findings(data), /tls · 经代理 CONNECT/);
  for (const [detail, action] of [
    ["invalid_json", /JSON 对象/],
    ["mismatch", /完全相同/],
    ["http_status", /直接返回 2xx/],
    ["body_too_large", /4096/],
  ]) {
    trace.challenge = { outcome: "failed", phase: "challenge", detail, status: 200 };
    assert.match(findings(data), action);
  }
  trace.challenge = { outcome: "not_started" };
  for (const [reason, action] of [
    ["blocked_address", /callbackHosts/],
    ["invalid_filter", /inputSchema/],
    ["invalid_secret", /签名密钥格式/],
    ["grant_inactive", /OAuth 授权与配置/],
    ["store_write_failed", /磁盘空间/],
    ["store_limit", /订阅上限/],
  ]) {
    trace.reason = reason;
    assert.match(findings(data), action);
  }
  trace.reason = "constructor";
  trace.challenge = { outcome: "failed", phase: "PRIVATE", detail: "PRIVATE", route: "PRIVATE" };
  trace.platform = "PRIVATE";
  trace.effect = "PRIVATE";
  assert.doesNotMatch(findings(data), /constructor|PRIVATE/);
});

test("the most recent success and linked cancellation supersede older failed attempts", async (t) => {
  const data = structuredClone(timeout);
  const changes = data.subscriptionChanges.recent;
  changes[0].challenge = { outcome: "failed", phase: "tls" };
  changes.push({
    seq: 2,
    httpSeq: 2,
    method: subscribe,
    platform: "snowluma",
    outcome: "success",
    effect: "created",
    durationMs: 829,
    challenge: { outcome: "passed", status: 200 },
  });
  changes.push({
    seq: 3,
    httpSeq: 3,
    method: unsubscribe,
    platform: "snowluma",
    outcome: "success",
    effect: "removed",
    previousSubscribe: 2,
    challenge: { outcome: "not_required" },
  });
  data.httpRequests[subscribe] = {
    received: 2,
    lastStatus: 200,
    lastRpc: { httpSeq: 2, outcome: "success" },
  };
  data.httpRequests[unsubscribe] = {
    received: 1,
    lastStatus: 200,
    lastRpc: { httpSeq: 3, outcome: "success" },
  };
  data.events.accepted = 1;
  data.notifications = { delivery: { available: false, problem: "PRIVATE_MAIL_ERROR", accepted: 12 } };
  const result = await child(
    t,
    "doctor",
    "/unused",
    ["--events", "--status-stdin"],
    hook,
    JSON.stringify(data),
  ).done;
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /challenge passed · 回调 HTTP 200 · created · 829 ms · 已保存/);
  assert.match(result.stdout, /较早失败.*tls/);
  assert.match(result.stdout, /removed.*已取消订阅 #2/);
  assert.match(result.stdout, /当前有效订阅 0 · 累计受理 1/);
  assert.doesNotMatch(result.stdout, /✗|PRIVATE|累计受理 12|imdot.notification/);
});

test("missing entry, renewable access, other configuration, blocked and suspended queues stay distinct", () => {
  const data = {
    ready: true,
    httpRequests: { "events/list": { received: 0 } },
    subscriptionChanges: { recent: [] },
    oauth: { sessions: 1, activeAccess: 0, renewable: 1, refreshes: 2 },
  };
  let output = findings(data);
  assert.match(output, /缓存.*401/);
  assert.match(output, /云端会话或 Dot/);
  assert.match(output, /可续期授权.*refreshes/);
  assert.doesNotMatch(output, /✗/);
  data.events = { subscriptions: 1, accepted: 0 };
  assert.match(findings(data), /重启后可以从磁盘恢复订阅/);
  assert.doesNotMatch(findings(data), /明确请求订阅/);
  data.oauth = {
    sessions: 0,
    otherConfigSessions: 1,
    recent: { revokedOnReuse: "2026-12-01T08:00:00.000Z" },
  };
  data.events = {
    snowluma: { subscriptions: 1, accepted: 2, suspended: 1 },
    telegram: { subscriptions: 0, blocked: 1, pendingRemovals: 1 },
  };
  data.notifications = {
    delivery: {
      subscriptions: 1,
      accepted: 0,
      failed: 1,
      problem: "PRIVATE",
      lastFailure: { reason: "http", status: 503 },
    },
  };
  output = findings(data);
  assert.match(output, /同域名.*重新连接/);
  assert.match(output, /刷新令牌重用/);
  assert.match(output, /QQ 暂停 1/);
  assert.match(output, /Telegram 被拦截.*callbackHosts/);
  assert.match(output, /pendingRemovals 归零再重启/);
  assert.match(output, /imdot.notification 投递异常.*HTTP 503/);
  assert.doesNotMatch(output, /PRIVATE/);
});

test("doctor observes an active MCP listen and its ACK without consuming the event or changing discovery", async (t) => {
  const f = await fixture(t);
  await f.start();
  const { hook: receiver } = await f.listen();
  const conversation_id = "snowluma:group:" + group;
  const waiting = post(f.port, "tools/call", { name: "imdot_listen", arguments: { conversation_id } });
  await until(async () => (await f.status()).notifications.listen.waiting === 1, "wait registered");
  const inspect = async () => {
    const before = await f.status();
    const res = await child(t, "doctor", f.file, ["--events"], { ...hook, IMDOT_FIXTURE_IPC: "1" }).done;
    assert.equal(res.code, 0, res.stderr + res.stdout);
    const after = await f.status();
    assert.deepEqual(after.httpRequests, before.httpRequests);
    assert.deepEqual(after.subscriptionChanges, before.subscriptionChanges);
    assert.deepEqual(after.notifications.listen, before.notifications.listen);
    assert.doesNotMatch(res.stdout + res.stderr, /rcpt_|snowluma:group:|sub_|PRIVATE_|whsec_|secret-url/);
    return res.stdout;
  };
  assert.match(await inspect(), /imdot_listen · 等待 1 · 待确认 0/);
  f.snow.send(incoming(-68, "PRIVATE_MESSAGE"));
  const result = (await waiting).body.result.structuredContent;
  assert.equal(result.message_id, -68);
  assert.match(await inspect(), /待确认 1 · 未结算 1 · 已确认 0/);
  const confirmed = await post(f.port, "tools/call", {
    name: "imdot_listen",
    arguments: { conversation_id, ack: result.receipt, timeout_seconds: 0 },
  });
  assert.equal(confirmed.body.result.structuredContent.status, "acked");
  assert.match(await inspect(), /待确认 0 · 未结算 0 · 已确认 1/);
  assert.equal(receiver.events.length, 0);
  assert.equal(receiver.challenges.length, 1);
});

test("unavailable listen storage is diagnosed separately from the native delivery queue", () => {
  const data = {
    ready: false,
    notifications: {
      delivery: { subscriptions: 1, accepted: 2 },
      listen: {
        available: false,
        waiting: 0,
        held: 0,
        pending: 0,
        acked: 0,
        fallback: 0,
        failures: 1,
        receipt: "PRIVATE_TOKEN",
        problem: "PRIVATE_REASON",
      },
    },
  };
  const result = findings(data);
  assert.match(result, /imdot.notification · 当前有效订阅 1 · 累计受理 2/);
  assert.match(result, /✗ imdot_listen.*listen.sqlite/);
  assert.doesNotMatch(result, /PRIVATE/);
});
