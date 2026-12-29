import assert from "node:assert/strict";
import test from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { telegramSchema, telegramWrites, telegramWriteNames } from "../dist/telegram/config.js";
import { telegramCatalog, TelegramTools } from "../dist/telegram/tools.js";
import { botId, chatId, token } from "./telegram-fixture.mjs";

const config = (options = {}) => telegramSchema.parse({ botId, ...options });
const call = (method, args = {}) => ({ name: "telegram_" + method, arguments: args });
const chat = { chat_id: chatId };
const message = { ...chat, message_id: 11 };
const send = { ...chat, text: "原文 <b>bold?</b> [link](https://example.invalid)" };
const thumb = { type: "emoji", emoji: "👍" };
const actions = {
  sendMessage: {
    ...send,
    message_thread_id: 5,
    reply_parameters: { message_id: 11 },
    disable_notification: true,
    protect_content: true,
    link_preview_options: { is_disabled: true },
  },
  setMessageReaction: { ...message, reaction: [thumb], is_big: true },
  editMessageText: { ...message, text: "更新" },
  deleteMessage: message,
};
const reads = {
  getMe: {},
  getChat: { chat_id: "@imdot_example" },
  getChatAdministrators: { ...chat, return_bots: true },
  getChatMemberCount: chat,
  getChatMember: { ...chat, user_id: botId },
  getUserProfilePhotos: { user_id: botId, limit: 10, offset: 0 },
  getMyCommands: { language_code: "zh" },
};
function ack(method, params) {
  const result =
    method === "sendMessage" || method === "editMessageText"
      ? { message_id: params.message_id ?? 88, chat: { id: params.chat_id }, text: params.text }
      : true;
  return { ok: true, result };
}

test("Telegram defaults, strict credentials and opt-in polling and events", () => {
  assert.deepEqual(config(), {
    botId,
    tokenEnv: "IMDOT_TELEGRAM_TOKEN",
    polling: false,
    events: false,
    writes: [],
  });
  assert.deepEqual(telegramWrites, Object.keys(actions));
  assert.equal(telegramWriteNames.length, telegramWrites.length);
  const full = config({
    tokenEnv: "BOT_TOKEN",
    polling: true,
    events: true,
    callbackHosts: ["hook.example.org"],
    writeChatIds: [chatId, 42],
  });
  assert.equal(full.events, true);
  for (const invalid of [
    { botId: 0 },
    { botId: -3 },
    { botId: 1.5 },
    { botId: 2 ** 52 },
    { botId: "7" },
    { token },
    { tokenEnv: "" },
    { tokenEnv: "bot.token" },
    { apiUrl: "https://elsewhere.invalid" },
    { events: true },
    { polling: 1 },
    { callbackHosts: [] },
    { callbackHosts: ["https://example.invalid"] },
    { writes: ["*"] },
    { writes: ["setWebhook"] },
    { writeChatIds: [] },
    { writeChatIds: ["@chat"] },
    { writeChatIds: [0] },
    { writeChatIds: [-(2 ** 52)] },
  ])
    assert.equal(telegramSchema.safeParse({ botId, ...invalid }).success, false);
});

test("every advertised Telegram input schema validates with the MCP SDK", () => {
  const validator = new AjvJsonSchemaValidator();
  const examples = { ...reads, ...actions };
  for (const { name, inputSchema } of telegramCatalog(config({ writes: telegramWrites }))) {
    const method = name.slice("telegram_".length);
    const validate = validator.getValidator(inputSchema);
    const args = examples[method];
    assert.ok(validate(args).valid, name);
    assert.equal(validate({ ...args, unsupported: true }).valid, false, name);
    assert.equal(validate({ ...args, idempotency_key: "test" }).valid, telegramWrites.includes(method));
    if (telegramWrites.includes(method)) {
      assert.equal(validate({ ...args, chat_id: "@username" }).valid, false);
      assert.equal(validate({ ...args, chat_id: 0 }).valid, false);
    }
  }
});

test("Telegram catalog is read only by default and forwards reviewed native parameters", async () => {
  assert.deepEqual(telegramCatalog(), []);
  const onlyReads = telegramCatalog(config());
  assert.deepEqual(
    onlyReads.map((tool) => tool.name),
    Object.keys(reads).map((key) => "telegram_" + key),
  );
  assert.ok(onlyReads.every((tool) => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint));
  const calls = [];
  const tools = new TelegramTools(config(), async (method, params) => {
    calls.push([method, params]);
    return { ok: true, result: { unknown_native_field: method } };
  });
  for (const [method, params] of Object.entries(reads)) {
    assert.equal((await tools.call(call(method, params))).result.unknown_native_field, method);
    assert.deepEqual(calls.at(-1), [method, params]);
    await assert.rejects(tools.call(call(method, { ...params, raw: true })), { code: -32602 });
  }
  for (const method of [
    ...telegramWrites,
    "getUpdates",
    "getWebhookInfo",
    "deleteWebhook",
    "getHistory",
    "getFile",
    "getMe?x",
    "GETME",
  ])
    await assert.rejects(tools.call(call(method, actions[method])), { code: -32602 });
  for (const input of [null, {}, { name: "getMe", arguments: {} }, { ...call("getMe"), raw: true }])
    await assert.rejects(tools.call(input), { code: -32602 });
  assert.equal(calls.length, onlyReads.length);
});

test("each Telegram write permission and numeric chat allowlist are enforced independently", async () => {
  for (const write of telegramWrites) {
    const cfg = config({ writes: [write], writeChatIds: [chatId] });
    const catalog = telegramCatalog(cfg);
    assert.ok(catalog.every((tool) => tool.inputSchema.additionalProperties === false));
    const enabled = catalog.filter((tool) => !tool.annotations.readOnlyHint);
    assert.deepEqual(
      enabled.map((tool) => tool.name),
      ["telegram_" + write],
    );
    assert.equal(
      enabled[0].annotations.destructiveHint,
      ["editMessageText", "deleteMessage"].includes(write),
    );
    const calls = [];
    const tools = new TelegramTools(cfg, async (method, params) => {
      calls.push([method, params]);
      return ack(method, params);
    });
    for (const [method, params] of Object.entries(actions)) {
      if (method !== write) await assert.rejects(tools.call(call(method, params)), /未授权/);
      for (const chat_id of [1, "@imdot", String(chatId)]) {
        await assert.rejects(tools.call(call(method, { ...params, chat_id })), { code: -32602 });
      }
    }
    const params = actions[write];
    const request = call(write, { ...params, idempotency_key: "one" });
    const [first, duplicate] = await Promise.all([tools.call(request), tools.call(request)]);
    assert.deepEqual(first, ack(write, params));
    assert.deepEqual(duplicate, await tools.call(request));
    assert.equal(JSON.stringify(duplicate).includes('"text"'), false);
    assert.deepEqual(calls, [[write, params]]);
    await tools.call(call("getChat", { chat_id: 1 }));
    assert.equal(calls.length, 2);
  }
});

test("Telegram rejects cross-chat replies, extra powers, malformed IDs, text and reactions locally", async () => {
  let count = 0;
  const tools = new TelegramTools(config({ writes: telegramWrites }), async (method, params) => {
    count++;
    return ack(method, params);
  });
  for (const args of [
    { chat_id: 0 },
    { chat_id: "@username" },
    { text: "" },
    { text: "  " },
    { text: "\ud800" },
    { text: "🦊".repeat(4097) },
    { parse_mode: "HTML" },
    { message_thread_id: -1 },
    { message_thread_id: 11, direct_messages_topic_id: 12 },
    { business_connection_id: "no" },
    { reply_parameters: { message_id: 33, chat_id: chatId + 1 } },
    { reply_parameters: { message_id: 0 } },
    { reply_parameters: { message_id: 3, allow_sending_without_reply: true } },
    { allow_paid_broadcast: true },
    { idempotency_key: "bad/key" },
    { reply_markup: {} },
  ])
    await assert.rejects(tools.call(call("sendMessage", { ...send, ...args })), { code: -32602 });
  for (const reaction of [
    [thumb, thumb],
    [{ ...thumb, emoji: "👍👍" }],
    [{ type: "paid" }],
    [{ type: "emoji", emoji: "plain" }],
    [{ ...thumb, extra: 0 }],
    null,
  ])
    await assert.rejects(tools.call(call("setMessageReaction", { ...message, reaction })), { code: -32602 });
  for (const [method, args] of [
    ["editMessageText", { ...actions.editMessageText, inline_message_id: "bad" }],
    ["deleteMessage", { ...message, message_id: 0 }],
    ["getChatMember", { ...chat, user_id: -1 }],
    ["getChat", { chat_id: "1234" }],
    ["getMyCommands", { language_code: "zh-hans" }],
    ["getUserProfilePhotos", { user_id: botId, limit: 101 }],
  ])
    await assert.rejects(tools.call(call(method, args)), { code: -32602 });
  assert.equal(count, 0);
  await tools.call(
    call("sendMessage", { ...send, text: "🦊".repeat(4096), direct_messages_topic_id: botId }),
  );
  for (const reaction of [[], [thumb], [{ type: "custom_emoji", custom_emoji_id: "1234567890123456789" }]])
    await tools.call(call("setMessageReaction", { ...message, reaction }));
  assert.equal(count, 4);
});

test("Telegram rejects key reuse across actions, destinations and payloads, including ambiguous failures", async () => {
  const seen = [];
  const tools = new TelegramTools(config({ writes: telegramWrites }), async (method, params) => {
    seen.push(method);
    if (params.text === "timeout") throw new Error(token);
    if (params.text === "malformed") return { ok: true, result: { message_id: 8 } };
    return ack(method, params);
  });
  const idempotency_key = "unique-1";
  await tools.call(call("sendMessage", { ...send, idempotency_key }));
  await tools.call(call("sendMessage", { idempotency_key, text: send.text, chat_id: chatId }));
  for (const [method, args] of [
    ["sendMessage", { ...send, text: "changed" }],
    ["sendMessage", { ...send, chat_id: 2 }],
    ["sendMessage", { ...send, message_thread_id: 9 }],
    ["deleteMessage", message],
  ])
    await assert.rejects(tools.call(call(method, { ...args, idempotency_key })), /防重键/);
  for (const text of ["timeout", "malformed"]) {
    const request = call("sendMessage", { ...chat, text, idempotency_key: text });
    for (let i = 0; i < 2; i++)
      await assert.rejects(
        tools.call(request),
        (error) => /未知/.test(error.message) && !error.message.includes(token),
      );
  }
  assert.deepEqual(seen, ["sendMessage", "sendMessage", "sendMessage"]);
});

test("Telegram deduplication expires after 15 minutes and does not merge unkeyed writes", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let count = 0;
  const tools = new TelegramTools(config({ writes: ["sendMessage"] }), async (method, params) => {
    count++;
    return ack(method, params);
  });
  const request = call("sendMessage", { ...send, idempotency_key: "ttl" });
  await tools.call(request);
  now += 899_999;
  await tools.call(request);
  assert.equal(count, 1);
  now++;
  await tools.call(request);
  assert.equal(count, 2);
  await tools.call(call("sendMessage", send));
  await tools.call(call("sendMessage", send));
  assert.equal(count, 4);
});
