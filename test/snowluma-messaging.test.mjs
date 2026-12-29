import test from "node:test";
import assert from "node:assert/strict";
import { SnowLumaTools } from "../dist/snowluma/tools.js";
import { messagingActions } from "../dist/snowluma/extended/messaging.js";
import { profileActions } from "../dist/snowluma/extended/profile.js";
import { allReads as reads, allWrites as writes, toolName } from "../dist/snowluma/extended/index.js";

const selfId = 31001;
const group_id = 32001,
  user_id = 33001,
  message_id = -21;
const group = { group_id },
  user = { user_id },
  message = { message_id };
const forward = { messages: [{ type: "node", data: { content: "[CQ:at,qq=all]" } }] };
const uploaded = { message_id: 0, res_id: "r", forward_id: "f" };
const voice = { group_id, character: "character", text: "你好" };
const card = { title: "动态", desc: "详情", jump_url: "https://example.com/test" };
const examples = {
  get_unidirectional_friend_list: [{}],
  get_profile_like: [{ user_id, start: 0, count: 10 }],
  set_friend_remark: [{ user_id, remark: "" }],
  set_group_remark: [{ group_id, remark: "群" }],
  set_friends_category: [{ uin: user_id, categoryId: 0 }],
  delete_friend: [{ user_id, block: false }],
  send_like: [{ user_id, times: 3 }],
  set_input_status: [{ user_id, event_type: 0 }, {}],
  set_qq_profile: [{ nickname: "新名称", sex: 0 }],
  set_self_longnick: [{ long_nick: "" }, {}],
  set_qq_avatar: [{ file: "base64://YQ==" }],
  set_online_status: [{ status: 11, battery_status: 85 }],
  set_diy_online_status: [{ face_id: 14, wording: "看书" }],
  bot_exit: [{ confirm: "EXIT_SNOWLUMA" }],
  send_msg: [{ user_id, message: "文字" }, message],
  send_poke: [{ user_id, group_id }],
  mark_msg_as_read: [{ message_id, target_id: group_id }],
  _mark_all_as_read: [{}],
  forward_friend_single_msg: [{ message_id, user_id }, message],
  forward_group_single_msg: [{ message_id, group_id }, message],
  upload_forward_msg: [{ group_id, ...forward }, uploaded],
  upload_foward_msg: [forward, uploaded],
  send_forward_msg: [
    { user_id, ...forward, news: ["内容"] },
    { ...uploaded, message_id },
  ],
  fetch_ptt_text: [message],
  get_record_text: [message],
  fetch_emoji_like: [{ message_id, emojiId: "128077", count: 5, cookie: "more+/==" }],
  share_peer: [user],
  send_ark_share: [group],
  share_group_ex: [group],
  send_group_ark_share: [group],
  get_mini_app_ark: [{ ...card, type: "bili", pic_url: "https://example.com/cover" }],
  send_tuwen_ark: [{ ...card, group_id }],
  translate_en2zh: [{ words: ["Hello"] }],
  get_ai_characters: [group],
  get_ai_record: [voice, "https://example.com/temporary"],
  send_group_ai_record: [voice, message],
  click_inline_keyboard_button: [
    { group_id, bot_appid: 3001, msg_seq: 101, button_id: "b1", callback_data: "ok" },
    { result: 0 },
  ],
};
function backend() {
  const calls = [];
  const tools = new SnowLumaTools({ selfId, reads, writes }, async (action, params) => {
    calls.push({ action, params });
    return { status: "ok", retcode: 0, data: examples[action]?.[1] ?? null };
  });
  return { calls, call: (action, args) => tools.call({ name: toolName(action), arguments: args }) };
}

test("all profile, interaction and message calls validate and preserve their action and minimal receipts", async () => {
  const { calls, call } = backend();
  const entries = [...messagingActions, ...profileActions];
  assert.deepEqual(entries.map((t) => t.action).sort(), Object.keys(examples).sort());
  for (const { action, access } of entries) {
    const [input, data = null] = examples[action];
    const args = { ...input, ...(access === "write" && { idempotency_key: "demo_" + action }) };
    const before = structuredClone(args);
    const result = await call(action, args);
    assert.deepEqual(result.data, data, action);
    const wire = calls.at(-1);
    assert.equal(wire.action, action);
    assert.equal(Object.hasOwn(wire.params, "idempotency_key"), false);
    if (access === "write") await call(action, args);
    assert.deepEqual(args, before);
    await assert.rejects(call(action, { ...args, unreviewed: "extra" }), { code: -32602 });
  }
  assert.equal(calls.length, entries.length);
  const params = (name) => calls.find((v) => v.action === name).params;
  assert.deepEqual(params("bot_exit"), {});
  assert.deepEqual(params("send_msg"), { user_id, message: "文字", auto_escape: true });
  for (const name of ["send_forward_msg", "upload_forward_msg", "upload_foward_msg"]) {
    assert.deepEqual(params(name).messages[0].data, {
      user_id: selfId,
      nickname: String(selfId),
      content: [{ type: "text", data: { text: "[CQ:at,qq=all]" } }],
    });
  }
});

test("reject contradictory routing, hidden files, accidental profile edits and unsafe cards before submission", async () => {
  const { calls, call } = backend();
  const bad = {
    send_msg: [
      { message: "no destination" },
      { group_id, user_id, message: "ambiguous" },
      { group_id, message_type: "private", message: "mismatch" },
      { user_id, message: "[CQ:at,qq=all]", auto_escape: false },
      { user_id, message: [{ type: "at", data: { qq: user_id } }] },
      {
        group_id,
        message: [
          { type: "record", data: { file: "base64://YQ==" } },
          { type: "text", data: { text: "also" } },
        ],
      },
      { user_id, message: [{ type: "video", data: { file: "file:///tmp/local" } }] },
    ],
    send_forward_msg: [
      forward,
      { ...forward, group_id, user_id },
      { ...forward, user_id, message_type: "group" },
    ],
    upload_forward_msg: [{ messages: [{ type: "node", data: { user_id, content: "impersonation" } }] }],
    set_friends_category: [{ uin: user_id }, { uin: user_id, categoryId: 0, categoryName: "either" }],
    set_qq_profile: [{}, { sex: 4 }, { nickname: "" }],
    set_qq_avatar: [{ file: "/tmp/avatar.png" }, { file: "https://example.com/filename" }],
    set_online_status: [{ status: 0 }, { status: 11, battery_status: 101 }],
    share_peer: [
      { user_id, group_id },
      { group_id, phone_number: "1234" },
    ],
    send_tuwen_ark: [
      card,
      { ...card, user_id, group_id },
      ...[
        "file:///tmp/test",
        "https://127.0.0.1/x",
        "https://example:pass@example.com",
        "http://example.com",
      ].map((jump_url) => ({ ...card, user_id, jump_url })),
    ],
    translate_en2zh: [{ words: [] }, { words: [" ".repeat(1024)] }],
    send_like: [{ user_id, times: 99 }],
    bot_exit: [{}, { confirm: true }],
  };
  for (const [action, rows] of Object.entries(bad))
    for (const args of rows) await assert.rejects(call(action, args), { code: -32602 }, action);
  assert.equal(calls.length, 0);
});
test("poke aliases share the same cooldown across the two tool families", async () => {
  const { call, calls } = backend();
  await call("send_poke", { group_id, user_id });
  await assert.rejects(call("group_poke", { group_id, user_id }), /10 秒/);
  await call("friend_poke", { user_id });
  await assert.rejects(call("send_poke", { user_id }), /10 秒/);
  assert.equal(calls.length, 2);
});

test("ordinary text remains literal through the native JSON-array message coercion", async () => {
  const line = '  [{"type":"text","data":{"text":"nested literal"}}]  ';
  for (const [action, target] of [
    ["send_msg", user],
    ["send_group_msg", group],
    ["send_private_msg", user],
  ]) {
    const calls = [];
    const tools = new SnowLumaTools({ selfId, reads, writes }, async (name, params) => {
      calls.push({ name, params });
      return { status: "ok", retcode: 0, data: message };
    });
    for (const text of [line, "[]", "[1,2]", "[CQ:face,id=14]", "ordinary"]) {
      await tools.call({ name: toolName(action), arguments: { ...target, message: text } });
      const { params } = calls.at(-1);
      assert.equal(params.auto_escape, true);
      assert.deepEqual(
        params.message,
        text === line || text === "[]" || text === "[1,2]" ? [{ type: "text", data: { text } }] : text,
      );
    }
  }
});

test("generated voice links are not retained, and sending files shares the message limit", async () => {
  const { call, calls } = backend();
  const args = { ...voice, idempotency_key: "voice-link" };
  assert.equal((await call("get_ai_record", args)).data, "https://example.com/temporary");
  assert.deepEqual((await call("get_ai_record", args)).data, {
    generated: true,
    replayed: true,
    link_retained: false,
  });
  assert.equal(calls.length, 1);
  const methods = [];
  const tools = new SnowLumaTools({ selfId, writes }, async (action) => {
    methods.push(action);
    return { status: "ok", retcode: 0, data: action === "send_msg" ? message : { file_id: "media" } };
  });
  for (let i = 0; i < 20; i++)
    await tools.call({ name: "snowluma_upload_private_file", arguments: { user_id, file: "base64://YQ==" } });
  await assert.rejects(
    tools.call({ name: "snowluma_send_msg", arguments: { user_id, message: "also" } }),
    /20 次/,
  );
  assert.equal(methods.length, 20);
});
