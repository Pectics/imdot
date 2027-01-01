import assert from "node:assert/strict";
import test from "node:test";
import { conversationSchema, conversationId, nativeId } from "../dist/conversation.js";
import { TelegramTools } from "../dist/telegram/tools.js";
import { telegramSchema } from "../dist/telegram/config.js";
import { connect, configFile } from "./support.mjs";
import { self, peer, group, snowFixture, daemonReady } from "./snowluma.mjs";

test("canonical conversation IDs distinguish DM, group, platform, thread and direct topic", () => {
  const schema = conversationSchema(["snowluma", "telegram"]);
  const ids = [
    [{ user_id: 4294967297 }, "snowluma:dm:4294967297"],
    [{ group_id: 20001 }, "snowluma:group:20001"],
    [{ chat_id: 4294967297 }, "telegram:dm:4294967297"],
    [{ chat_id: -20001 }, "telegram:group:-20001"],
    [{ chat_id: -9, message_thread_id: 42 }, "telegram:group:-9:thread:42"],
    [{ chat_id: -9 }, "telegram:group:-9:direct:42", 42],
    [{ chat_id: 9, message_thread_id: 12 }, "telegram:dm:9:thread:12:direct:42", 42],
  ];
  for (const [target, expected, direct] of ids) {
    assert.equal(conversationId(target, direct), expected);
    assert.equal(schema.parse(expected), expected);
  }
  for (const id of [
    "",
    "snowluma:dm:0001",
    "snowluma:dm:1\n",
    "telegram:dm:-1",
    "telegram:group:2",
    "telegram:group:-1:thread:-7",
    "snowluma:dm:%31",
    "snowluma:dm:77:thread:2",
    "telegram:dm:1:direct:1:thread:9",
    "snowluma:dm:1.0",
    "imdot:dm:2",
  ]) {
    assert.equal(schema.safeParse(id).success, false, id);
  }
  assert.equal(nativeId(2 ** 53), undefined);
  assert.equal(nativeId("91021170000123456789"), "91021170000123456789");
});

test("MCP native lists and history label the conversation, preserving strings and rejecting forged routing labels", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, { version: 1, snowluma: { ...snow.config, events: false } });
  await daemonReady(t, file);
  const client = await connect(t, file);
  const large = "9007199254740993123456789";
  const responses = {
    get_recent_contact: [
      { chat_type: 2, peer_id: String(group) },
      { chatType: 1, peerUin: large },
      { chat_type: 99, conversation_id: "forged" },
    ],
    get_group_list: [{ group_id: group, group_name: "group", conversation_id: "forged" }],
    get_friend_list: [{ user_id: peer }, { user_id: 2 ** 53, conversation_id: "forged" }],
    get_friends_with_category: [{ categoryName: "test", buddyList: [{ uin: large }] }],
    get_group_msg_history: { messages: [{ user_id: peer, message_id: -3, conversation_id: "forged" }] },
    get_friend_msg_history: {
      messages: [
        { user_id: self, message_id: -1 },
        { user_id: peer, message_id: -2 },
      ],
    },
    get_msg: { message_id: -1, message_type: "private", user_id: self, target_id: peer },
  };
  snow.respond = ({ action }, reply) => reply(responses[action]);
  async function read(action, args = {}) {
    const result = await client.callTool({ name: "snowluma_" + action, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.doesNotMatch(JSON.stringify(result), /forged/);
    return result.structuredContent.data;
  }
  const g = "snowluma:group:" + group;
  const dm = "snowluma:dm:" + peer;
  assert.deepEqual(
    (await read("get_recent_contact")).map((x) => x.conversation_id),
    [g, "snowluma:dm:" + large, undefined],
  );
  assert.deepEqual((await read("get_group_list"))[0], {
    group_id: group,
    group_name: "group",
    conversation_id: g,
  });
  assert.deepEqual(
    (await read("get_friend_list")).map((x) => x.conversation_id),
    [dm, undefined],
  );
  assert.equal(
    (await read("get_friends_with_category"))[0].buddyList[0].conversation_id,
    "snowluma:dm:" + large,
  );
  const history = await read("get_group_msg_history", { group_id: group });
  assert.equal(history.conversation_id, g);
  assert.equal(history.messages[0].conversation_id, g);
  assert.deepEqual(
    (await read("get_friend_msg_history", { user_id: peer })).messages.map((x) => x.conversation_id),
    [dm, dm],
  );
  assert.equal((await read("get_msg", { message_id: -1 })).conversation_id, dm);
  assert.ok(snow.calls.every(({ params }) => !("conversation_id" in params)));
});

test("Telegram getChat resolves usernames to the returned native ID", async () => {
  const tools = new TelegramTools(telegramSchema.parse({ botId: 9 }), async (_method, params) => ({
    ok: true,
    result: {
      id: params.chat_id === "@example" ? "-1000000000000123" : params.chat_id,
      conversation_id: "forged",
    },
  }));
  for (const [chat_id, id] of [
    ["@example", "telegram:group:-1000000000000123"],
    [567, "telegram:dm:567"],
  ]) {
    const response = await tools.call({ name: "telegram_getChat", arguments: { chat_id } });
    assert.equal(response.result.conversation_id, id);
  }
});
