import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join, dirname } from "node:path";
import { loadConfig } from "../dist/config.js";
import { localEventDiscovery } from "../dist/mcp.js";
import { child, configFile, connect, freePort, headers, httpFrontend, post, until } from "./support.mjs";
import { env, snowFixture, status } from "./snowluma.mjs";

async function waitForService(t, file, command = "start") {
  const service = child(t, command, file, [], env);
  await until(
    () => service.capture.stderr.includes("daemon 已启动") || service.proc.exitCode !== null,
    "daemon",
  );
  assert.equal(service.proc.exitCode, null, service.capture.stderr);
  await until(async () => (await status(t, file)).snowluma.state === "ready", "QQ online");
  return service;
}

async function bind(port) {
  const listener = createServer().listen(port, "127.0.0.1");
  await once(listener, "listening");
  return listener;
}

test("start serves authenticated HTTP, QQ and event discovery together and releases both listeners on SIGINT", async (t) => {
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, { version: 1, mcp: { transport: "http", port }, snowluma: snow.config });
  const service = await waitForService(t, file);
  assert.deepEqual((await status(t, file)).mcp, {
    transport: "http",
    state: "ready",
    url: "http://127.0.0.1:" + port + "/mcp",
  });
  assert.equal((await post(port, "tools/list", {}, { headers: {} })).status, 401);
  const client = await connect(t, file, port);
  assert.equal((await client.listTools()).tools.length, 53);
  const listed = (await post(port, "events/list")).body.result.events;
  assert.equal(listed.length, 10);
  for (const era of ["modern", "legacy"]) {
    const { discovery, list } = await localEventDiscovery(loadConfig(file), era);
    assert.deepEqual(discovery.capabilities.events, {});
    assert.deepEqual(list.events, listed);
  }
  const { httpRequests } = await status(t, file);
  assert.equal(httpRequests["tools/list"].received, 1);
  assert.equal(httpRequests["events/list"].received, 1);
  assert.equal(httpRequests["events/list"].lastStatus, 200);
  assert.deepEqual(httpRequests["events/list"].lastRpc, { outcome: "success" });
  assert.ok(Date.parse(httpRequests["events/list"].lastAt));
  assert.equal(httpRequests["events/subscribe"].received, 0);
  const bad = await post(port, "events/list", {}, { headers: { ...headers, "Content-Type": "text/plain" } });
  assert.equal(bad.status, 415);
  const rejected = (await status(t, file)).httpRequests["events/list"];
  assert.equal(rejected.lastRpc.outcome, "error");
  assert.equal(rejected.lastRpc.code, bad.body.error.code);
  const call = await client.callTool({ name: "snowluma_get_status", arguments: {} });
  assert.equal(call.structuredContent.data.online, true);

  const second = await child(t, "start", file, [], env).done;
  assert.equal(second.code, 1);
  assert.match(second.stderr, /重复启动/);
  assert.equal(snow.opens, 1);
  assert.equal((await post(port, "tools/list")).status, 200);

  service.proc.kill("SIGINT");
  assert.equal((await service.done).code, 0);
  assert.ok(!existsSync(join(dirname(file), ".imdot", "daemon.sock")));
  (await bind(port)).close();
});

test("start fails cleanly before connecting to QQ if HTTP cannot be started", async (t) => {
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, { version: 1, mcp: { transport: "http", port }, snowluma: snow.config });
  const socket = join(dirname(file), ".imdot", "daemon.sock");
  const missing = await child(t, "start", file, [], { ...env, IMDOT_MCP_TOKEN: undefined }).done;
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /IMDOT_MCP_TOKEN/);
  assert.ok(!existsSync(socket));
  const listener = await bind(port);
  try {
    const conflict = await child(t, "start", file, [], env).done;
    assert.equal(conflict.code, 1);
    assert.match(conflict.stderr, new RegExp(port + " 已被占用"));
    assert.doesNotMatch(conflict.stderr, /已启动/);
    assert.equal(snow.opens, 0);
    assert.ok(!existsSync(socket));
  } finally {
    listener.close();
  }
  const service = await waitForService(t, file);
  assert.equal(snow.opens, 1);
  assert.equal((await service.stop()).code, 0);
  (await bind(port)).close();
});

test("stdio start leaves the port and protocol to the client", async (t) => {
  const snow = await snowFixture(t);
  // Hold the port during startup, so another test cannot claim it between
  // an ephemeral-port probe and our assertion that stdio didn't bind it.
  const held = await bind(0);
  t.after(() => held.close());
  const port = held.address().port;
  const file = configFile(t, { version: 1, mcp: { transport: "stdio", port }, snowluma: snow.config });
  const service = await waitForService(t, file);
  assert.equal(held.listening, true);
  assert.match(service.capture.stderr, /stdio/);
  const client = await connect(t, file);
  const call = await client.callTool({ name: "snowluma_get_status", arguments: {} });
  assert.equal(call.structuredContent.data.online, true);
  assert.equal(service.capture.stdout, "");
  await service.stop();
});

test("HTTP start works without an IM account", async (t) => {
  const port = await freePort();
  const file = configFile(t, { version: 1, mcp: { transport: "http", port } });
  const service = child(t, "start", file);
  await until(() => service.capture.stderr.includes("MCP 已启动"), "empty MCP endpoint");
  const client = await connect(t, file, port);
  assert.deepEqual((await client.listTools()).tools, []);
  assert.ok(!existsSync(join(dirname(file), ".imdot", "daemon.sock")));
  await service.stop();
});

test("standalone daemon and HTTP can still restart independently with HTTP selected", async (t) => {
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, { version: 1, mcp: { transport: "http", port }, snowluma: snow.config });
  const daemon = await waitForService(t, file, "daemon");
  const frontend = await httpFrontend(t, file);
  await frontend.stop();
  const restarted = await httpFrontend(t, file);
  assert.equal((await post(port, "tools/list")).status, 200);
  assert.equal(snow.opens, 1);
  await restarted.stop();
  await daemon.stop();
});

test("normal stop allows an in-flight HTTP write to receive its acknowledgement", async (t) => {
  const { rpc } = await import("../dist/ipc.js");
  const { loadConfig } = await import("../dist/config.js");
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", port },
    snowluma: { ...snow.config, timeoutMs: 4000, writes: ["send_private_msg"] },
  });
  const service = await waitForService(t, file);
  const ctx = loadConfig(file);
  let receipt;
  snow.respond = ({ action }, reply) => {
    assert.equal(action, "send_private_msg");
    receipt = reply;
  };
  const pending = post(port, "tools/call", {
    name: "snowluma_send_private_msg",
    arguments: { user_id: 222333, message: "PRIVATE_STOP_TEST", idempotency_key: "wait-for-receipt" },
  });
  await until(() => !!receipt, "write submitted");
  const report = await rpc(ctx, "status");
  assert.equal(report.calls.pending, 1);
  assert.ok(!JSON.stringify(report).includes("PRIVATE_STOP_TEST"));
  service.proc.kill("SIGTERM");
  await until(async () => {
    try {
      await rpc(ctx, "status");
      return false;
    } catch (error) {
      assert.match(error.message, /正在停止/);
      return true;
    }
  }, "stop started");
  receipt({ message_id: -451 });
  const result = await pending;
  assert.equal(result.body.result.structuredContent.data.message_id, -451);
  assert.equal((await service.done).code, 0);
  assert.equal(snow.calls.filter((call) => call.action === "send_private_msg").length, 1);
});
