import test from "node:test";
import assert from "node:assert/strict";
import { SnowLumaConnection } from "../dist/snowluma/connection.js";
import { loadConfig } from "../dist/config.js";
import { configFile, until } from "./support.mjs";
import { env, peer, self, snowFixture } from "./snowluma.mjs";

test("capture requests only after login, and retain the ticket on a pre-submission deadline", async (t) => {
  const snow = await snowFixture(t);
  t.mock.property(process, "env", { ...env });
  const config = configFile(t, {
    version: 1,
    snowluma: {
      ...snow.config,
      events: false,
      reads: ["list_pending_requests"],
      writes: ["set_friend_add_request"],
    },
  });
  const connection = new SnowLumaConnection(
    loadConfig(config).config.snowluma,
    () => assert.fail("requests are not chat messages"),
    config,
  );
  t.after(() => connection.close());
  const event = {
    time: Math.floor(Date.now() / 1000),
    post_type: "request",
    request_type: "friend",
    self_id: self,
    user_id: peer,
    flag: "fixture-request",
    comment: "fixture",
  };
  snow.onOpen = () => {
    snow.send(event);
    snow.send({ ...event, flag: "other", self_id: self + 1 });
    snow.send({ ...event, flag: "too-big", extra: "z".repeat(16500) });
  };
  snow.respond = (_, reply) => reply(null);
  connection.start();
  await until(() => connection.online, "verified login");
  const list = async () => (await connection.invoke("list_pending_requests", {})).data;
  const rows = await list();
  assert.equal(rows.length, 1);
  const decision = { user_id: peer, approval_id: rows[0].approval_id, approve: false };
  const action = "set_friend_add_request";
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  snow.beforeStatus = () => t.mock.timers.tick(snow.config.timeoutMs + 5);
  await assert.rejects(connection.invoke(action, decision), /未提交/);
  assert.equal(
    snow.calls.some((c) => c.action === action),
    false,
  );
  assert.deepEqual(await list(), rows);
  snow.beforeStatus = undefined;
  await connection.invoke(action, decision);
  assert.equal(snow.calls.filter((c) => c.action === action).length, 1);
  assert.deepEqual(await list(), []);
  for (const unknown of ["set_group_ban", "get_friend_list", "unknown_action"]) {
    await assert.rejects(connection.invoke(unknown, {}), /未授权/);
    assert.equal(
      snow.calls.some((c) => c.action === unknown),
      false,
    );
  }
});

test("oversized voice conversion is isolated from a concurrent write, the inbox and the primary socket", async (t) => {
  const snow = await snowFixture(t);
  t.mock.property(process, "env", { ...env });
  const file = configFile(t, {
    version: 1,
    snowluma: {
      ...snow.config,
      timeoutMs: 5000,
      events: false,
      reads: ["get_record", "list_pending_requests"],
      writes: ["send_private_msg"],
    },
  });
  const connection = new SnowLumaConnection(loadConfig(file).config.snowluma, () => {}, file);
  t.after(() => connection.close());
  connection.start();
  await until(() => connection.online, "main connection");
  const event = {
    time: Math.floor(Date.now() / 1000),
    post_type: "request",
    request_type: "friend",
    self_id: self,
    user_id: peer,
    flag: "from-extra",
  };
  let acknowledge;
  snow.respond = ({ action, params }, reply) => {
    if (action === "send_private_msg") {
      acknowledge = reply;
      return;
    }
    if (action === "get_record")
      return reply(
        params.out_format
          ? { base64: params.file_id === "large" ? "A".repeat(4 * 1024 * 1024) : "YQ==" }
          : { file_size: 1 },
      );
    return reply(null, 400);
  };
  snow.onOpen = (ws) => ws.send(JSON.stringify(event));
  const sent = connection.invoke("send_private_msg", { user_id: peer, message: "fixture" });
  await until(() => acknowledge, "pending write");
  assert.deepEqual((await connection.invoke("get_record", { file_id: "plain" })).data, { file_size: 1 });
  assert.equal(snow.opens, 1);
  await assert.rejects(connection.invoke("get_record", { file_id: "large", out_format: "wav" }), /4 MiB/);
  assert.equal(connection.online, true);
  acknowledge({ message_id: -32 });
  assert.equal((await sent).data.message_id, -32);
  assert.equal(
    (await connection.invoke("get_record", { file_id: "small", out_format: "wav" })).data.base64,
    "YQ==",
  );
  assert.deepEqual((await connection.invoke("list_pending_requests", {})).data, []);
  assert.equal(snow.opens, 3);
  assert.equal(connection.status.connections, 1);
  assert.equal(connection.status.pending, 0);
});
