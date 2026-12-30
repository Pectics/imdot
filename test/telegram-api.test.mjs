import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { inspect } from "node:util";
import { TelegramApi } from "../dist/telegram/api.js";
import { telegramSchema, telegramWrites } from "../dist/telegram/config.js";
import { TelegramConnection } from "../dist/telegram/connection.js";
import { TelegramTools } from "../dist/telegram/tools.js";
import { until } from "./support.mjs";
import { botId, chatId, context, fixture, ok, token } from "./telegram-fixture.mjs";

const endpoint = "https://api.telegram.org/bot" + token;
const chat = { chat_id: chatId };
const send = { ...chat, text: "hello" };
const message = { ...chat, message_id: 14 };
const refused = (error_code, status = error_code) =>
  Response.json(
    { ok: false, error_code, description: endpoint, parameters: { migrate_to_chat_id: 7 } },
    { status },
  );

function safe(value) {
  const text = inspect(value, { depth: null });
  for (const sensitive of [token, token.split(":")[1], "api.telegram.org/bot", "private-detail"])
    assert.equal(text.includes(sensitive), false);
  return true;
}

function setup(t, options = {}) {
  const { ctx, config } = context(t);
  const settings = telegramSchema.parse({ ...config, ...options });
  const state = fixture(t);
  const connection = new TelegramConnection(settings, assert.fail, ctx);
  t.after(() => connection.close());
  const tools = new TelegramTools(settings, (method, args) => connection.invoke(method, args));
  const call = (method, args) => tools.call({ name: "telegram_" + method, arguments: args });
  return { connection, ctx, state, call };
}

test("Telegram transport fixes host, path, POST and redirect policy and keeps credentials private", async () => {
  const controller = new AbortController();
  let calls = 0;
  const api = new TelegramApi(token, async (url, init) => {
    calls++;
    assert.equal(url, endpoint + "/getMe");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.equal(init.body, "{}");
    assert.equal(init.signal, controller.signal);
    assert.deepEqual(init.headers, { "Content-Type": "application/json" });
    return ok({ id: botId, is_bot: true });
  });
  safe(api);
  assert.deepEqual(await api.call("getMe", {}, controller.signal), {
    ok: true,
    result: { id: botId, is_bot: true },
  });
  for (const bad of [
    "123:",
    "bad",
    token + "/deleteWebhook",
    token + "?raw",
    token + "#raw",
    token + "\n",
    token + "%2F",
    "@" + token,
  ])
    assert.throws(
      () => new TelegramApi(bad),
      (error) => safe(error) && /令牌格式/.test(error.message),
    );
  for (const bad of ["getMe/..", "getMe?x", "deleteWebhook", "setWebhook", "sendmessage", "getMe\n"])
    await assert.rejects(api.call(bad, {}, controller.signal), /未知/);
  assert.equal(calls, 1);
});

test("verify checks only identity unless polling is configured, requires is_bot and never consumes updates", async (t) => {
  const { connection, state, ctx } = setup(t);
  state.webhook = "https://private-detail.invalid/" + token;
  await connection.verify();
  for (const bot of [
    { id: botId + 1, is_bot: true },
    { id: botId },
    { id: botId, is_bot: false },
    { id: String(botId), is_bot: true },
  ]) {
    state.bot = bot;
    await assert.rejects(connection.verify(), /botId/);
  }
  assert.ok(state.calls.every(({ method }) => method === "getMe"));
  assert.equal(connection.online, false);
  assert.equal(existsSync(ctx.dir), false);
});

test("Telegram tool results and errors never expose reflected tokens, redirects, server details or fetch errors", async (t) => {
  const { connection, state, call } = setup(t);
  connection.start();
  connection.start();
  await until(() => connection.online, "getMe");
  assert.deepEqual(state.calls, [{ method: "getMe", params: {} }]);
  state.respond = () =>
    new Response(
      JSON.stringify({
        ok: true,
        description: "private-detail",
        result: {
          id: chatId,
          pinned_message: {
            [token]: [
              endpoint + "/getChat",
              token,
              encodeURIComponent(token),
              encodeURIComponent(encodeURIComponent(token)),
              "https://api.telegram.org/file/bot123:private-detail/photo.jpg",
            ],
          },
          native: [123],
        },
      }).replaceAll(":", (match, index, source) =>
        source.slice(0, index).endsWith(String(botId)) ? "\\u003a" : match,
      ),
    );
  const data = await call("getChat", chat);
  safe(data);
  assert.deepEqual(data.result.native, [123]);
  assert.equal(data.result.id, chatId);
  for (const respond of [
    () => {
      throw new Error(endpoint);
    },
    () => Response.redirect("https://private-detail.invalid/" + token, 307),
    () => new Response(endpoint, { status: 502 }),
    () => new Response("not json " + endpoint),
    () => new Response(new Uint8Array(4 * 1024 * 1024 + 1)),
    () => Response.json({ ok: true, description: token }),
    () => Response.json({ ok: "true", result: endpoint }),
    () => refused(400, 200),
    () => refused(403),
  ]) {
    state.respond = respond;
    const before = state.calls.length;
    await assert.rejects(call("getChat", chat), (error) => safe(error));
    safe(connection.status);
    assert.equal(state.calls.length, before + 1);
  }
  assert.equal(connection.status.pending, 0);
  assert.ok(!state.calls.some(({ method }) => method === "getUpdates"));
});

test("TelegramConnection independently restricts methods, permissions, native fields and chat IDs", async (t) => {
  const { connection, state } = setup(t, { writes: ["sendMessage"], writeChatIds: [chatId] });
  await assert.rejects(connection.invoke("getMe", {}), /尚未就绪/);
  connection.start();
  await until(() => connection.online, "connection");
  for (const [method, args] of [
    ["getUpdates", {}],
    ["getWebhookInfo", {}],
    ["deleteWebhook", {}],
    ["sendMessage/../getMe", {}],
    ["deleteMessage", message],
    ["sendMessage", { ...send, chat_id: chatId + 1 }],
    ["sendMessage", { ...send, idempotency_key: "internal" }],
    ["sendMessage", { ...send, allow_paid_broadcast: true }],
  ])
    await assert.rejects(connection.invoke(method, args), { code: -32602 });
  assert.equal(state.calls.length, 1);
  const first = await connection.invoke("sendMessage", send);
  assert.equal(first.result.message_id, 101);
  assert.deepEqual(state.calls.slice(1), [
    { method: "getMe", params: {} },
    { method: "sendMessage", params: send },
  ]);
  state.bot.id++;
  await assert.rejects(connection.invoke("sendMessage", send), /未提交.*botId/);
  assert.equal(connection.online, false);
  await assert.rejects(connection.invoke("getChat", chat), /尚未就绪/);
  assert.equal(state.calls.filter((c) => c.method === "sendMessage").length, 1);
});

test("Telegram requires exact receipts, treats dubious writes as unknown and never replays them", async (t) => {
  const { state, connection, call } = setup(t, { writes: telegramWrites });
  connection.start();
  await until(() => connection.online, "connection");
  let attempts = 0;
  const cases = [
    ["sendMessage", send, () => ok({ chat: { id: chatId }, message_id: 0 })],
    ["sendMessage", send, () => ok({ chat: { id: 5 }, message_id: 1 })],
    ["sendMessage", send, () => ok({ message_id: 1 })],
    [
      "sendMessage",
      { ...send, message_thread_id: 5 },
      () => ok({ message_id: 1, chat: { id: chatId }, message_thread_id: 6 }),
    ],
    [
      "sendMessage",
      { ...send, direct_messages_topic_id: 5 },
      () => ok({ message_id: 1, chat: { id: chatId }, direct_messages_topic: { topic_id: 6 } }),
    ],
    ["editMessageText", { ...message, text: "new" }, () => ok(true)],
    ["editMessageText", { ...message, text: "new" }, () => ok({ message_id: 15, chat: { id: chatId } })],
    ["deleteMessage", message, () => ok(false)],
    ["setMessageReaction", { ...message, reaction: [] }, () => ok("true")],
    [
      "sendMessage",
      send,
      () => {
        throw new Error(endpoint);
      },
    ],
    ["sendMessage", send, () => refused(500)],
    ["sendMessage", send, () => new Response(endpoint, { status: 504 })],
    ["sendMessage", send, () => Response.redirect("https://private-detail.invalid", 307)],
    ["sendMessage", send, () => refused(403), /403/],
    ["sendMessage", send, () => refused(429), /429/],
  ];
  for (const [index, [method, params, respond, expected = /结果未知/]] of cases.entries()) {
    state.respond = (action, data) => {
      if (action === "getMe") return;
      attempts++;
      assert.deepEqual(data, params);
      return respond();
    };
    const args = { ...params, idempotency_key: "write-" + index };
    for (let i = 0; i < 2; i++)
      await assert.rejects(call(method, args), (error) => safe(error) && expected.test(error.message));
    assert.equal(attempts, index + 1);
  }
  assert.equal(connection.status.pending, 0);
});

test("close cancels an in-flight write, leaves it unknown, and forbids new requests", async (t) => {
  const { connection, state, call } = setup(t, { writes: ["sendMessage"] });
  connection.start();
  await until(() => connection.online, "connection");
  let signal;
  state.respond = (method, _, current) => {
    if (method !== "sendMessage") return;
    signal = current;
    return new Response(new ReadableStream({ start() {} }));
  };
  const args = { ...send, idempotency_key: "cancel" };
  const writing = call("sendMessage", args);
  await until(() => signal, "pending write");
  assert.equal(connection.status.pending, 1);
  connection.close();
  connection.close();
  connection.start();
  assert.equal(signal.aborted, true);
  await assert.rejects(writing, /结果未知/);
  await assert.rejects(call("sendMessage", args), /结果未知/);
  await assert.rejects(connection.invoke("getMe", {}), /尚未就绪/);
  assert.equal(connection.status.pending, 0);
  assert.equal(connection.online, false);
  assert.equal(state.calls.filter((c) => c.method === "sendMessage").length, 1);
});

test("Telegram notification images keep the bot token on the fixed file endpoint and reject unsafe file paths", async () => {
  const file_id = "Example_id-005";
  const signal = new AbortController().signal;
  const history = [];
  let file = { file_id, file_path: "photos/file_3.jpg", file_size: 4 };
  let download = () => new Response("test");
  const api = new TelegramApi(token, async (url, init) => {
    history.push({ url, init });
    if (url === endpoint + "/getFile") return ok(file);
    return download();
  });
  assert.deepEqual(await api.readPreview(file_id, signal), Buffer.from("test"));
  assert.equal(history.length, 2);
  assert.deepEqual(JSON.parse(history[0].init.body), { file_id });
  assert.equal(history[1].url, "https://api.telegram.org/file/bot" + token + "/photos/file_3.jpg");
  assert.equal(history[1].init.method, "GET");
  for (const { init } of history) {
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.equal(init.signal, signal);
  }
  for (const file_path of [
    "../x.jpg",
    "photos/file.mp4",
    "https://example.invalid/file.jpg",
    "/photos/file.jpg",
    "photos/../file.jpg",
    "photos/file.jpg?other",
    "photos/%2e%2e/x.jpg",
  ]) {
    const start = history.length;
    file = { file_id, file_path };
    assert.equal(await api.readPreview(file_id, signal), undefined);
    assert.equal(history.length, start + 1);
  }
  file = { file_id, file_path: "photos/file.jpg", file_size: 4 * 1024 * 1024 + 1 };
  const before = history.length;
  assert.equal(await api.readPreview(file_id, signal), undefined);
  file = { file_id: "other", file_path: "photos/other.jpg" };
  assert.equal(await api.readPreview(file_id, signal), undefined);
  assert.equal(await api.readPreview("file://path", signal), undefined);
  assert.equal(history.length, before + 2);
  file = { file_id, file_path: "thumbnails/file_3.jpg" };
  for (const fail of [
    () => new Response(null, { status: 302, headers: { Location: "https://example.invalid" } }),
    () => new Response(new Uint8Array(4 * 1024 * 1024 + 1)),
    () => {
      throw new Error(token);
    },
  ]) {
    download = fail;
    assert.equal(await api.readPreview(file_id, signal), undefined);
  }
});
