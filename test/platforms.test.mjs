import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { parseEnv } from "node:util";
import { parseConfig, loadConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { configFile, child, connect, freePort, post, until } from "./support.mjs";
import { snowFixture, group, peer, incoming, self, env as qqEnv } from "./snowluma.mjs";
import { botId, env as botEnv, token as botToken, chatId } from "./telegram-fixture.mjs";
import { localTls } from "./tls.mjs";
import { key, localSmtp, mailText, password, verifySigned, webhook } from "./notifications.mjs";

const bot = { botId, polling: true, events: true };
const update = (id, text) => ({
  update_id: id,
  message: {
    chat: { id: chatId, type: "supergroup" },
    message_id: id,
    date: 1770000010,
    text,
    from: { id: peer },
  },
});
const state = (file) => rpc(loadConfig(file), "status");
const poll = (file, condition) =>
  until(async () => {
    try {
      return condition(await state(file));
    } catch {
      return false;
    }
  }, "platform state");
async function start(t, file, env) {
  const process = child(t, "start", file, [], env);
  await until(
    () => process.capture.stderr.includes("daemon 已启动") || process.proc.exitCode !== null,
    "start",
  );
  assert.equal(process.proc.exitCode, null, process.capture.stderr);
  return process;
}

test("two platforms keep native contracts, filter independently and deliver through each path after restart", async (t) => {
  const snow = await snowFixture(t);
  const cert = localTls(t);
  const hook = await webhook(t, cert.tls);
  const mail = await localSmtp(t, cert.tls);
  const port = await freePort();
  const env = {
    ...qqEnv,
    ...botEnv,
    IMDOT_SMTP_PASSWORD: password,
    NODE_OPTIONS: [
      botEnv.NODE_OPTIONS,
      cert.client,
      "--import=" + new URL("./loopback-hook.mjs", import.meta.url).href,
    ].join(" "),
  };
  // Equal owner numbers and identical callbacks must not alias platform state.
  snow.user = botId;
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", port },
    snowluma: { ...snow.config, selfId: botId },
    telegram: { ...bot, writes: ["sendMessage"], writeChatIds: [chatId] },
    mandatory: {
      email: { ...mail.config, includeText: true },
      rules: [
        { message_type: "group", group_id: group },
        { telegram: "message", chat_id: chatId },
        { telegram: "message", from_id: peer },
      ],
    },
  });
  const daemon = await start(t, file, env);
  await poll(file, (s) => s.ready);
  const stdio = await connect(t, file);
  const http = await connect(t, file, port);
  const names = (await stdio.listTools()).tools.map((t) => t.name);
  assert.equal(names.length, 61);
  assert.deepEqual(
    (await http.listTools()).tools.map((t) => t.name),
    names,
  );
  assert.ok(names.includes("telegram_sendMessage"));
  assert.ok(!names.includes("snowluma_send_private_msg"));
  const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
  assert.equal((await call(http, "telegram_getMe")).structuredContent.result.id, botId);
  assert.equal((await call(stdio, "snowluma_get_login_info")).structuredContent.data.user_id, botId);
  const args = { chat_id: chatId, text: "one send", idempotency_key: "same" };
  assert.equal((await call(stdio, "telegram_sendMessage", args)).structuredContent.result.message_id, 101);
  assert.equal((await call(http, "telegram_sendMessage", args)).structuredContent.result.message_id, 101);
  assert.equal((await call(http, "telegram_sendMessage", { ...args, chat_id: chatId + 1 })).isError, true);
  const list = (await post(port, "events/list")).body.result.events;
  assert.equal(list.length, 14);
  const ids = [];
  for (const [name, filters] of [
    ["snowluma.group_message", { group_id: group }],
    ["telegram.message", { chat_id: chatId }],
  ]) {
    const result = await post(port, "events/subscribe", {
      name,
      arguments: filters,
      delivery: { mode: "webhook", url: hook.url, secret: key(ids.length + 1) },
    });
    assert.ok(result.body.result, JSON.stringify(result.body.error));
    ids.push(result.body.result.id);
  }
  assert.notEqual(ids[0], ids[1]);
  assert.equal(hook.challenges.length, 2);
  await daemon.stop();
  const updates = JSON.stringify([update(111, "bot text private"), update(112, "bot second private")]);
  const running = await start(t, file, { ...env, IMDOT_TEST_TELEGRAM_UPDATES: updates });
  await poll(file, (s) => s.ready);
  snow.send({ ...incoming(-44, "snow private"), self_id: botId });
  await until(() => hook.events.length === 3 && mail.mails.length === 3, "both native events and emails");
  const counters = await state(file);
  assert.equal(counters.incoming, 3);
  assert.equal(counters.events.telegram.subscriptions, 1);
  assert.equal(counters.events.snowluma.subscriptions, 1);
  assert.equal(counters.mandatory.attempts, 3);
  for (const event of hook.events) {
    if (event.body.name === "snowluma.group_message") {
      verifySigned(event, ids[0], key(1));
      assert.equal(event.body.data.group_id, group);
      assert.equal(event.body.data.chat_id, undefined);
    } else {
      verifySigned(event, ids[1], key(2));
      assert.equal(event.body.name, "telegram.message");
      assert.equal(event.body.data.chat_id, chatId);
      assert.equal(event.body.data.group_id, undefined);
    }
  }
  const mails = mail.mails.map(mailText).join("\n");
  assert.match(mails, /bot second private/);
  assert.match(mails, /snow private/);
  const checked = await child(t, "status", file, ["--check"]).done;
  assert.equal(checked.code, 0);
  await running.stop();
  const restarted = await start(t, file, {
    ...env,
    IMDOT_TEST_TELEGRAM_UPDATES: JSON.stringify([...JSON.parse(updates), update(113, "bot third private")]),
  });
  await until(() => hook.events.length === 4 && mail.mails.length === 4, "checkpoint skips the old updates");
  assert.equal(hook.events.at(-1).body.data.update_id, 113);
  assert.equal((await state(file)).incoming, 1);
  await restarted.stop();
  const dir = join(dirname(file), ".imdot");
  const files = readdirSync(dir);
  assert.equal(files.filter((f) => f.startsWith("subscriptions-")).length, 2);
  const persisted = files
    .map((f) => {
      assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600);
      return readFileSync(join(dir, f), "utf8");
    })
    .join("");
  const output = JSON.stringify([counters, daemon.capture, running.capture, restarted.capture, checked]);
  for (const secret of [
    password,
    botToken,
    qqEnv.IMDOT_SNOWLUMA_TOKEN,
    "snow private",
    "bot text private",
    "bot second private",
    "bot third private",
    "one send",
  ])
    assert.ok(!(persisted + output).includes(secret));
  for (const secret of [key(1), key(2), hook.url]) assert.ok(!output.includes(secret));
});

test("a missing Telegram token degrades readiness without disabling QQ or leaking credentials", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, { version: 1, snowluma: snow.config, telegram: bot });
  const running = await start(t, file, qqEnv);
  await poll(file, (s) => s.snowluma.state === "ready");
  const stdio = await connect(t, file);
  const status = await child(t, "status", file, ["--check"]).done;
  assert.equal(status.code, 1);
  assert.equal(JSON.parse(status.stdout).telegram.state, "offline");
  assert.equal(
    (await stdio.callTool({ name: "snowluma_get_login_info", arguments: {} })).structuredContent.data.user_id,
    self,
  );
  assert.equal((await stdio.callTool({ name: "telegram_getMe", arguments: {} })).isError, true);
  assert.ok(!JSON.stringify(running.capture).includes(qqEnv.IMDOT_SNOWLUMA_TOKEN));
});

test("Telegram-only CLI wizard, offline catalog, read-only doctor and stdio leave QQ unregistered", async (t) => {
  const dir = mkdtempSync(resolve(".test-telegram-init-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "imdot.json");
  const answers = ["telegram", "stdio", botToken, "0", "n", "n", ""].join("\n");
  const setup = await child(t, "init", file, [], {}, answers).done;
  assert.equal(setup.code, 0, setup.stderr + setup.stdout);
  assert.ok(!setup.stdout.includes(botToken));
  assert.equal(loadConfig(file).config.telegram.botId, botId);
  assert.equal(parseEnv(readFileSync(join(dir, ".env"), "utf8")).IMDOT_TELEGRAM_TOKEN, botToken);
  const { IMDOT_TELEGRAM_TOKEN, ...env } = botEnv;
  const doctor = await child(t, "doctor", file, [], env).done;
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.match(doctor.stdout, /Telegram/);
  const catalog = await child(t, "catalog", file).done;
  assert.equal(catalog.code, 0);
  const listed = JSON.parse(catalog.stdout);
  assert.equal(listed.tools.length, 7);
  assert.ok(listed.tools.every((t) => t.name.startsWith("telegram_") && t.annotations.readOnlyHint));
  assert.deepEqual(listed.events, []);
  const running = await start(t, file, env);
  await poll(file, (s) => s.ready && s.telegram.state === "ready");
  const client = await connect(t, file);
  assert.equal(
    (await client.callTool({ name: "telegram_getMe", arguments: {} })).structuredContent.result.id,
    botId,
  );
  await assert.rejects(client.callTool({ name: "snowluma_get_status", arguments: {} }), /未启用/);
  await running.stop();
  assert.deepEqual(readdirSync(join(dir, ".imdot")), []);
  assert.ok(!JSON.stringify([catalog, doctor, running.capture]).includes(IMDOT_TELEGRAM_TOKEN));
});

test("mixed-account wizard configures public OAuth and Telegram email rules with polling", async (t) => {
  const dir = mkdtempSync(resolve(".test-both-init-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "imdot.json");
  const answers = [
    "both",
    "chatgpt",
    "https://imdot.example.invalid/",
    "",
    "",
    String(self),
    "QQ_secret_test",
    "5,10,11",
    "y",
    "",
    botToken,
    "1,4",
    String(chatId),
    "y",
    "y",
    "callback.imdot.test",
    "y",
    "smtp",
    "smtp.example.invalid",
    "1",
    "",
    "owner@example.invalid",
    "",
    "mail-secret-test",
    "dot@example.invalid",
    "1",
    "n",
    "telegram",
    "message",
    String(chatId),
    "",
    "important",
    "y",
    "y",
    "qq",
    "notice",
    "snowluma.poke",
    String(group),
    "",
    "y",
    "n",
    "n",
    "",
  ].join("\n");
  const result = await child(t, "init", file, [], { IMDOT_MCP_TOKEN: undefined }, answers).done;
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const config = loadConfig(file).config;
  assert.equal(config.mcp.publicOrigin, "https://imdot.example.invalid");
  assert.deepEqual(config.snowluma.writes, ["friend_poke", "send_group_forward_msg", "send_custom_face"]);
  assert.deepEqual(config.telegram.writeChatIds, [chatId]);
  assert.deepEqual(config.telegram.callbackHosts, ["callback.imdot.test"]);
  assert.deepEqual(config.mandatory.rules, [
    { telegram: "message", chat_id: chatId, contains: "important", reply_to_bot: true },
    { notice_type: "notify", sub_type: "poke", group_id: group, target_self: true },
  ]);
  assert.ok(!readFileSync(join(dir, ".env"), "utf8").includes("IMDOT_MCP_TOKEN"));
  assert.match(result.stdout, /pnpm run pair/);
  for (const value of [botToken, "QQ_secret_test", "mail-secret-test"])
    assert.ok(!(JSON.stringify(result) + JSON.stringify(config)).includes(value));
});

test("configuration checks platform and scope for each independent email rule", () => {
  const email = {
    owner: "owner@example.invalid",
    dot: "dot@example.invalid",
    host: "localhost",
    port: 25,
    tls: "starttls",
  };
  const qq = { url: "ws://127.0.0.1:1234", selfId: self };
  const config = (telegram, rules, snowluma = undefined) =>
    parseConfig({ version: 1, snowluma, telegram, mandatory: { email, rules } });
  assert.throws(() => config({ botId }, [{ telegram: "message" }], qq), /polling/);
  assert.throws(() => config(bot, [{ message_type: "private" }]), /SnowLuma/);
  assert.throws(() => config(bot, [{ telegram: "message", group_id: group }], qq), /配置/);
  assert.throws(() => config({ ...bot, tokenEnv: "IMDOT_SMTP_PASSWORD" }, [{ telegram: "message" }]), /凭据/);
  assert.doesNotThrow(() => config({ ...bot, events: false }, [{ telegram: "message" }]));
});
