import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { parseConfig } from "../dist/config.js";
import { eventDefinitions, eventName, parseSubscription, subscriptionId } from "../dist/events/protocol.js";
import { matches, ruleSchema } from "../dist/snowluma/filters.js";
import { decodeEvent, decodeMessage } from "../dist/snowluma/messages.js";
import { noticeMail } from "../dist/snowluma/notices.js";
import { key } from "./notifications.mjs";
import { group, incoming, peer, self } from "./snowluma.mjs";

const operator = 45678;
const time = 1770000000;
const header = { time, self_id: self, post_type: "notice" };
const operation = { group_id: group, user_id: peer, operator_id: operator };
const url = "https://example.invalid/callback";
const delivery = { mode: "webhook", url };
const subscribe = (name, args) => ({ name, arguments: args, delivery: { ...delivery, secret: key(1) } });
const poke = { notice_type: "notify", sub_type: "poke", user_id: peer, target_id: self };
const recall = { notice_type: "group_recall", ...operation, message_id: -123456 };
const extra = {
  flag: "PRIVATE_REQUEST",
  token: "PRIVATE_TOKEN",
  cookies: "PRIVATE_COOKIE",
  access_token: "PRIVATE_ACCESS",
  comment: "PRIVATE_COMMENT",
  action: "PRIVATE_ACTION",
  action_img_url: "https://private.invalid/",
  suffix: "PRIVATE_SUFFIX",
  raw_message: "PRIVATE_BODY",
  sender: { nickname: "PRIVATE_NICK" },
  likes: [{ emoji_id: "PRIVATE_EMOJI", count: 3 }],
};

test("旧消息解码、匹配和历史订阅 ID 不变", () => {
  for (const direct of [true, false]) {
    const packet = incoming(-444, "x".repeat(2048) + "tail", direct);
    const message = decodeEvent(packet, self);
    assert.deepEqual(message, decodeMessage(packet, self));
    assert.ok(matches({ message_type: packet.message_type, contains: "tail" }, message));
    assert.equal(matches({ notice_type: "group_recall" }, message), false);
    assert.equal(decodeEvent({ ...packet, post_type: "message_sent" }, self), undefined);
    assert.equal(decodeEvent({ ...packet, user_id: self }, self), undefined);
    assert.equal(decodeEvent(packet, self + 1), undefined);
  }
  // 由扩展事件目录前的 protocol.ts 生成，避免仅比较新实现的两次计算。
  for (const [kind, args, id] of [
    ["group", {}, "sub_jfLzCGZH6CJm9T4nd1gTTDqJuiT4KYXD3ARd7mkxx5I"],
    [
      "group",
      { contains: "A🌍", user_id: peer, at_self: false, group_id: group },
      "sub_b7fZ_m5L2ORgBb0jOmG2Q09d8inovkC5OJio34XTDG8",
    ],
    ["private", {}, "sub_Oip9ZoIuTZyKz00aFcZgfYb4MbCXDM0MaWxN2Oz3oGo"],
    [
      "private",
      { auto_reply: true, user_id: peer, contains: "one" },
      "sub_fjbVZigJXXIwEpyZqM67TUFonutjmDNI-LW3zRJg0oo",
    ],
  ]) {
    const { rule } = parseSubscription(subscribe("snowluma." + kind + "_message", args));
    assert.deepEqual(rule, { message_type: kind, ...args });
    assert.equal(subscriptionId(self, url, rule), id);
  }
});

const cases = [
  ["group_recall", recall, "群消息撤回"],
  ["friend_recall", { notice_type: "friend_recall", user_id: peer, message_id: -65537 }, "私聊消息撤回"],
  [
    "group_increase",
    {
      notice_type: "group_increase",
      ...operation,
      sub_type: "invite",
      invitor_id: 56789,
      invitor_status: "known",
    },
    "受邀入群",
  ],
  ["group_decrease", { notice_type: "group_decrease", ...operation, sub_type: "kick" }, "被移出群"],
  ["group_ban", { notice_type: "group_ban", ...operation, sub_type: "ban", duration: 60 }, "禁言"],
  ["poke", { ...poke, group_id: group }, "群内戳一戳"],
  ["essence", { ...recall, notice_type: "essence", sub_type: "add", message_seq: 2 }, "设为精华"],
  [
    "group_msg_emoji_like",
    { ...recall, notice_type: "group_msg_emoji_like", operator_id: peer, sub_type: "remove", message_seq: 3 },
    "表态取消",
  ],
];

test("每项通知可发现、订阅、取消及作为 Mandatory 规则，载荷与邮件只含允许的字段", () => {
  const snow = eventDefinitions.filter((d) => d.name.startsWith("snowluma."));
  assert.deepEqual(
    snow.map((d) => d.name),
    ["snowluma.group_message", "snowluma.private_message", ...cases.map(([name]) => "snowluma." + name)],
  );
  const ids = new Set();
  const rules = [];
  for (const [kind, fields, label] of cases) {
    const name = "snowluma." + kind;
    const definition = snow.find((d) => d.name === name);
    assert.deepEqual(definition.delivery, ["webhook"]);
    assert.equal(definition.inputSchema.additionalProperties, false);
    assert.equal(definition.payloadSchema.additionalProperties, false);
    const { notice_type, ...args } = fields;
    if (kind === "poke") delete args.sub_type;
    assert.ok(z.fromJSONSchema(definition.inputSchema).safeParse(args).success);
    const { rule } = parseSubscription(subscribe(name, args));
    assert.deepEqual(rule, fields);
    assert.equal(eventName(rule), name);
    rules.push(rule);
    const reversed = Object.fromEntries(Object.entries(args).reverse());
    const cancel = parseSubscription({ name, arguments: reversed, delivery }, true);
    assert.deepEqual(cancel.rule, rule);
    assert.equal(subscriptionId(self, url, rule), subscriptionId(self, url, cancel.rule));
    const broad = parseSubscription(subscribe(name)).rule;
    ids.add(subscriptionId(self, url, broad));
    const packet = { ...header, ...fields, ...extra };
    if (notice_type === "friend_recall") decodeEvent(incoming(fields.message_id, "PRIVATE_TEXT", true), self);
    assert.equal(decodeMessage(packet, self), undefined);
    const event = decodeEvent(packet, self);
    assert.deepEqual(event, {
      timestamp: new Date(time * 1000).toISOString(),
      data: { self_id: self, ...fields },
    });
    assert.ok(z.fromJSONSchema(definition.payloadSchema).safeParse(event.data).success);
    assert.ok(matches(broad, event));
    assert.ok(matches(rule, event));
    assert.equal(matches({ ...rule, user_id: peer + 1 }, event), false);
    assert.equal(matches({ message_type: "group" }, event), false);
    assert.equal(matches({ message_type: "private" }, event), false);
    for (const [other] of cases) {
      if (other !== kind)
        assert.equal(matches(parseSubscription(subscribe("snowluma." + other)).rule, event), false);
    }
    const mail = noticeMail(event);
    assert.ok(mail.subject.includes(label));
    assert.ok(mail.text.includes(event.timestamp));
    assert.doesNotMatch(mail.subject, /[\d\r\n]/);
    assert.doesNotMatch(mail.text, /PRIVATE|10203|23456|34567|45678|56789|123456|65537/);
    assert.equal(decodeEvent({ ...packet, self_id: self + 1 }, self), undefined);
  }
  assert.equal(ids.size, cases.length);
  const config = parseConfig({
    version: 1,
    snowluma: { url: "ws://127.0.0.1:1", selfId: self, events: false },
    mandatory: {
      rules,
      email: {
        owner: "a@example.invalid",
        dot: "b@example.invalid",
        host: "smtp.example.invalid",
        port: 465,
        tls: "implicit",
      },
    },
  });
  assert.deepEqual(config.mandatory.rules, rules);
});

test("仅接收已知类型，拒绝请求、错误账号、自身操作和格式错误的通知", () => {
  for (const bad of [
    null,
    [],
    {},
    42,
    ...[
      { post_type: "request", request_type: "group", flag: "PRIVATE_REQUEST" },
      { post_type: "meta_event" },
      { notice_type: "bot_status", sub_type: "offline" },
      { notice_type: "unknown" },
      { echo: "not-an-event" },
      { time: 0 },
      { time: 253402300800 },
      { time: 1.2 },
      { self_id: self + 1 },
      { self_id: String(self) },
      { group_id: 0 },
      { user_id: null },
      { operator_id: self },
      { operator_id: undefined },
      { operator_id: 0 },
      { message_id: 0 },
      { message_id: -2147483649 },
      { message_id: "1" },
    ].map((v) => ({ ...header, ...recall, ...v })),
  ])
    assert.equal(decodeEvent(bad, self), undefined);
  for (const [, fields] of cases) {
    if ("operator_id" in fields) {
      assert.equal(decodeEvent({ ...header, ...fields, operator_id: self }, self), undefined);
    }
  }
  for (const fields of [
    { notice_type: "group_increase", sub_type: "invite", user_id: self },
    { notice_type: "group_increase", sub_type: "approve", invitor_id: self },
    { notice_type: "group_increase", sub_type: "approve", invitor_status: "known", invitor_id: 0 },
    { notice_type: "group_increase", sub_type: "invite", invitor_status: "unknown", invitor_id: peer },
    { notice_type: "group_decrease", sub_type: "leave", user_id: self },
    { notice_type: "group_decrease", sub_type: "kick_me" },
    { notice_type: "group_decrease", sub_type: "other" },
    { notice_type: "group_ban", sub_type: "lift_ban", duration: 100 },
    { notice_type: "group_ban", sub_type: "ban", duration: 0 },
    { notice_type: "group_msg_emoji_like", sub_type: "add", message_id: 10 },
  ])
    assert.equal(decodeEvent({ ...header, ...operation, ...fields }, self), undefined);
});

test("他人操作可以影响本人，入群邀请人未知时不以操作者补全", () => {
  for (const fields of [
    { ...recall, user_id: self },
    { notice_type: "group_ban", sub_type: "lift_ban", duration: 0, user_id: self },
    { notice_type: "group_decrease", sub_type: "kick_me", user_id: self },
    { notice_type: "group_decrease", sub_type: "disband" },
    { notice_type: "group_decrease", sub_type: "leave", operator_id: peer },
    { notice_type: "group_increase", sub_type: "approve", invitor_id: 0, invitor_status: "unknown" },
    { notice_type: "group_increase", sub_type: "approve" },
  ]) {
    const event = decodeEvent({ ...header, ...operation, ...fields }, self);
    assert.ok(event);
    assert.ok(matches(fields, event));
    assert.equal(matches({ notice_type: "group_increase", invitor_id: operator }, event), false);
  }
});

test("戳一戳按实际发起者、被戳者和群聊或私聊范围筛选", () => {
  const direct = decodeEvent({ ...header, ...poke, sender_id: peer, ...extra }, self);
  const inGroup = decodeEvent({ ...header, ...poke, group_id: group, target_id: operator }, self);
  const rule = (args) => parseSubscription(subscribe("snowluma.poke", args)).rule;
  assert.deepEqual(direct.data, { ...poke, self_id: self, sender_id: peer });
  assert.ok(matches(rule({ scope: "private", target_self: true, user_id: peer }), direct));
  assert.ok(
    matches(rule({ scope: "group", target_self: false, group_id: group, target_id: operator }), inGroup),
  );
  assert.equal(matches(rule({ scope: "group" }), direct), false);
  assert.equal(matches(rule({ target_self: true }), inGroup), false);
  assert.equal(matches(rule({ group_id: group }), direct), false);
  assert.equal(matches(rule({ target_id: operator }), direct), false);
  assert.match(noticeMail(direct).text, /戳了戳 本人/);
  for (const bad of [
    {},
    { sender_id: self },
    { sender_id: operator },
    { sender_id: peer, target_id: operator },
    { group_id: group, user_id: self },
    { group_id: group, sender_id: self },
    { group_id: group, sub_type: "title" },
    { group_id: group, target_id: 0 },
  ])
    assert.equal(decodeEvent({ ...header, ...poke, ...bad }, self), undefined);
});

test("私聊撤回只关联本账号、本会话、近期实际收到的消息", (t) => {
  const id = -1234;
  const packet = { ...header, notice_type: "friend_recall", user_id: peer, message_id: id };
  const message = incoming(id, "PRIVATE_TEXT", true);
  decodeEvent({ ...message, post_type: "message_sent" }, self);
  decodeEvent(incoming(id, "group"), self);
  decodeMessage(message, self);
  assert.equal(decodeEvent(packet, self), undefined);
  decodeEvent(message, self);
  assert.equal(decodeEvent({ ...packet, user_id: peer + 1 }, self), undefined);
  assert.equal(decodeEvent({ ...packet, self_id: self + 1 }, self + 1), undefined);
  assert.equal(decodeEvent({ ...packet, operator_id: self }, self), undefined);
  assert.ok(decodeEvent(packet, self));
  assert.equal(decodeEvent(packet, self), undefined);
  decodeEvent(message, self);
  const later = performance.now() + 601000;
  t.mock.method(performance, "now", () => later);
  assert.equal(decodeEvent(packet, self), undefined);
});

test("私聊撤回只保留最近 2048 个标识，重复消息不会挤占容量", () => {
  const original = incoming(1, "本地合成", true);
  for (let id = 1; id <= 2049; id++) decodeEvent({ ...original, message_id: id }, self);
  decodeEvent({ ...original, message_id: 2049 }, self);
  const recall = (id) =>
    decodeEvent({ ...header, notice_type: "friend_recall", user_id: peer, message_id: id }, self);
  assert.equal(recall(1), undefined);
  assert.ok(recall(2));
  assert.ok(recall(2049));
});

test("错误类型及越界的条件在两个入口均被拒绝，不回显字段内容", () => {
  for (const [kind, args] of [
    ["group_message", { operator_id: peer }],
    ["private_message", { notice_type: "friend_recall" }],
    ["group_recall", { contains: "PRIVATE_TEXT" }],
    ["group_recall", { message_id: 0 }],
    ["friend_recall", { group_id: group }],
    ["group_increase", { sub_type: "leave" }],
    ["group_decrease", { operator_id: "1234" }],
    ["group_ban", { duration: -1 }],
    ["poke", { target_self: "true" }],
    ["poke", { sub_type: "profile_like" }],
    ["essence", { flag: "PRIVATE_REQUEST" }],
    ["group_msg_emoji_like", { sub_type: "delete" }],
    ["request", {}],
  ]) {
    const name = "snowluma." + kind;
    const tag = kind.endsWith("_message")
      ? { message_type: kind.split("_")[0] }
      : kind === "poke"
        ? { notice_type: "notify", sub_type: "poke" }
        : { notice_type: kind };
    assert.equal(ruleSchema.safeParse({ ...tag, ...args }).success, false);
    const invalid = (error) => error.code === -32602 && !error.message.includes("PRIVATE");
    assert.throws(() => parseSubscription(subscribe(name, args)), invalid);
    assert.throws(() => parseSubscription({ name, arguments: args, delivery }, true), invalid);
  }
});
