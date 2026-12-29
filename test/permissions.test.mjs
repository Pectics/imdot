import test from "node:test";
import assert from "node:assert/strict";
import { parseConfig, loadConfig, writes } from "../dist/config.js";
import { catalog } from "../dist/catalog.js";
import { rpc } from "../dist/ipc.js";
import { matches, groupData } from "../dist/snowluma/filters.js";
import { decodeMessage } from "../dist/snowluma/messages.js";
import { parseSubscription } from "../dist/events/protocol.js";
import { configFile, connect } from "./support.mjs";
import { snowFixture, daemonReady, self, group, peer, incoming } from "./snowluma.mjs";
import { botId, env as botEnv } from "./telegram-fixture.mjs";
import { telegramWrites } from "../dist/telegram/config.js";
import { key } from "./notifications.mjs";

test("tools expose stable titles, native output schemas and permissions without advertising credentials", () => {
  const config = parseConfig({
    version: 1,
    snowluma: { url: "ws://localhost:1", selfId: self, writes },
    telegram: { botId, writes: telegramWrites },
  });
  const { tools } = catalog(config);
  assert.equal(tools.length, 75);
  assert.equal(new Set(tools.map((t) => t.name)).size, 75);
  for (const tool of tools) {
    assert.ok(tool.title && tool.description && tool.title.length < 80);
    assert.equal(tool.outputSchema.type, "object");
    assert.deepEqual(
      tool.outputSchema.required,
      tool.name.startsWith("telegram_") ? ["ok", "result"] : ["status", "retcode", "data"],
    );
    assert.ok(tool.annotations.openWorldHint);
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const [name, schema] of Object.entries(tool.inputSchema.properties))
      assert.ok(schema.description, tool.name + "." + name);
  }
  assert.equal(tools.filter((t) => t.annotations.readOnlyHint).length, 60);
  const restricted = parseConfig({
    version: 1,
    snowluma: { ...config.snowluma, reads: [], writes: [] },
    telegram: { botId, reads: [] },
  });
  assert.deepEqual(catalog(restricted).tools, []);
  assert.equal(catalog(restricted).events.length, 10);
  for (const reads of [["get_credentials"], ["getMe"], ["delete_msg"], ["*"]])
    assert.throws(() => parseConfig({ ...config, snowluma: { ...config.snowluma, reads } }), /reads/);
});

test("native read allowlists apply to both discovery and direct IPC, independently of writes and subscriptions", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, {
    version: 1,
    snowluma: { ...snow.config, reads: ["get_status"], writes: ["delete_msg"] },
    telegram: { botId, reads: ["getMe"] },
  });
  await daemonReady(t, file, botEnv);
  const client = await connect(t, file);
  const listed = (await client.listTools()).tools.map((t) => t.name);
  assert.deepEqual(listed, ["snowluma_get_status", "snowluma_delete_msg", "telegram_getMe"]);
  const ctx = loadConfig(file);
  for (const name of ["snowluma_get_friend_list", "telegram_getMyCommands"]) {
    await assert.rejects(client.callTool({ name, arguments: {} }), /未启用/);
    await assert.rejects(rpc(ctx, "tools/call", { name, arguments: {} }), /未授权/);
  }
  assert.equal(
    (await client.callTool({ name: "telegram_getMe", arguments: {} })).structuredContent.result.id,
    botId,
  );
  assert.equal(
    snow.calls.some((x) => x.action === "get_friend_list"),
    false,
  );
  await assert.rejects(
    rpc(ctx, "events/subscribe", {
      name: "telegram.message",
      delivery: { mode: "webhook", url: "https://callback.invalid/", secret: key(1) },
    }),
    /未启用/,
  );
});

test("QQ account switch also blocks reads before the connection heartbeat", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, { version: 1, snowluma: snow.config });
  await daemonReady(t, file);
  const client = await connect(t, file);
  snow.user = self + 1;
  const result = await client.callTool({ name: "snowluma_get_friend_list", arguments: {} });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /不匹配/);
  assert.equal(
    snow.calls.some((x) => x.action === "get_friend_list"),
    false,
  );
});

test("message-only grants check the actual message session and reject absent or contradictory identities", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, {
    version: 1,
    snowluma: {
      ...snow.config,
      writes: ["delete_msg", "set_msg_emoji_like"],
      writeTargets: { groups: [group], users: [peer] },
    },
  });
  await daemonReady(t, file);
  const client = await connect(t, file);
  const direct = { message_type: "private", user_id: peer, target_id: self };
  const chat = { message_type: "group", user_id: peer, group_id: group };
  const cases = [
    [direct, true],
    [chat, true],
    [{ ...direct, user_id: self, target_id: peer }, true],
    [{ ...direct, user_id: self, target_id: undefined }, false],
    [{ ...direct, user_id: peer + 1 }, false],
    [{ ...direct, target_id: peer }, false],
    [{ ...direct, group_id: group }, false],
    [{ ...chat, group_id: group + 1 }, false],
    [{ ...chat, self_id: self + 1 }, false],
    [{ ...chat, message_id: 999 }, false],
    [{}, false],
  ];
  const actions = [];
  snow.respond = ({ action, params }, reply) => {
    if (action === "get_msg") return reply({ ...params, ...cases[-params.message_id - 1][0] });
    actions.push(action);
    reply(null);
  };
  for (const [i, [, allowed]] of cases.entries()) {
    const name = i % 2 ? "delete_msg" : "set_msg_emoji_like";
    const result = await client.callTool({
      name: "snowluma_" + name,
      arguments: { message_id: -i - 1, ...(i % 2 ? {} : { set: true, emoji_id: "18" }) },
    });
    assert.equal(!result.isError, allowed, String(i));
  }
  assert.deepEqual(actions, ["set_msg_emoji_like", "delete_msg", "set_msg_emoji_like"]);
});

test("CQ and arrays expose the same bounded segment metadata for keyword, role and reply subscriptions", () => {
  const event = { ...incoming(-123, "ignored"), sender: { role: "admin", nickname: "SECRET_SENDER" } };
  const segments = [
    { type: "reply", data: { id: "-456" } },
    { type: "at", data: { qq: "all" } },
    { type: "image", data: { file: "SECRET_FILE", url: "https://example.invalid/" } },
    { type: "text", data: { text: "hello" } },
    { type: "forward", data: { id: "SECRET_ID" } },
    { type: "other-SECRET", data: {} },
  ];
  const cq = "[CQ:reply,id=-456][CQ:at,qq=all][CQ:image,file=SECRET_FILE]hello[CQ:forward,id=SECRET_ID]";
  const message = decodeMessage({ ...event, message: segments }, self);
  assert.deepEqual(message, decodeMessage({ ...event, message: cq }, self));
  assert.equal(groupData.safeParse(message.data).success, true);
  assert.deepEqual(message.data.segment_types, ["at", "forward", "image", "reply", "text"]);
  assert.ok(!JSON.stringify(message).includes("SECRET"));
  const filters = {
    sender_role: "admin",
    at_all: true,
    at_self: false,
    reply_to: -456,
    segment: "image",
    contains: "hello",
  };
  const { rule } = parseSubscription({
    name: "snowluma.group_message",
    arguments: filters,
    delivery: { mode: "webhook", secret: key(1), url: "https://example.invalid/" },
  });
  assert.equal(matches(rule, message), true);
  for (const bad of [
    { reply_to: 456 },
    { at_all: false },
    { at_self: true },
    { segment: "record" },
    { sender_role: "member" },
  ])
    assert.equal(matches({ ...rule, ...bad }, message), false);
  const escaped = decodeMessage(
    { ...event, message: "&#91;CQ:reply,id=-456&#93; &#91;CQ:at,qq=all&#93;" },
    self,
  );
  assert.deepEqual(escaped.data.segment_types, ["text"]);
  assert.equal(escaped.data.reply_to, undefined);
  assert.equal(escaped.data.at_all, false);
  const bad = decodeMessage({ ...event, message: [{ type: "reply", data: { id: [-456] } }] }, self);
  assert.equal(bad.data.reply_to, undefined);
});
