import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join, dirname } from "node:path";
import { child, configFile, connect, freePort, httpFrontend, post, until } from "./support.mjs";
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
  assert.equal((await client.listTools()).tools.length, 23);
  assert.equal((await post(port, "events/list")).body.result.events.length, 2);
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
  const port = await freePort();
  const file = configFile(t, { version: 1, mcp: { transport: "stdio", port }, snowluma: snow.config });
  const service = await waitForService(t, file);
  (await bind(port)).close();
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
