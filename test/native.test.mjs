import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { configFile, child, connect, freePort, httpFrontend, post, until } from "./support.mjs";
import { snowFixture, daemonReady, status, env, group, self, token } from "./snowluma.mjs";

test("CLI daemon → forward WebSocket: live native actions through both front ends, no archive or write replay", async (t) => {
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { port },
    snowluma: { ...snow.config, writes: ["send_group_msg", "set_msg_emoji_like"], events: false },
  });
  const daemon = await daemonReady(t, file);
  const first = await httpFrontend(t, file);
  const stdio = await connect(t, file);
  const http = await connect(t, file, port);
  const names = (await http.listTools()).tools.map((t) => t.name);
  assert.equal(names.length, 55);
  assert.ok(names.includes("snowluma_set_msg_emoji_like"));
  assert.ok(!names.includes("snowluma_delete_msg"));
  assert.equal((await post(port, "events/list")).body.error.code, -32601);
  const call = (client, action, args = {}) =>
    client.callTool({ name: "snowluma_" + action, arguments: args });
  let page = 0,
    sends = 0;
  snow.respond = ({ action, params }, reply) => {
    switch (action) {
      case "get_group_msg_history":
        return reply({
          messages: [
            {
              message_id: -35,
              unknown_field: "native-" + ++page,
              message: [{ type: "image", data: { file: "xx" } }],
            },
          ],
        });
      case "get_msg":
        return setTimeout(() => reply(params), params.message_id === -1 ? 50 : 0);
      case "send_group_msg":
        return reply({ message_id: -++sends });
      case "set_msg_emoji_like":
        return reply(null);
      case "get_qzone_profile":
        return reply(null, 1200);
      case "get_group_todo_list":
        return;
      default:
        return reply(null, 404);
    }
  };
  const args = { group_id: group, message_id: -35, count: 3, reverse_order: false };
  for (const [i, client] of [stdio, http].entries()) {
    const history = await call(client, "get_group_msg_history", args);
    assert.equal(history.structuredContent.data.messages[0].unknown_field, "native-" + (i + 1));
    assert.deepEqual(snow.calls.at(-1).params, args);
  }
  const outOfOrder = await Promise.all([-1, -2].map((id) => call(stdio, "get_msg", { message_id: id })));
  assert.deepEqual(
    outOfOrder.map((r) => r.structuredContent.data.message_id),
    [-1, -2],
  );
  assert.equal((await call(http, "get_msg", { message_id: 0 })).isError, true);
  await assert.rejects(call(stdio, "delete_msg", { message_id: -1 }), /未启用/);
  assert.equal(
    (
      await call(http, "send_group_msg", {
        group_id: group,
        message: [{ type: "image", data: { file: "file:///forbidden" } }],
      })
    ).isError,
    true,
  );
  const message = [
    { type: "reply", data: { id: "-1" } },
    { type: "at", data: { qq: String(self) } },
    { type: "text", data: { text: "mock only" } },
  ];
  const payload = { group_id: group, message, idempotency_key: "fixture-key" };
  for (const client of [stdio, http]) {
    assert.equal((await call(client, "send_group_msg", payload)).structuredContent.data.message_id, -1);
  }
  assert.equal(sends, 1);
  assert.deepEqual(snow.calls.at(-1).params, { group_id: group, message });
  assert.equal((await call(http, "send_group_msg", { ...payload, group_id: 12 })).isError, true);
  await call(stdio, "send_group_msg", { group_id: group, message: "[CQ:at,qq=all]" });
  assert.deepEqual(snow.calls.at(-1).params, {
    group_id: group,
    message: "[CQ:at,qq=all]",
    auto_escape: true,
  });
  const reaction = { message_id: -1, emoji_id: "66", set: false };
  assert.equal((await call(http, "set_msg_emoji_like", reaction)).structuredContent.data, null);
  assert.deepEqual(snow.calls.at(-1).params, reaction);
  const failed = await call(stdio, "get_qzone_profile");
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /1200/);
  assert.ok(!JSON.stringify(failed).includes(token));
  const timeout = await call(http, "get_group_todo_list", { group_id: group });
  assert.equal(timeout.isError, true);
  assert.match(timeout.content[0].text, /超时/);
  assert.equal((await status(t, file)).snowluma.pending, 0);

  await first.stop();
  await stdio.close();
  await httpFrontend(t, file);
  assert.equal(
    (await post(port, "tools/call", { name: "snowluma_get_login_info" })).body.result.structuredContent.data
      .user_id,
    self,
  );
  assert.equal(snow.opens, 1);
  assert.equal(snow.authErrors, 0);
  const duplicate = await child(t, "daemon", file, [], env).done;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /已有/);
  const priorChecks = snow.calls.filter((m) => m.action === "get_status").length;
  snow.disconnect();
  await until(
    () => snow.opens === 2 && snow.calls.filter((m) => m.action === "get_status").length === priorChecks + 1,
    "automatic reconnect",
  );
  assert.equal(sends, 2);
  assert.equal((await status(t, file)).snowluma.state, "ready");
  assert.ok(!daemon.capture.stderr.includes(token));
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.mcp.port = await freePort();
  writeFileSync(file, JSON.stringify(config));
  assert.equal((await status(t, file)).snowluma.state, "ready");
  config.snowluma.selfId++;
  writeFileSync(file, JSON.stringify(config));
  assert.match((await child(t, "status", file).done).stderr, /不一致/);
});

test("QQ account mismatch or offline state prevents tool execution", async (t) => {
  const snow = await snowFixture(t);
  snow.user = 777;
  const file = configFile(t, { version: 1, snowluma: { ...snow.config, events: false } });
  const daemon = child(t, "daemon", file, [], env);
  await until(() => daemon.capture.stderr.includes("不匹配"), "account mismatch");
  const client = await connect(t, file);
  assert.equal((await client.callTool({ name: "snowluma_get_friend_list" })).isError, true);
  assert.equal(snow.calls.filter((x) => x.action === "get_friend_list").length, 0);
  snow.user = self;
  snow.online = false;
  await until(() => daemon.capture.stderr.includes("离线"), "offline state");
  assert.equal((await status(t, file)).snowluma.state, "offline");
});

test("write timeouts and malformed acknowledgements are ambiguous and never auto-retried", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, {
    version: 1,
    snowluma: {
      ...snow.config,
      events: false,
      writes: ["send_private_msg", "delete_msg"],
    },
  });
  await daemonReady(t, file);
  const client = await connect(t, file);
  const writes = [];
  snow.respond = ({ action, params }, reply) => {
    writes.push({ action, params });
    if (action === "delete_msg") return reply(null, 403);
    if (params.message === "missing") return reply({ unknown: true });
    if (params.message === "ok") return reply({ message_id: -161 });
  };
  const send = (text) =>
    client.callTool({
      name: "snowluma_send_private_msg",
      arguments: { user_id: 55555, message: text, idempotency_key: "test-" + text },
    });
  for (const body of ["missing", "timeout"]) {
    for (let i = 0; i < 2; i++) {
      const outcome = await send(body);
      assert.equal(outcome.isError, true);
      assert.match(outcome.content[0].text, /未知/);
    }
    assert.equal(writes.filter((w) => w.params.message === body).length, 1);
  }
  const success = await Promise.all([send("ok"), send("ok")]);
  assert.ok(success.every((r) => r.structuredContent.data.message_id === -161));
  assert.equal(writes.filter((w) => w.params.message === "ok").length, 1);
  const refused = await client.callTool({ name: "snowluma_delete_msg", arguments: { message_id: -161 } });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /403/);
  assert.ok(writes.every((item) => !Object.hasOwn(item.params, "idempotency_key")));
});

test("all listed SnowLuma tools map to reviewed wire actions; unknown parameters never reach QQ", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, {
    version: 1,
    snowluma: {
      ...snow.config,
      events: false,
      writes: ["send_group_msg", "send_private_msg", "set_msg_emoji_like", "delete_msg"],
    },
  });
  await daemonReady(t, file);
  const client = await connect(t, file);
  const { tools } = await client.listTools();
  const g = { group_id: group },
    u = { user_id: 333 },
    msg = { message_id: -55 };
  const inputs = {
    get_login_info: {},
    get_status: {},
    get_version_info: {},
    get_online_clients: { no_cache: false },
    can_send_image: {},
    can_send_record: {},
    get_recent_contact: {},
    get_friend_list: { with_profile: true },
    get_friends_with_category: { with_profile: true },
    get_stranger_info: u,
    nc_get_user_status: u,
    _get_friend_dress: u,
    get_collection_list: { category: 0, count: 500 },
    get_group_list: { no_cache: true },
    get_group_info: g,
    get_group_info_ex: { ...g, no_cache: true },
    get_group_detail_info: { ...g, no_cache: false },
    get_group_member_list: g,
    get_group_member_info: { ...g, ...u },
    get_group_honor_info: { ...g, type: "strong_newbie" },
    get_group_signed_list: g,
    get_msg: msg,
    get_forward_msg: { id: "forward-id" },
    get_group_msg_history: { ...g, ...msg, count: 1, reverse_order: true },
    get_friend_msg_history: { ...u, ...msg, count: 10, reverse_order: false },
    get_ptt_text: msg,
    get_msg_emoji_likes: msg,
    get_emoji_likes: { ...msg, emoji_id: "18" },
    fetch_sys_faces: { refresh: false },
    search_sys_faces: { query: "微笑" },
    fetch_face_entity: { face_id: 0, refresh: true },
    fetch_super_face_id: { face_id: 14 },
    fetch_custom_face: { count: 1 },
    fetch_custom_face_detail: { count: 10 },
    get_essence_msg_list: g,
    get_group_todo_list: g,
    _get_group_notice: g,
    get_group_file_system_info: g,
    get_group_root_files: g,
    get_group_files_by_folder: { ...g, folder_id: "/dir" },
    get_group_file_url: { ...g, file_id: "native", busid: 5 },
    get_private_file_url: { ...u, file_id: "native", file_hash: "fixture-hash" },
    get_group_album_list: g,
    get_qun_album_list: { ...g, attach_info: "album+1==" },
    get_group_album_media_list: { ...g, album_id: "album-id", attach_info: "media/2==" },
    get_qzone_profile: { target_uin: 333 },
    get_qzone_msg_list: { target_uin: 333, pos: 30, num: 10 },
    get_qzone_msg_detail: { target_uin: 333, tid: "tid", pos: 0, num: 15 },
    get_qzone_feeds: { cursor: "page+/==", count: 10 },
    get_qzone_home_feeds: { target_uin: 333, cursor: "home-page" },
    get_qzone_feed_detail: { tid: "aabbccdd0011223344556677" },
    get_qzone_public_capabilities: {},
    get_qzone_public_feeds: { cursor: "public-page" },
    send_group_msg: { ...g, message: [{ type: "face", data: { id: "1" } }] },
    send_private_msg: { ...u, message: [{ type: "text", data: { text: "only a fixture" } }] },
    set_msg_emoji_like: { ...msg, emoji_id: "18", set: true },
    delete_msg: msg,
  };
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    Object.keys(inputs)
      .map((action) => "snowluma_" + action)
      .sort(),
  );
  assert.equal(tools.filter((tool) => !tool.annotations.readOnlyHint).length, 4);
  snow.respond = ({ action }, reply) => reply(action.startsWith("send_") ? msg : { native_extension: 17 });
  const count = snow.calls.length;
  for (const [action, args] of Object.entries(inputs)) {
    const name = "snowluma_" + action;
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.structuredContent?.status, "ok", action);
    assert.equal(snow.calls.at(-1).action, action);
    assert.deepEqual(snow.calls.at(-1).params, args);
    if (!action.startsWith("send_") && !["get_login_info", "get_status"].includes(action)) {
      assert.equal(result.structuredContent.data.native_extension, 17);
    }
    const rejected = await client.callTool({ name, arguments: { ...args, extra_parameter: "not allowed" } });
    assert.equal(rejected.isError, true, name);
  }
  const guardedReads = tools.filter(
    (t) => t.annotations.readOnlyHint && !["snowluma_get_login_info", "snowluma_get_status"].includes(t.name),
  );
  assert.equal(snow.calls.length - count, tools.length + 4 * 2 + guardedReads.length);
  await assert.rejects(client.callTool({ name: "snowluma_unlisted", arguments: {} }), /未启用/);
});

test("a QQ login change on the same open connection blocks writing before the next heartbeat", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, {
    version: 1,
    snowluma: { ...snow.config, events: false, writes: ["send_private_msg"] },
  });
  await daemonReady(t, file);
  const client = await connect(t, file);
  const send = () =>
    client.callTool({
      name: "snowluma_send_private_msg",
      arguments: { user_id: 10001, message: "mock only" },
    });
  snow.user = self + 1;
  const mismatch = await send();
  assert.equal(mismatch.isError, true);
  assert.match(mismatch.content[0].text, /未提交.*不匹配/);
  assert.equal(snow.opens, 1);
  snow.user = self;
  await until(() => snow.opens === 2 && snow.calls.at(-1).action === "get_status", "re-established session");
  assert.equal((await status(t, file)).snowluma.state, "ready");
  snow.online = false;
  const offline = await send();
  assert.equal(offline.isError, true);
  assert.match(offline.content[0].text, /未提交.*离线/);
  assert.equal(snow.calls.filter((m) => m.action === "send_private_msg").length, 0);
});
