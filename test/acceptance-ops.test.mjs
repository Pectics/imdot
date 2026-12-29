import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { loadConfig } from "../dist/config.js";
import { envPath, localSettings } from "../dist/credentials.js";
import { MailQueue } from "../dist/mail-queue.js";
import { Questions } from "../dist/prompts.js";
import { SnowLumaConnection } from "../dist/snowluma/connection.js";
import { telegramSchema } from "../dist/telegram/config.js";
import { TelegramConnection } from "../dist/telegram/connection.js";
import { wizard } from "../dist/wizard.js";
import { channel, mail } from "./gmail-fixture.mjs";
import { env as qqEnv, peer, snowFixture } from "./snowluma.mjs";
import { child, configFile, until } from "./support.mjs";
import { botId, context, fixture, ok, token } from "./telegram-fixture.mjs";

test("QQ 心跳遇到本地并发上限时，已提交的写入仍能收到回执", async (t) => {
  const snow = await snowFixture(t);
  t.mock.property(process, "env", qqEnv);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const file = configFile(t, {
    version: 1,
    snowluma: { ...snow.config, timeoutMs: 10_000, writes: ["send_private_msg"] },
  });
  const qq = new SnowLumaConnection(loadConfig(file).config.snowluma, () => {}, file);
  t.after(() => qq.close());
  let acknowledge;
  snow.respond = ({ action }, reply) => {
    if (action === "send_private_msg") acknowledge = reply;
  };
  qq.start();
  await until(() => qq.online, "QQ 就绪");
  t.mock.timers.tick(29_900);
  const write = qq.invoke("send_private_msg", { user_id: peer, message: "合成消息" });
  await until(() => acknowledge, "上游收到写入");

  // 心跳到点时恰有一笔待确认的写入和 63 个查询，全部仍在请求时限内。
  const queries = Array.from({ length: 63 }, () => qq.invoke("get_status", {}));
  const results = Promise.allSettled([write, ...queries]);
  t.mock.timers.tick(100);
  await turn();
  acknowledge({ message_id: 25 });
  const [receipt] = await results;
  assert.equal(receipt.status, "fulfilled", receipt.reason?.message);
  assert.equal(receipt.value.data.message_id, 25);
  assert.equal(qq.online, true);
  assert.equal(snow.opens, 1);
});

test("Telegram 越界更新编号不能推进轮询位置，恢复后仍需分发正常更新", async (t) => {
  t.mock.property(process, "env", {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ctx, config } = context(t);
  const state = fixture(t);
  state.respond = (method) => {
    if (method !== "getUpdates") return;
    state.respond = undefined;
    return ok([{ update_id: 2 ** 40 }]);
  };
  state.updates = [{ update_id: 73 }];
  const seen = [];
  const bot = new TelegramConnection(
    telegramSchema.parse({ ...config, polling: true }),
    (update) => seen.push(update.update_id),
    ctx,
  );
  t.after(() => bot.close());
  const file = join(ctx.dir, "telegram-offset-" + botId + ".json");
  bot.start();
  await turn();
  assert.equal(existsSync(file), false, "越界的 update_id 已被写入确认位置");
  t.mock.timers.tick(1000);
  await turn();
  assert.deepEqual(seen, [73]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).offset, 74);
  const polls = state.calls.filter((call) => call.method === "getUpdates");
  assert.deepEqual(
    polls.map((call) => call.params.offset),
    [undefined, undefined, 74],
  );
});

test("向导只收窄读取权限时，保留凭据内容并将已有 .env 权限收紧为 0600", async (t) => {
  t.mock.property(process, "env", {});
  t.mock.getter(process, "stdin", () => ({ isTTY: true }));
  t.mock.method(console, "log", () => {});
  const { ctx, config } = context(t);
  const path = envPath(ctx.file);
  const before = readFileSync(path, "utf8");
  chmodSync(path, 0o644);
  const original = {
    version: 1,
    snowluma: { url: "ws://127.0.0.1:3001", selfId: 12345, reads: [], events: false },
    telegram: { ...config, reads: ["getMe", "getChat"] },
  };
  writeFileSync(ctx.file, JSON.stringify(original), { mode: 0o600 });
  const actions = ["botReads", "none", "save"];
  t.mock.method(Questions.prototype, "yes", async () => true);
  t.mock.method(Questions.prototype, "choose", async (_, choices) => {
    const action = actions.shift();
    assert.ok(choices.some((choice) => choice.value === action));
    return action;
  });
  await wizard(ctx.file);
  const saved = loadConfig(ctx.file).config;
  assert.deepEqual(saved.telegram.reads, []);
  assert.deepEqual(saved.snowluma.reads, []);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("进程中已有另一机器人令牌时，向导不能成功保存彼此不匹配的 botId 和新令牌", async (t) => {
  const { ctx } = context(t);
  const path = envPath(ctx.file);
  const before = readFileSync(path, "utf8");
  const env = { IMDOT_TELEGRAM_TOKEN: String(botId + 1) + ":local_override" };
  const input = ["telegram", "stdio", token, "0", "n", "n", ""].join("\n");
  const result = await child(t, "init", ctx.file, [], env, input).done;
  if (result.code !== 0) {
    assert.match(result.stderr, /Telegram|机器人/);
    assert.equal(existsSync(ctx.file), false);
    assert.equal(readFileSync(path, "utf8"), before);
    return;
  }
  const { telegram } = loadConfig(ctx.file).config;
  const saved = localSettings(readFileSync(path, "utf8"))[telegram.tokenEnv];
  assert.equal(saved, token);
  assert.equal(telegram.botId, botId, "清除临时环境变量后，磁盘配置无法通过机器人身份核验");
});

test("Gmail 一封邮件触发长时间限流时，另一封正在刷新授权的邮件不能提前提交", async (t) => {
  const state = await channel(t);
  const queue = new MailQueue(state.transport);
  t.after(() => queue.close());
  const first = Promise.withResolvers();
  const refresh = Promise.withResolvers();
  state.onSend = () => (state.sent.length === 1 ? first.promise : Response.json({ id: "second" }));
  state.onToken = () => refresh.promise;
  // 缓存令牌还剩 80 秒。首封在途时跨过提前 60 秒刷新的门槛。
  const now = Date.now;
  let elapsed = 3_520_000;
  t.mock.method(Date, "now", () => now() + elapsed);
  queue.enqueue(mail);
  await until(() => state.sent.length === 1, "首封邮件提交");
  elapsed += 30_000;
  queue.enqueue(mail);
  await until(() => state.grants.length === 2, "第二封邮件正在刷新令牌");
  first.resolve(new Response(null, { status: 429, headers: { "Retry-After": "120" } }));
  await until(() => queue.status.cooldownMs > 60_000, "账号进入限流期");
  refresh.resolve(Response.json({ ...state.token, access_token: "synthetic-renewed" }));
  await queue.drain(3000);
  assert.equal(state.sent.length, 1, "已收到 429，刷新完成后仍发起了第二次 Gmail 提交");
  assert.equal(queue.status.exhausted, 2);
  assert.equal(queue.status.pending, 0);
});
