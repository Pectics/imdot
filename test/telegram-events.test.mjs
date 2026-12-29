import assert from "node:assert/strict";
import test from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import {
  decodeUpdate,
  parseTelegramRule,
  telegramEventDefinitions,
  telegramMail,
  telegramMatches,
  telegramRuleSchema,
} from "../dist/telegram/events.js";

const bot = { id: 7000000001, is_bot: true, first_name: "Bot" };
const user = { id: 6000000002, is_bot: false, first_name: "SECRET_NAME", username: "SECRET_USER" };
const group = { id: -42, type: "group", title: "SECRET_GROUP" };
const forum = { id: -1001234567890, type: "supergroup", is_forum: true, title: "SECRET_FORUM" };
const channel = { id: -1001234567891, type: "channel", title: "SECRET_CHANNEL" };
const message = {
  message_id: 50,
  date: 1700000000,
  from: user,
  chat: { id: user.id, type: "private", first_name: user.first_name },
};
const post = { message_id: 25, date: message.date, chat: channel, sender_chat: channel };
const file = { file_id: "SECRET_FILE", file_unique_id: "SECRET_UNIQUE" };
const photo = [{ ...file, width: 640, height: 480 }];
const update = (data, key = "message") => ({ update_id: 101, [key]: data });
const decode = (data, key) => decodeUpdate(update(data, key), bot.id);
const matches = (event, args) =>
  telegramMatches(parseTelegramRule("telegram." + event.telegram, args), event);

test("Telegram 事件名、订阅参数、配置规则和 webhook 载荷的字段一致", () => {
  const validator = new AjvJsonSchemaValidator();
  const kinds = ["message", "edited_message", "channel_post", "edited_channel_post"];
  assert.deepEqual(
    telegramEventDefinitions.map((d) => d.name),
    kinds.map((key) => "telegram." + key),
  );
  for (const { name, delivery, inputSchema, payloadSchema } of telegramEventDefinitions) {
    const telegram = name.slice("telegram.".length);
    const isPost = telegram.endsWith("channel_post");
    const edited = telegram.startsWith("edited_");
    const data = { ...(isPost ? post : message), text: "通知" };
    if (edited) data.edit_date = message.date + 60;
    const event = decode(data, telegram);
    assert.equal(event.telegram, telegram);
    assert.equal(event.timestamp, edited ? "2023-11-14T22:14:20.000Z" : "2023-11-14T22:13:20.000Z");
    assert.equal(event.data.date, message.date);
    assert.equal(event.data.edit_date, data.edit_date);
    assert.deepEqual(delivery, ["webhook"]);
    assert.equal(inputSchema.additionalProperties, false);
    assert.equal(payloadSchema.additionalProperties, false);
    assert.equal(inputSchema.properties.telegram, undefined);
    assert.equal("message_thread_id" in inputSchema.properties, !isPost);
    for (const field of payloadSchema.required) assert.ok(Object.hasOwn(event.data, field), field);
    for (const field of Object.keys(event.data))
      assert.ok(Object.hasOwn(payloadSchema.properties, field), field);
    const args = { chat_id: data.chat.id, chat_type: data.chat.type, contains: "通知", has_media: false };
    const input = validator.getValidator(inputSchema);
    const payload = validator.getValidator(payloadSchema);
    assert.ok(input(args).valid);
    assert.equal(input({ ...args, telegram }).valid, false);
    assert.ok(payload(event.data).valid);
    assert.equal(payload({ ...event.data, chat_type: isPost ? "private" : "channel" }).valid, false);
    const rule = parseTelegramRule(name, args);
    assert.deepEqual(rule, { telegram, ...args });
    assert.deepEqual(telegramRuleSchema.parse(rule), rule);
    assert.deepEqual(parseTelegramRule(name, undefined), { telegram });
    assert.ok(telegramMatches(rule, event));
    for (const kind of kinds) assert.equal(telegramMatches({ telegram: kind }, event), kind === telegram);
  }
  assert.equal(decode(post, "edited_channel_post").timestamp, "2023-11-14T22:13:20.000Z");
});

test("订阅只接受对应事件的扁平筛选项，错误使用 -32602 且不回显参数", () => {
  const invalid = (error) => error.code === -32602 && !error.message.includes("SECRET");
  for (const name of [
    "message",
    "telegram.",
    "telegram.constructor",
    "telegram.SECRET",
    "snowluma.group_message",
  ])
    assert.throws(() => parseTelegramRule(name, {}), invalid);
  for (const args of [
    null,
    [],
    "SECRET",
    { telegram: "message" },
    { telegram: "edited_message" },
    { chat: { id: 123 } },
    { group_id: 123 },
    { user_id: 123 },
    { message_type: "group" },
    { at_self: true },
    { SECRET: 1 },
    { chat_type: "channel" },
    { chat_type: "secret" },
    { chat_id: 0 },
    { chat_id: "-42" },
    { chat_id: -(2 ** 52) },
    { from_id: 2 ** 52 },
    { from_id: -1 },
    { sender_chat_id: 0 },
    { message_thread_id: -3 },
    { direct_messages_topic_id: 0 },
    { is_reply: 0 },
    { reply_to_message_id: 1.5 },
    { reply_to_bot: "true" },
    { contains: "" },
    { contains: "a".repeat(201) },
    { content_type: "SECRET" },
  ])
    assert.throws(() => parseTelegramRule("telegram.message", args), invalid);
  for (const args of [{ chat_type: "group" }, { message_thread_id: 2 }, { is_topic_message: true }]) {
    assert.throws(() => parseTelegramRule("telegram.channel_post", args), invalid);
    assert.equal(telegramRuleSchema.safeParse({ telegram: "channel_post", ...args }).success, false);
  }
  for (const rule of [
    {},
    { chat_id: 123 },
    { telegram: "business_message" },
    { telegram: "message", notice_type: "group_ban" },
    { telegram: "edited_message", chat_type: "channel" },
    { telegram: "message", contains: ["x"] },
  ])
    assert.equal(telegramRuleSchema.safeParse(rule).success, false);
});

test("私聊和普通群按 ID 和区分大小写的字面文本匹配，布尔值 false 生效", () => {
  for (const chat of [message.chat, group]) {
    const event = decode({ ...message, chat, text: "本次 Q.A ✓" });
    assert.deepEqual(event.data, {
      bot_id: bot.id,
      update_id: 101,
      chat_id: chat.id,
      chat_type: chat.type,
      message_id: 50,
      date: message.date,
      from_id: user.id,
      content_type: "text",
      has_media: false,
      is_topic_message: false,
      is_automatic_forward: false,
      is_reply: false,
      reply_to_bot: false,
      has_protected_content: false,
      text: "本次 Q.A ✓",
      truncated: false,
    });
    assert.ok(matches(event, { chat_id: chat.id, from_id: user.id, is_reply: false, contains: "Q.A" }));
    for (const args of [
      { chat_id: forum.id },
      { chat_type: "supergroup" },
      { from_id: bot.id },
      { content_type: "photo" },
      { contains: "QXA" },
      { contains: "q.a" },
      { has_media: true },
      { is_reply: true },
      { message_thread_id: 5 },
    ])
      assert.equal(matches(event, args), false);
  }
});

test("超级群话题、私聊话题和频道私信话题独立筛选，回复不透传原文", () => {
  for (const chat of [forum, message.chat]) {
    const event = decode({
      ...message,
      chat,
      message_thread_id: 9,
      is_topic_message: true,
      photo,
      caption: "周报",
      reply_to_message: { message_id: 11, chat, date: message.date - 1, from: bot, text: "SECRET_REPLY" },
      quote: { text: "SECRET_REPLY", position: 0 },
    });
    const args = {
      chat_id: chat.id,
      is_topic_message: true,
      message_thread_id: 9,
      content_type: "photo",
      has_media: true,
      contains: "周报",
      is_reply: true,
      reply_to_message_id: 11,
      reply_to_bot: true,
    };
    assert.ok(matches(event, args));
    for (const change of [
      { is_topic_message: false },
      { message_thread_id: 8 },
      { is_reply: false },
      { reply_to_bot: false },
      { reply_to_message_id: 12 },
      { contains: "SECRET_REPLY" },
      { has_media: false },
      { content_type: "text" },
    ])
      assert.equal(matches(event, { ...args, ...change }), false);
    assert.doesNotMatch(JSON.stringify([event, telegramMail(event, true)]), /SECRET/);
  }
  for (const topic_id of [9, 6000000003]) {
    const event = decode({
      ...message,
      chat: { ...forum, is_forum: false, is_direct_messages: true },
      direct_messages_topic: { topic_id, user },
      text: "私信",
    });
    assert.ok(matches(event, { direct_messages_topic_id: topic_id, is_topic_message: false }));
    assert.equal(matches(event, { message_thread_id: 9 }), false);
    assert.doesNotMatch(JSON.stringify(event), /SECRET/);
  }
  assert.throws(() => parseTelegramRule("telegram.message", { message_thread_id: 6000000003 }), {
    code: -32602,
  });
});

test("频道、匿名管理员和自动转发不把兼容占位用户当作作者", () => {
  const unsigned = decode(
    { message_id: 11, date: message.date, chat: channel, text: "公告" },
    "channel_post",
  );
  assert.ok(matches(unsigned, { chat_type: "channel", chat_id: channel.id }));
  assert.equal("from_id" in unsigned.data, false);
  for (const sender_chat of [channel, forum]) {
    const forwarded = sender_chat === channel;
    const event = decode({
      ...message,
      chat: forum,
      sender_chat,
      is_automatic_forward: forwarded,
      text: "转发",
      author_signature: "SECRET_SIGNATURE",
      forward_origin: { type: "hidden_user", sender_user_name: "SECRET" },
    });
    assert.ok(matches(event, { sender_chat_id: sender_chat.id, is_automatic_forward: forwarded }));
    assert.equal(matches(event, { from_id: user.id }), false);
    assert.equal(matches(event, { is_automatic_forward: !forwarded }), false);
    assert.equal("from_id" in event.data, false);
    assert.doesNotMatch(JSON.stringify([event, telegramMail(event, true)]), /SECRET/);
  }
});

test("外部回复和故事回复只标记回复，不从其他会话猜测原消息或机器人身份", () => {
  for (const fields of [
    { external_reply: { origin: { type: "user", sender_user: bot }, chat: channel, message_id: 22 } },
    { reply_to_story: { chat: channel, id: 22 } },
  ]) {
    const event = decode({ ...message, ...fields, text: "回复" });
    assert.ok(matches(event, { is_reply: true, reply_to_bot: false }));
    assert.equal(matches(event, { reply_to_message_id: 22 }), false);
    assert.doesNotMatch(JSON.stringify(event), /SECRET/);
  }
  const reply = { message_id: 0, ephemeral_message_id: 5, chat: message.chat, from: bot };
  const event = decode({ ...message, reply_to_message: reply, text: "回复临时消息" });
  assert.ok(matches(event, { is_reply: true, reply_to_bot: true }));
  assert.equal("reply_to_message_id" in event.data, false);
});

test("媒体兼容字段按原类型匹配，敏感对象只留下类型", () => {
  for (const [content_type, fields] of Object.entries({
    animation: { animation: file, document: file },
    live_photo: { live_photo: file, photo },
    photo: { photo },
    document: { document: { ...file, file_name: "SECRET.pdf" } },
    video: { video: file },
    audio: { audio: file },
    video_note: { video_note: file },
    voice: { voice: file },
    sticker: { sticker: file },
    paid_media: { paid_media: { paid_media: [file] } },
    story: { story: { chat: channel, id: 3 } },
  })) {
    const event = decode({ ...post, ...fields }, "channel_post");
    assert.ok(matches(event, { content_type, has_media: true, sender_chat_id: channel.id }));
    assert.equal(event.data.text, "");
    assert.doesNotMatch(JSON.stringify([event, telegramMail(event, true)]), /SECRET/);
  }
  for (const [content_type, fields] of Object.entries({
    contact: { contact: { phone_number: "SECRET_PHONE", first_name: user.first_name } },
    venue: { venue: { address: "SECRET_ADDRESS" }, location: { latitude: 39.123, longitude: 100.123 } },
    poll: { poll: { question: "SECRET_QUESTION" } },
    other: { passport_data: { credentials: "SECRET_TOKEN" }, web_app_data: { data: "SECRET_DATA" } },
  })) {
    const event = decode({ ...message, ...fields });
    assert.ok(matches(event, { content_type, has_media: false }));
    assert.doesNotMatch(JSON.stringify([event, telegramMail(event, true)]), /SECRET|39\.123|100\.123/);
  }
});

test("邮件须明确启用正文，预览按 UTF-16 安全截断，受保护内容不参与匹配", () => {
  const start = "正文\r\nBcc: external" + "x".repeat(2030);
  assert.equal(start.length, 2047);
  const event = decode({ ...message, text: start + "🌍SECRET_END" });
  assert.ok(matches(event, { contains: "🌍SECRET_END" }));
  assert.equal(event.data.text, start);
  assert.equal(event.data.truncated, true);
  assert.doesNotMatch(JSON.stringify(event), /SECRET/);
  const mail = telegramMail(event, true);
  assert.match(mail.subject, /^\[imdot\] Telegram /);
  assert.doesNotMatch(mail.subject, /正文|Bcc|\r|\n/);
  assert.match(mail.text, /不可信数据/);
  assert.ok(mail.text.includes(JSON.stringify(start)));
  assert.match(mail.text, /已截断/);
  assert.doesNotMatch(mail.text, /SECRET|\nBcc/);
  assert.doesNotMatch(telegramMail(event, false).text, /正文|Bcc|SECRET/);
  const exact = decode({ ...message, text: "x".repeat(2046) + "🌍" });
  assert.equal(exact.data.truncated, false);
  assert.ok(exact.data.text.endsWith("🌍"));
  const hidden = decode({ ...post, has_protected_content: true, photo, caption: "SECRET" }, "channel_post");
  assert.equal(hidden.data.has_protected_content, true);
  assert.equal(hidden.data.text, "");
  assert.equal(matches(hidden, { contains: "SECRET" }), false);
  assert.doesNotMatch(JSON.stringify([hidden, telegramMail(hidden, true)]), /SECRET/);
});

test("忽略本人、无效标识或日期、混合更新、其他 Update 类型及频道错配", () => {
  for (const kind of ["message", "edited_message", "channel_post", "edited_channel_post"]) {
    const data = kind.endsWith("channel_post") ? post : message;
    assert.equal(decode({ ...data, from: bot }, kind), undefined);
  }
  for (const invalid of [
    null,
    [],
    {},
    { message },
    { update_id: 1 },
    { update_id: -1, message },
    { update_id: 2 ** 31, message },
    { update_id: "1", message },
    update(message, "callback_query"),
    update(message, "business_message"),
    update(message, "guest_message"),
    { ...update(message), edited_message: message },
    { ...update(message), callback_query: {} },
    update(post),
    update(message, "channel_post"),
    update(null),
  ])
    assert.equal(decodeUpdate(invalid, bot.id), undefined);
  for (const invalid of [
    { from: undefined },
    { from: { id: "6" } },
    { sender_business_bot: bot },
    { message_id: 0 },
    { message_id: 1.5 },
    { message_id: 2 ** 31 },
    { date: 0 },
    { date: 2 ** 31 },
    { edit_date: 253402300800 },
    { date: Number.MAX_SAFE_INTEGER },
    { chat: { id: 0, type: "group" } },
    { chat: { id: -(2 ** 52), type: "group" } },
    { chat: { id: 1, type: "unknown" } },
    { text: {} },
    { photo: [] },
    { photo: file },
    { message_thread_id: -1 },
    { reply_to_message: { message_id: "1" } },
    { reply_to_message: { message_id: 1, chat: group, from: bot } },
  ])
    assert.equal(decode({ ...message, ...invalid }), undefined);
  for (const id of [undefined, 0, -1, "7", 2 ** 52])
    assert.equal(decodeUpdate(update(message), id), undefined);
});
