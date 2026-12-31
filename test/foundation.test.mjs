import test from "node:test";
import assert from "node:assert/strict";
import { configFile, child, connect, freePort, headers, httpFrontend, post } from "./support.mjs";

test("stdio CLI + official client: no platform means no tools and no events", async (t) => {
  const file = configFile(t, { version: 1 });
  const client = await connect(t, file);
  assert.equal(client.getServerVersion().name, "imdot");
  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal(client.getServerCapabilities().events, undefined);
  await assert.rejects(client.callTool({ name: "snowluma_get_login_info", arguments: {} }), /未启用/);
});

test("Streamable HTTP CLI + SDK, auth, Origin/Host validation, discovery and method boundaries", async (t) => {
  const port = await freePort();
  const file = configFile(t, { version: 1, mcp: { port } });
  await httpFrontend(t, file);
  const client = await connect(t, file, port);
  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal((await post(port, "events/list")).body.error.code, -32601);
  assert.equal((await post(port, "tools/list", {}, { headers: {} })).status, 401);
  assert.equal(
    (await post(port, "tools/list", {}, { headers: { ...headers, Origin: "https://example.invalid" } }))
      .status,
    403,
  );
  assert.equal((await post(port, "tools/list", {}, { body: "{" })).status, 400);
  assert.equal((await post(port, "tools/list", {}, { body: "[]" })).status, 400);
  assert.equal((await post(port, "tools/list", {}, { body: "x".repeat(530_000) })).status, 413);
  const get = await fetch("http://127.0.0.1:" + port + "/mcp", { headers });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("Allow"), "POST");
});

test("HTTP discovery lists only configured SnowLuma tools and events, even without a daemon", async (t) => {
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { port },
    snowluma: { url: "ws://127.0.0.1:1", selfId: 99 },
  });
  await httpFrontend(t, file);
  const init = await post(port, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  assert.deepEqual(init.body.result.capabilities.events, {});
  const catalog = (await post(port, "events/list")).body.result.events;
  assert.deepEqual(
    catalog.map((e) => e.name),
    [
      "snowluma.group_message",
      "snowluma.private_message",
      "snowluma.group_recall",
      "snowluma.friend_recall",
      "snowluma.group_increase",
      "snowluma.group_decrease",
      "snowluma.group_ban",
      "snowluma.poke",
      "snowluma.essence",
      "snowluma.group_msg_emoji_like",
    ],
  );
  const client = await connect(t, file, port);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 53);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint));
  const result = await client.callTool({ name: "snowluma_get_login_info", arguments: {} });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /daemon/);
});

test("events/list uses the default MCP schema dialect for SnowLuma and Telegram", async (t) => {
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { port },
    snowluma: { url: "ws://127.0.0.1:1", selfId: 99 },
    telegram: { botId: 70001, polling: true, events: true },
  });
  await httpFrontend(t, file);
  const { events } = (await post(port, "events/list")).body.result;
  assert.equal(events.length, 14);
  for (const event of events) {
    for (const key of ["inputSchema", "payloadSchema"]) {
      assert.equal(event[key].type, "object", event.name + "." + key);
      assert.equal(Object.hasOwn(event[key], "$schema"), false, event.name + "." + key);
    }
  }
});

test("invalid config and missing credentials fail without printing secrets", async (t) => {
  const file = configFile(t, {
    version: 1,
    snowluma: { url: "ws://missing.example?access_token=DO_NOT_LOG", selfId: 1 },
  });
  const fail = await child(t, "mcp", file).done;
  assert.equal(fail.code, 1);
  assert.match(fail.stderr, /snowluma.url/);
  assert.doesNotMatch(fail.stderr, /DO_NOT_LOG/);
  const empty = configFile(t, { version: 1, mcp: { transport: "http" } });
  const noKey = await child(t, "mcp", empty, [], { IMDOT_MCP_TOKEN: "" }).done;
  assert.equal(noKey.code, 1);
  assert.match(noKey.stderr, /IMDOT_MCP_TOKEN/);
});

test("HTTP rejects untrusted Host, unsupported media, invalid Bearer and uninitialized batch", async (t) => {
  const { request } = await import("node:http");
  const port = await freePort();
  const file = configFile(t, { version: 1, mcp: { port } });
  await httpFrontend(t, file);
  const badHost = await new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: "/mcp",
        headers: { ...headers, Host: "untrusted.invalid" },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end("{}");
  });
  assert.equal(badHost, 403);
  assert.equal(
    (await post(port, "tools/list", {}, { headers: { ...headers, Authorization: "Bearer invalid" } })).status,
    401,
  );
  assert.equal(
    (await post(port, "tools/list", {}, { headers: { ...headers, "Content-Type": "text/plain" } })).status,
    415,
  );
  assert.equal(
    (await post(port, "tools/list", {}, { headers: { ...headers, Accept: "text/plain" } })).status,
    406,
  );
  assert.equal(
    (await post(port, "tools/list", {}, { body: '[{"jsonrpc":"2.0","method":"tools/list","id":27}]' }))
      .status,
    400,
  );
  const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(response.status, 202);
  assert.equal(await response.text(), "");
});
