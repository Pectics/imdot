import test from "node:test";
import assert from "node:assert/strict";
import { configFile, connect, freePort, httpFrontend } from "./support.mjs";
import { snowFixture, daemonReady, group, peer, self, token } from "./snowluma.mjs";

const groupTarget = { group_id: group };
const privateTarget = { user_id: peer };
const forwarded = { message_id: -41, res_id: "fixture-res", forward_id: "fixture-forward" };
const animated = { type: "face", data: { id: "14", large: true, resultId: "0" } };
const literal = "[CQ:at,qq=all]";
const messages = [
  { type: "node", data: { content: literal } },
  { type: "node", data: { content: [animated] } },
];
const author = { user_id: self, nickname: String(self) };
const onWire = [
  { type: "node", data: { ...author, content: [{ type: "text", data: { text: literal } }] } },
  { type: "node", data: { ...author, content: [animated] } },
];

const interactions = {
  friend_poke: { args: privateTarget, result: null },
  group_poke: { args: { ...groupTarget, ...privateTarget }, result: null },
  mark_private_msg_as_read: { args: { ...privateTarget, message_id: -2147483648 }, result: null },
  mark_group_msg_as_read: { args: { ...groupTarget, message_id: -7 }, result: null },
  send_private_forward_msg: {
    args: { ...privateTarget, messages },
    wire: { ...privateTarget, messages: onWire },
    result: forwarded,
  },
  send_group_forward_msg: {
    args: { ...groupTarget, messages },
    wire: { ...groupTarget, messages: onWire },
    result: forwarded,
  },
  send_custom_face: {
    args: { ...groupTarget, emoji_id: "abcde12345abcde12345abcde12345ab", reply_to: -7 },
    result: { message_id: -81 },
  },
};
const actions = Object.keys(interactions);
const call = (client, action, args) => client.callTool({ name: "snowluma_" + action, arguments: args });

test("every new write goes through login and status checks, then submits once across HTTP and stdio", async (t) => {
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { port },
    snowluma: { ...snow.config, events: false, writes: actions },
  });
  const daemon = await daemonReady(t, file);
  await httpFrontend(t, file);
  const stdio = await connect(t, file);
  const http = await connect(t, file, port);
  const listed = (await http.listTools()).tools.filter((tool) => !tool.annotations.readOnlyHint);
  assert.deepEqual(
    listed.map((tool) => tool.name).sort(),
    actions.map((action) => "snowluma_" + action).sort(),
  );
  await assert.rejects(call(stdio, "send_group_msg", { ...groupTarget, message: "disabled" }), /未启用/);
  snow.respond = ({ action }, reply) => reply(interactions[action].result);
  for (const [action, { args, wire = args, result }] of Object.entries(interactions)) {
    const before = snow.calls.length;
    const payload = { ...args, idempotency_key: action };
    const responses = await Promise.all([call(stdio, action, payload), call(http, action, payload)]);
    for (const response of responses) {
      assert.deepEqual(response.structuredContent, { status: "ok", retcode: 0, data: result }, action);
    }
    assert.deepEqual(
      snow.calls.slice(before).map(({ action, params }) => ({ action, params })),
      [
        { action: "get_login_info", params: {} },
        { action: "get_status", params: {} },
        { action, params: wire },
      ],
      action,
    );
    const extra = await call(http, action, { ...args, extra_parameter: "not allowed" });
    assert.equal(extra.isError, true, action);
    assert.equal(snow.calls.length, before + 3);
  }
  const sticker = { ...privateTarget, emoji_id: "saved_01" };
  assert.deepEqual((await call(stdio, "send_custom_face", sticker)).structuredContent.data, {
    message_id: -81,
  });
  assert.deepEqual(snow.calls.at(-1).params, sticker);
  snow.user = self + 1;
  const before = snow.calls.length;
  const mismatch = await call(http, "send_group_forward_msg", { ...groupTarget, messages });
  assert.equal(mismatch.isError, true);
  assert.match(mismatch.content[0].text, /未提交.*不匹配/);
  assert.deepEqual(
    snow.calls.slice(before).map((packet) => packet.action),
    ["get_login_info"],
  );
  assert.ok(!daemon.capture.stderr.includes(token));
});

test("new interaction failures preserve ambiguity across repeated calls and never resend", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, { version: 1, snowluma: { ...snow.config, events: false, writes: actions } });
  await daemonReady(t, file);
  const client = await connect(t, file);
  snow.respond = ({ action }, reply) => {
    if (action === "friend_poke") return;
    if (action === "group_poke") return reply(null, 403);
    if (action === "send_group_forward_msg") return reply({ message_id: -1, res_id: "missing-forward-id" });
    if (action === "send_private_forward_msg") return reply({ ...forwarded, res_id: "" });
    if (action === "send_custom_face") return reply({ message_id: 0 });
    return reply({ unexpected: token });
  };
  for (const [action, { args }] of Object.entries(interactions)) {
    for (let i = 0; i < 2; i++) {
      const rejected = await call(client, action, { ...args, idempotency_key: "ambiguous-" + action });
      assert.equal(rejected.isError, true, action);
      assert.match(rejected.content[0].text, action === "group_poke" ? /403/ : /未知/, action);
      assert.ok(!JSON.stringify(rejected).includes(token));
    }
    assert.equal(snow.calls.filter((packet) => packet.action === action).length, 1, action);
  }
});

test("writeTargets checks the conversation, including read anchors, reply segments and saved sticker quotes", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, {
    version: 1,
    snowluma: {
      ...snow.config,
      events: false,
      writes: [...actions, "send_group_msg", "send_private_msg"],
      writeTargets: { groups: [group], users: [peer] },
    },
  });
  await daemonReady(t, file);
  const client = await connect(t, file);
  const otherGroup = { group_id: group + 1 };
  const otherUser = { user_id: peer + 1 };
  const messagesById = {
    "-1": { message_type: "group", ...groupTarget, ...otherUser },
    "-2": { message_type: "private", ...privateTarget, target_id: self },
    "-3": { message_type: "private", user_id: self, target_id: peer },
    "-4": { message_type: "group", ...otherGroup, ...privateTarget },
  };
  snow.respond = ({ action, params }, reply) => {
    if (action === "get_msg") return reply({ ...params, self_id: self, ...messagesById[params.message_id] });
    if (action === "send_private_msg" || action === "send_group_msg") return reply({ message_id: -81 });
    return reply(interactions[action].result);
  };
  const quote = (id) => [
    { type: "reply", data: { id } },
    { type: "text", data: { text: "fixture" } },
  ];
  const blocked = [
    ["friend_poke", otherUser],
    ["group_poke", { ...otherGroup, ...privateTarget }],
    ["send_group_forward_msg", { ...otherGroup, messages }],
    ["send_private_forward_msg", { ...otherUser, messages }],
    ["mark_group_msg_as_read", { ...groupTarget, message_id: -2 }],
    ["mark_private_msg_as_read", { ...privateTarget, message_id: -1 }],
    ["send_custom_face", { ...groupTarget, emoji_id: "saved-id", reply_to: -2 }],
    ["send_custom_face", { ...otherUser, emoji_id: "saved-id" }],
    ["send_group_msg", { ...groupTarget, message: quote(-4) }],
    ["send_private_msg", { ...privateTarget, message: quote("-1") }],
  ];
  for (const [action, args] of blocked) {
    const result = await call(client, action, args);
    assert.equal(result.isError, true, action);
    assert.match(result.content[0].text, /未提交/, action);
  }
  assert.ok(snow.calls.every(({ action }) => ["get_login_info", "get_status", "get_msg"].includes(action)));
  assert.deepEqual(
    snow.calls.filter(({ action }) => action === "get_msg").map(({ params }) => params.message_id),
    [-2, -1, -2, -4, -1],
  );
  const allowed = [
    ["group_poke", { ...groupTarget, ...otherUser }],
    ["friend_poke", privateTarget],
    ["send_private_forward_msg", { ...privateTarget, messages }],
    ["send_group_forward_msg", { ...groupTarget, messages }],
    ["mark_group_msg_as_read", { ...groupTarget, message_id: -1 }],
    ["mark_private_msg_as_read", { ...privateTarget, message_id: -2 }],
    ["send_custom_face", { ...privateTarget, emoji_id: "saved-id", reply_to: -3 }],
    ["send_group_msg", { ...groupTarget, message: quote(-1) }],
    ["send_private_msg", { ...privateTarget, message: quote("-2") }],
  ];
  for (const [action, args] of allowed) {
    assert.equal((await call(client, action, args)).structuredContent?.status, "ok", action);
    assert.equal(snow.calls.at(-1).action, action);
  }
});
