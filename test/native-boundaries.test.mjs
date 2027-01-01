import test from "node:test";
import assert from "node:assert/strict";
import { parseConfig, writes as configuredWrites } from "../dist/config.js";
import { writes, writeNames } from "../dist/snowluma/actions.js";
import { SnowLumaTools, toolCatalog } from "../dist/snowluma/tools.js";

const selfId = 10203;
const group = { group_id: 20001 };
const user = { user_id: 30001 };
const message = { message_id: -123 };
const text = (value) => ({ type: "text", data: { text: value } });
const node = (content) => ({ type: "node", data: { content } });
const at = (qq) => ({ type: "at", data: { qq } });
const reply = (id) => ({ type: "reply", data: { id } });
const face = (id, extra) => ({ type: "face", data: { id, ...extra } });
const payloads = {
  send_group_msg: { ...group, message: "group" },
  send_private_msg: { ...user, message: "private" },
  set_msg_emoji_like: { ...message, emoji_id: "14", set: true },
  delete_msg: message,
  friend_poke: user,
  group_poke: { ...group, ...user },
  mark_private_msg_as_read: { ...user, ...message },
  mark_group_msg_as_read: { ...group, ...message },
  send_private_forward_msg: { ...user, messages: [node("private")] },
  send_group_forward_msg: { ...group, messages: [node("group")] },
  send_custom_face: { ...user, emoji_id: "saved-id" },
};
const toolName = (action) => "snowluma_" + action;
const config = (enabled) => ({ selfId, writes: enabled, url: "ws://127.0.0.1:1", events: false });
function harness(enabled = writes, respond = () => null) {
  const calls = [];
  const client = new SnowLumaTools(config(enabled), async (action, params) => {
    calls.push({ action, params });
    return { status: "ok", retcode: 0, data: await respond(action, params) };
  });
  return {
    calls,
    call: (action, args) => client.call({ name: toolName(action), arguments: args }),
  };
}

test("the wizard, configuration, catalog and daemon agree on each independent write grant", async () => {
  assert.deepEqual(writes, Object.keys(payloads));
  assert.equal(configuredWrites, writes);
  assert.equal(writeNames.length, writes.length);
  assert.equal(new Set(writeNames).size, writes.length);
  assert.deepEqual(writeNames.slice(0, 4), ["发送群消息", "发送私聊消息", "表态", "撤回消息"]);
  assert.ok(writeNames.every((label) => /\p{Script=Han}/u.test(label)));
  assert.deepEqual(toolCatalog(), []);
  const readOnly = toolCatalog(config([]));
  assert.equal(readOnly.length, 53);
  assert.ok(readOnly.every((tool) => tool.annotations.readOnlyHint));
  assert.deepEqual(toolCatalog({ writes }), readOnly);
  for (const action of writes) {
    const snowluma = config([action]);
    assert.deepEqual(parseConfig({ version: 1, snowluma }).snowluma.writes, [action]);
    assert.throws(() => parseConfig({ version: 1, snowluma: { ...snowluma, selfId: undefined } }), /selfId/);
    const listed = toolCatalog(snowluma);
    assert.deepEqual(
      listed.filter((t) => t.annotations.readOnlyHint),
      readOnly,
    );
    const granted = listed.filter((t) => !t.annotations.readOnlyHint);
    assert.deepEqual(
      granted.map((t) => t.name),
      [toolName(action)],
    );
    assert.equal(granted[0].annotations.destructiveHint, action === "delete_msg");
    assert.equal(
      granted[0].annotations.idempotentHint,
      ["set_msg_emoji_like", "mark_private_msg_as_read", "mark_group_msg_as_read"].includes(action),
    );
    const { calls, call } = harness([action]);
    for (const other of writes) {
      if (action !== other) await assert.rejects(call(other, payloads[other]), /未授权/, other);
    }
    assert.equal(calls.length, 0);
  }
});

test("discovery exposes closed inputs, signed message IDs and exclusive alternatives", () => {
  const all = toolCatalog(config(writes));
  const schemas = Object.fromEntries(all.map((tool) => [tool.name.slice(9), tool.inputSchema]));
  assert.equal(new Set(all.map((tool) => tool.name)).size, 64);
  for (const tool of all) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.match(tool.name, /^snowluma_/);
    assert.match(tool.title, /^QQ · /);
    assert.ok(tool.description.trim());
    assert.doesNotMatch(tool.description, /^SnowLuma · /);
    assert.equal(tool.annotations.openWorldHint, true);
    for (const [name, field] of Object.entries(tool.inputSchema.properties)) {
      assert.ok(field.description, tool.name + "." + name);
    }
  }
  assert.deepEqual(schemas.get_msg.properties.message_id.not, { const: 0 });
  assert.equal(schemas.get_msg.properties.message_id.minimum, -2147483648);
  assert.equal(schemas.get_msg.properties.message_id.maximum, 2147483647);
  assert.deepEqual(schemas.get_forward_msg.oneOf, [{ required: ["id"] }, { required: ["message_id"] }]);
  assert.deepEqual(schemas.send_custom_face.oneOf, [{ required: ["group_id"] }, { required: ["user_id"] }]);
  assert.deepEqual(schemas.get_qzone_feeds.not, { required: ["page_num", "cursor"] });
  assert.deepEqual(schemas.mark_group_msg_as_read.required, ["group_id", "message_id"]);
  assert.deepEqual(schemas.mark_private_msg_as_read.required, ["user_id", "message_id"]);
  assert.deepEqual(schemas.group_poke.required, ["group_id", "user_id"]);
  assert.deepEqual(schemas.friend_poke.required, ["user_id"]);
  assert.deepEqual(schemas.send_group_forward_msg.properties.messages.items.properties.data.required, [
    "content",
  ]);
  for (const action of writes.slice(4)) assert.ok(schemas[action].properties.idempotency_key, action);
});

test("privileged and unbounded SDK actions cannot be selected even with every write enabled", async () => {
  const { calls, call } = harness();
  for (const action of [
    "raw",
    "query_action",
    "send_packet",
    ".send_packet",
    ".handle_quick_operation",
    "get_credentials",
    "get_csrf_token",
    "get_cookies",
    "get_clientkey",
    "get_rkey",
    "get_rkey_server",
    "request_decrypt_key",
    "check_url_safely",
    "download_file",
    "get_image",
    "get_file",
    "upload_private_file",
    "get_record",
    "get_group_admin_settings",
    "set_group_admin",
    "set_group_ban",
    "set_group_kick",
    "set_group_add_request",
    "send_like",
    "send_msg",
    "send_poke",
    "mark_msg_as_read",
    "_mark_all_as_read",
    "send_forward_msg",
    "upload_forward_msg",
    "send_tuwen_ark",
    "get_qzone_share_ark",
    "send_qzone_msg",
    "fetch_emoji_like",
  ])
    await assert.rejects(call(action, {}), /未授权/, action);
  assert.equal(calls.length, 0);
});

test("bounded native reads preserve opaque cursors, optional fields, unknown results and signed IDs", async () => {
  const { calls, call } = harness([], () => ({
    feeds: [],
    has_more: true,
    next_cursor: "next+/==",
    extra: null,
  }));
  const first = await call("get_qzone_feeds", {});
  assert.deepEqual(first.data, { feeds: [], has_more: true, next_cursor: "next+/==", extra: null });
  await call("get_qzone_feeds", { cursor: first.data.next_cursor, count: 50 });
  await call("get_qzone_feeds", { page_num: 1 });
  await call("get_qzone_home_feeds", { cursor: "x".repeat(65536) });
  await call("get_private_file_url", { ...user, file_id: "file" });
  await call("get_group_msg_history", group);
  await call("get_forward_msg", { message_id: "-2147483648" });
  await call("get_forward_msg", { message_id: 2147483647 });
  await call("get_group_album_media_list", { ...group, album_id: "a", attach_info: "opaque+/==" });
  assert.deepEqual(
    calls.map(({ params }) => params),
    [
      {},
      { cursor: "next+/==", count: 50 },
      { page_num: 1 },
      { cursor: "x".repeat(65536) },
      { ...user, file_id: "file" },
      { ...group, count: 20 },
      { message_id: "-2147483648" },
      { message_id: 2147483647 },
      { ...group, album_id: "a", attach_info: "opaque+/==" },
    ],
  );
});

test("invalid read parameters are rejected locally without reflecting untrusted values", async () => {
  const { calls, call } = harness([]);
  const inputs = {
    get_forward_msg: [
      {},
      { id: "a", ...message },
      { message_id: "0" },
      { message_id: "2147483648" },
      { id: "file:///forbidden" },
      { id: "   " },
      { id: "https://invalid.example" },
    ],
    get_msg: [{ message_id: 0 }, { message_id: 2147483648 }, { message_id: -2147483649 }],
    get_friend_msg_history: [
      { ...user, count: 101 },
      { ...user, reverse_order: 1 },
    ],
    get_group_msg_history: [
      { ...group, count: 0 },
      { ...group, message_id: 0 },
    ],
    get_friends_with_category: [{ with_profile: "yes" }],
    get_collection_list: [{ category: -1 }, { count: 0 }, { count: 501 }],
    get_group_honor_info: [{ ...group, type: "unsupported" }],
    get_group_album_media_list: [
      { ...group, album_id: "" },
      { ...group, album_id: "a", attach_info: " " },
    ],
    get_group_file_url: [
      { ...group, file_id: "id", busid: -1 },
      { ...group, file_id: "https://invalid.example" },
    ],
    get_private_file_url: [
      { ...user, file_id: "file", file_hash: "file:///a" },
      { ...user, file_hash: "hash", file_id: "file:///a" },
    ],
    get_qzone_feeds: [
      { cursor: "next", page_num: 1 },
      { cursor: "\n" },
      { cursor: "x".repeat(65537) },
      { count: 51 },
      { page_num: 0 },
      { page_num: 11 },
      { count: 101 },
    ],
    get_qzone_feed_detail: [{ tid: "g".repeat(24) }, { tid: "a".repeat(23) }, { tid: "a".repeat(25) }],
    get_qzone_home_feeds: [{ target_uin: 0 }, { cursor: "" }],
    get_qzone_msg_list: [{ num: 101 }, { pos: -1 }],
    get_qzone_msg_detail: [{ tid: "tid", num: 0 }, { tid: "" }],
    get_ptt_text: [{ ...message, file: "test" }, { message_id: 0 }],
    search_sys_faces: [{ query: " " }, { query: "x".repeat(81) }],
    fetch_face_entity: [{ face_id: -1 }, { face_id: 1.5 }],
    fetch_custom_face_detail: [{ count: 0 }, { count: 101 }],
    get_emoji_likes: [
      { ...message, emoji_id: "14", cookie: "sensitive-fixture" },
      { ...message, emoji_id: 14 },
    ],
    get_status: [{ idempotency_key: "not-a-write" }],
  };
  for (const [action, cases] of Object.entries(inputs)) {
    for (const args of cases)
      await assert.rejects(
        call(action, args),
        (error) => error.code === -32602 && !error.message.includes("sensitive-fixture"),
        action,
      );
  }
  assert.equal(calls.length, 0);
});

test("text and animated face segments use canonical SDK wire values without mutating caller data", async () => {
  const { calls, call } = harness(writes, () => message);
  const segments = [
    reply(-700),
    at(user.user_id),
    text(" " + "[CQ:at,qq=all]"),
    face(14, { large: true, resultId: "0" }),
  ];
  const input = { ...group, message: segments, idempotency_key: "normalize" };
  const before = structuredClone(input);
  await call("send_group_msg", input);
  const expected = [
    reply("-700"),
    at("30001"),
    text(" [CQ:at,qq=all]"),
    face("14", { large: true, resultId: "0" }),
  ];
  await call("send_group_msg", { ...input, message: expected });
  assert.deepEqual(calls, [{ action: "send_group_msg", params: { ...group, message: expected } }]);
  assert.deepEqual(input, before);
});

test("closed write inputs block bulk targets, spoofed authors, raw segments and hidden attachments", async () => {
  const { calls, call } = harness();
  const hidden = [
    { type: "json", data: { data: "{}" } },
    { type: "xml", data: { data: "<body/>" } },
    { type: "record", data: { file: "file:///forbidden" } },
    { type: "image", data: { file: "https://invalid.example" } },
    { type: "poke", data: { type: 1 } },
    { type: "text", data: { text: "message", url: "https://invalid.example" } },
    { type: "forward", data: { id: "arbitrary" } },
    node("nested"),
  ];
  const invalidMessages = [
    "",
    " \n",
    "before\0after",
    [text("\ud800")],
    [],
    [text("  ")],
    [reply(1)],
    [reply(0), text("t")],
    [reply("-2147483649"), text("t")],
    [text("t"), reply(1)],
    [reply(1), reply(2), text("t")],
    [at("all")],
    [at(0)],
    [at("9007199254740992")],
    [at(1), at(2), at(3), at(4)],
    [face(-1)],
    [face("2147483648")],
    [face(1, { large: false, resultId: "0" })],
    [face(1, { resultId: "no" })],
    Array(65).fill(face(0)),
    [text("x".repeat(6001)), text("x".repeat(6000))],
    ...hidden.map((segment) => [segment]),
  ];
  const invalidForwards = [
    [],
    [text("t")],
    [node("")],
    [node("\udc00")],
    [node([text("a\0b")])],
    [node([])],
    [node([text(" ")])],
    [node([reply(1)])],
    [node([at(1)])],
    [{ type: "node", data: { id: "-1" } }],
    [{ type: "node", data: { user_id: 1, nickname: "forged", content: "t" } }],
    [node([face(1, { large: false, resultId: "0" })])],
    Array(21).fill(node("t")),
    [node("x".repeat(7000)), node("x".repeat(5001))],
    [node(Array(17).fill(face("1")))],
    Array(5).fill(node(Array(13).fill(face("1")))),
    ...hidden.map((segment) => [node([segment])]),
  ];
  const inputs = {
    friend_poke: [
      { ...user, target_id: 1 },
      { ...user, times: 2 },
      { ...user, ...group },
      { user_id: [1, 2] },
    ],
    group_poke: [group, user, { ...group, user_id: "all" }, { ...user, group_id: [1, 2] }],
    mark_group_msg_as_read: [group, message, { ...group, message_id: 0 }, { ...group, ...user, ...message }],
    mark_private_msg_as_read: [
      user,
      message,
      { ...user, message_id: -2147483649 },
      { ...user, ...group, ...message },
    ],
    send_group_msg: [
      { ...payloads.send_group_msg, auto_escape: false },
      ...invalidMessages.map((message) => ({ ...group, message })),
    ],
    send_private_msg: [
      { ...user, message: [at(1)] },
      { ...user, message: [at("all")] },
    ],
    send_group_forward_msg: [
      { ...payloads.send_group_forward_msg, source: "forged" },
      ...invalidForwards.map((messages) => ({ ...group, messages })),
    ],
    send_private_forward_msg: [
      { ...payloads.send_private_forward_msg, ...group },
      ...invalidForwards.map((messages) => ({ ...user, messages })),
    ],
    send_custom_face: [
      { emoji_id: "abc" },
      { ...payloads.send_custom_face, ...group },
      { ...payloads.send_custom_face, reply_to: 0 },
      ...["", "../local", "file:///a", "https://invalid.example", "base64://abc", "x".repeat(129)].map(
        (emoji_id) => ({ ...group, emoji_id }),
      ),
    ],
  };
  for (const [action, cases] of Object.entries(inputs)) {
    for (const args of cases) await assert.rejects(call(action, args), { code: -32602 }, action);
    for (const idempotency_key of ["", "has space", "x".repeat(101)]) {
      await assert.rejects(call(action, { ...payloads[action], idempotency_key }), { code: -32602 }, action);
    }
  }
  assert.equal(calls.length, 0);
});

test("deduplication stores bounded receipts, isolates actions and expires after 15 minutes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const receipt = { ...message, res_id: "res-id", forward_id: "forward-id" };
  const { call, calls } = harness(writes, () => ({ ...receipt, private_extra: "never cache" }));
  const key = { idempotency_key: "one-intent" };
  const args = { ...payloads.send_group_forward_msg, ...key };
  const first = await call("send_group_forward_msg", args);
  assert.equal(first.data.private_extra, "never cache");
  await assert.rejects(
    call("send_private_forward_msg", { ...payloads.send_private_forward_msg, ...key }),
    /防重键/,
  );
  await assert.rejects(call("send_group_forward_msg", { ...args, messages: [node("changed")] }), /防重键/);
  await assert.rejects(call("send_group_forward_msg", { ...args, group_id: 50001 }), /防重键/);
  t.mock.timers.tick(899_999);
  assert.deepEqual((await call("send_group_forward_msg", args)).data, receipt);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await call("send_group_forward_msg", args);
  assert.equal(calls.length, 2);
});

test("poke and message burst limits apply across actions, including calls without keys, without scheduling retries", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { call, calls } = harness(writes, (action) => (action.startsWith("send_") ? message : null));
  const first = { ...user, idempotency_key: "first-poke" };
  await Promise.all([call("friend_poke", first), call("friend_poke", first)]);
  await assert.rejects(call("friend_poke", user), /10 秒/);
  await call("group_poke", { ...group, ...user });
  await assert.rejects(call("group_poke", { ...group, user_id: 1 }), /10 秒/);
  t.mock.timers.tick(10_000);
  await call("friend_poke", user);
  for (let i = 1; i <= 3; i++) await call("friend_poke", { user_id: i });
  assert.equal(calls.length, 6);
  await assert.rejects(call("group_poke", { group_id: 2, ...user }), /每分钟/);
  for (let i = 0; i < 20; i++) {
    const action = i % 2 ? "send_group_msg" : "send_custom_face";
    await call(action, payloads[action]);
  }
  const retry = { ...payloads.send_private_msg, idempotency_key: "local-limit" };
  await assert.rejects(call("send_private_msg", retry), /未提交/);
  t.mock.timers.tick(60_000);
  assert.equal(calls.length, 26);
  await call("send_private_msg", retry);
  await call("friend_poke", user);
  assert.equal(calls.length, 28);
});
