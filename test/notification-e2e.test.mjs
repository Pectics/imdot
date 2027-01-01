import { ffmpeg, png } from "./preview-fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { commit } from "../dist/credentials.js";
import { authorizeMicrosoft, cacheKeyName, encryptedCache } from "../dist/microsoft.js";
import { MandatoryEmail } from "../dist/email.js";
import { decodeEvent } from "../dist/snowluma/messages.js";
import { clientId, dot, fixture as microsoft, owner } from "./microsoft-fixture.mjs";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { name, items, subscribe, cancel, subscribed } from "./notification-fixture.mjs";
import { decodeUpdate } from "../dist/telegram/events.js";
import { loadConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { Grants } from "../dist/oauth/store.js";
import { getSettings, setSettings } from "../dist/notifications/tools.js";
import { configFile, child, connect, post, headers, freePort, until } from "./support.mjs";
import { snowFixture, env, group, peer, self, incoming } from "./snowluma.mjs";
import { localSmtp, mailText, password, webhook, key, verifySigned } from "./notifications.mjs";
import { localTls } from "./tls.mjs";
import { botId, chatId, env as tgEnv } from "./telegram-fixture.mjs";

const address = { platform: "snowluma", target: { group_id: group } };
const command = (name, args) => ({ name, arguments: args });
const ordinary = (id, text) => ({ ...incoming(id, text), message: [{ type: "text", data: { text } }] });

async function fixture(
  t,
  {
    owner = false,
    events = false,
    bot = false,
    oauth = false,
    includeText = true,
    notificationPreview = includeText,
    includeMedia,
    reads = [],
  } = {},
) {
  const cert = localTls(t);
  const mail = await localSmtp(t, cert.tls);
  const email = { ...mail.config, includeText };
  const port = await freePort();
  const snow = await snowFixture(t);
  const config = {
    version: 1,
    mcp: { transport: "http", port, ...(oauth ? { publicOrigin: "https://test.example.invalid" } : {}) },
    snowluma: { ...snow.config, reads, writes: [], events },
    ...(bot ? { telegram: { botId, polling: true, reads: [] } } : {}),
    ...(owner
      ? {
          mandatory: {
            email,
            rules: [
              { message_type: "group", group_id: group },
              { message_type: "group", at_self: true },
            ],
          },
        }
      : {}),
    notifications: {
      includeText: notificationPreview,
      includeMedia,
      platforms: bot ? ["snowluma", "telegram"] : ["snowluma"],
    },
  };
  const file = configFile(t, config);
  const ctx = loadConfig(file);
  let live = ctx;
  const status = () => rpc(live, "status");
  async function start(extra = {}) {
    live = loadConfig(file);
    const service = child(t, "start", file, [], {
      ...env,
      ...(includeMedia && { PATH: process.env.PATH }),
      ...(bot ? tgEnv : {}),
      IMDOT_SMTP_PASSWORD: password,
      NODE_OPTIONS: [
        cert.client,
        "--import=" + new URL("./loopback-hook.mjs", import.meta.url).href,
        bot ? tgEnv.NODE_OPTIONS : "",
      ].join(" "),
      ...extra,
    });
    await until(
      () => service.capture.stderr.includes("daemon 已启动") || service.proc.exitCode !== null,
      "fixture startup",
    );
    assert.equal(service.proc.exitCode, null, service.capture.stderr);
    await until(async () => {
      const s = await status();
      return s.snowluma.state === "ready" && (!bot || s.telegram.state === "ready");
    }, "online");
    return service;
  }
  async function listen(auth, hook = undefined) {
    hook ??= await webhook(t, cert.tls);
    const result = (await post(port, "events/subscribe", subscribe(hook.url), auth)).body;
    assert.ok(result.result?.id, JSON.stringify(result.error));
    verifySigned(hook.challenges[0], result.result.id, key(7));
    return { hook, id: result.result.id };
  }
  return { cert, ctx, file, config, port, mail, snow, status, start, listen };
}

test("one inbound message independently matches a notification, a filtered platform event and Mandatory mail", async (t) => {
  const f = await fixture(t, { owner: true, events: true });
  const hook = await webhook(t, f.cert.tls);
  const service = await f.start();
  const client = await connect(t, f.file, f.port);
  assert.deepEqual(
    (await client.listTools()).tools.map((t) => t.name),
    [getSettings, setSettings],
  );
  const result = await post(f.port, "events/subscribe", {
    name: "snowluma.group_message",
    arguments: { group_id: group },
    delivery: { mode: "webhook", url: hook.url, secret: key(4) },
  });
  assert.ok(result.body.result?.id);
  const { hook: center, id } = await f.listen();
  const list = (await post(f.port, "events/list")).body.result.events;
  assert.equal(list.filter((event) => event.name === name).length, 1);
  const descriptor = list.find((event) => event.name === name);
  const validator = new AjvJsonSchemaValidator();
  assert.ok(validator.getValidator(descriptor.inputSchema)({}).valid);
  assert.equal(validator.getValidator(descriptor.inputSchema)({ platform: "snowluma" }).valid, false);
  assert.doesNotMatch(JSON.stringify(descriptor), /\$schema|draft-07/);
  const invoke = async (name, args) => {
    const res = await client.callTool(command(name, args));
    assert.ok(!res.isError, JSON.stringify(res.content));
    return res.structuredContent;
  };
  assert.equal((await invoke(getSettings, address)).mandatory, "always");
  f.snow.send({
    ...incoming(-301, "test-one"),
    group_name: "闲聊小组",
    sender: { card: "该群已被封禁", nickname: "昵称" },
  });
  await until(async () => {
    const s = await f.status();
    return s.mandatory.accepted === 1 && s.notifications.delivery.accepted === 1 && s.events.accepted === 1;
  }, "all three paths");
  assert.equal(f.mail.mails.length, 1);
  const mail = f.mail.mails[0];
  assert.match(mailText(mail), /test-one/);
  assert.deepEqual(mail.recipients, ["RCPT TO:<dot@example.invalid>"]);
  verifySigned(hook.events[0], result.body.result.id, key(4));
  verifySigned(center.events[0], id, key(7));
  assert.equal(center.events[0].body.name, name);
  assert.equal(hook.events[0].body.name, "snowluma.group_message");
  const { data } = center.events[0].body;
  assert.ok(validator.getValidator(descriptor.payloadSchema)(data).valid);
  assert.equal(data.total, 1);
  const [
    {
      platform,
      chats: [chat],
    },
  ] = data.groups;
  assert.deepEqual({ platform, target: chat.target }, address);
  assert.equal(chat.name, "闲聊小组");
  const [item] = chat.items;
  assert.equal(item.sender_name, "该群已被封禁");
  assert.equal(item.sender_id, peer);
  assert.equal(item.message_id, -301);
  assert.equal(item.source_event, "snowluma.group_message");
  assert.equal(item.mentioned, true);
  assert.equal(item.preview, "test-one");
  assert.doesNotMatch(mailText(mail) + JSON.stringify(hook.events[0]), /闲聊小组|该群已被封禁|昵称/);
  const changed = await invoke(setSettings, { ...address, mode: "muted", duration: null });
  assert.deepEqual(changed, { ...address, mode: "muted", expires_at: null, mandatory: "always" });
  f.snow.send(incoming(-302, "test-two"));
  await until(async () => {
    const s = await f.status();
    return s.mandatory.accepted === 2 && s.notifications.muted === 1 && s.events.accepted === 2;
  }, "independent mandatory and webhook");
  assert.equal(f.mail.mails.length, 2);
  assert.equal(center.events.length, 1);
  assert.equal(hook.events.length, 2);
  assert.equal((await f.status()).notifications.delivery.pending, 0);
  assert.ok(
    (await client.callTool(command(setSettings, { ...address, mode: "normal", mandatory: false }))).isError,
  );
  assert.equal((await invoke(getSettings, address)).mode, "muted");
  assert.equal((await service.stop()).code, 0);
  const restarted = await f.start();
  const stdio = await connect(t, f.file);
  assert.equal((await stdio.callTool(command(getSettings, {}))).structuredContent.overrides[0].mode, "muted");
  assert.equal(
    (await stdio.callTool(command(setSettings, { ...address, mode: "normal" }))).structuredContent.mode,
    "normal",
  );
  assert.equal((await f.status()).events.subscriptions, 1);
  assert.equal((await f.status()).notifications.delivery.subscriptions, 1);
  f.snow.send(incoming(-303, "restored"));
  await until(async () => (await f.status()).notifications.delivery.accepted === 1, "restored center");
  verifySigned(center.events[1], id, key(7));
  for (const effect of ["removed", "not_found"]) {
    assert.deepEqual((await post(f.port, "events/unsubscribe", cancel(center.url))).body.result, {});
    const trace = (await f.status()).subscriptionChanges.recent.at(-1);
    assert.equal(trace.platform, "imdot");
    assert.equal(trace.effect, effect);
  }
  assert.equal((await f.status()).notifications.delivery.subscriptions, 0);
  assert.equal((await f.status()).events.subscriptions, 1);
  f.snow.send(incoming(-304, "owner-and-filter"));
  await until(
    async () => (await f.status()).mandatory.accepted === 2 && hook.events.length === 4,
    "remaining routes",
  );
  assert.equal(center.events.length, 2);
  assert.equal(f.mail.mails.length, 4);
  assert.doesNotMatch(
    JSON.stringify([service.capture, restarted.capture, await f.status()]),
    /test-one|test-two|example.invalid|fixture-only/,
  );
  assert.doesNotMatch(readFileSync(join(f.ctx.dir, "notifications.sqlite"), "latin1"), /test-one|test-two/);
});

test("OAuth over HTTP scopes notification delivery and conversation preferences", async (t) => {
  const f = await fixture(t, { oauth: true, includeText: false });
  const grants = new Grants(f.ctx);
  t.after(() => grants.close());
  const verifier = "x".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const tokens = grants.exchange(grants.approve(grants.pair(), challenge), verifier);
  const auth = { headers: { ...headers, Authorization: "Bearer " + tokens.access_token } };
  const service = await f.start();
  const tools = (await post(f.port, "tools/list", {}, auth)).body.result.tools;
  assert.equal(tools.length, 2);
  assert.deepEqual(
    (await post(f.port, "events/list", {}, auth)).body.result.events.map((e) => e.name),
    [name],
  );
  const { hook } = await f.listen(auth);
  const call = async (name, args) =>
    (await post(f.port, "tools/call", command(name, args), auth)).body.result;
  assert.equal(
    (await post(f.port, "tools/call", command(setSettings, { ...address, mode: "muted" }))).status,
    401,
  );
  assert.equal(
    (await call(setSettings, { ...address, mode: "mentions_only" })).structuredContent.mode,
    "mentions_only",
  );
  f.snow.send(ordinary(-411, "silent"));
  f.snow.send(incoming(-412, "never-forward-private-text"));
  await until(
    async () => (await f.status()).notifications.delivery.accepted === 1,
    "metadata-only notification",
  );
  const state = await f.status();
  assert.equal(state.mandatory, null);
  assert.equal(state.notifications.muted, 1);
  assert.equal(f.mail.mails.length, 0);
  const text = hook.events[0].raw;
  assert.match(text, /@本人.*-412/);
  assert.doesNotMatch(text, /-411|silent|never-forward-private-text|local-only/);
  assert.equal((await call(getSettings, {})).structuredContent.overrides.length, 1);
  grants.revoke(tokens.access_token);
  f.snow.send(incoming(-413, "suspended"));
  await until(async () => (await f.status()).incoming === 3, "post-revocation message");
  assert.equal((await f.status()).notifications.delivery.suspended, 1);
  assert.equal((await f.status()).notifications.delivery.pending, 0);
  assert.equal(hook.events.length, 1);
  assert.equal((await post(f.port, "tools/call", command(getSettings, {}), auth)).status, 401);
  assert.equal((await service.stop()).code, 0);
  assert.deepEqual(
    f.snow.calls.filter((x) => !["get_status", "get_login_info"].includes(x.action)),
    [],
  );
});

test("a restored notification subscription sends 54 same-chat arrivals as 54 signed requests", async (t) => {
  const f = await fixture(t);
  const first = await f.start();
  const { hook, id } = await f.listen();
  assert.equal((await first.stop()).code, 0);
  const active = await f.start();
  assert.equal((await f.status()).notifications.delivery.subscriptions, 1);
  const arrivals = Array.from({ length: 54 }, (_, i) => ({
    id: -800 - i,
    urgent: i % 5 === 2,
    text: "arrival-" + i,
  }));
  for (const { id, urgent, text } of arrivals) f.snow.send((urgent ? incoming : ordinary)(id, text));
  await until(
    async () => (await f.status()).notifications.delivery.accepted === arrivals.length,
    "all individual notifications",
    15000,
  );
  assert.equal(hook.challenges.length, 1);
  assert.equal(hook.events.length, 54);
  assert.equal(new Set(hook.events.map((e) => e.body.eventId)).size, 54);
  const received = new Map();
  for (const event of hook.events) {
    verifySigned(event, id, key(7));
    const { data } = event.body;
    assert.equal(event.body.name, name);
    assert.equal(data.total, 1);
    assert.equal(data.folded, 0);
    assert.equal(data.groups.length, 1);
    const [g] = data.groups;
    assert.equal(g.total, 1);
    assert.equal(g.chats.length, 1);
    assert.equal(g.chats[0].total, 1);
    assert.equal(g.chats[0].items.length, 1);
    const [item] = items(data);
    assert.equal(data.urgent, Number(item.urgent));
    assert.equal(g.chats[0].urgent, data.urgent);
    received.set(item.message_id, { id: item.message_id, urgent: item.urgent, text: item.preview });
  }
  assert.deepEqual(
    arrivals.map(({ id }) => received.get(id)),
    arrivals,
  );
  const { notifications: n } = await f.status();
  assert.equal(n.received, 54);
  assert.equal(n.enqueued, 54);
  assert.equal(n.delivery.attempts, 54);
  assert.equal(n.delivery.retries, 0);
  assert.equal(n.delivery.dropped, 0);
  assert.equal(n.delivery.pending, 0);
  assert.equal((await active.stop()).code, 0);
});

test("one restored subscription delivers QQ and Telegram updates separately across a restart", async (t) => {
  const f = await fixture(t, { bot: true });
  const update = {
    update_id: 1,
    message: {
      message_id: 99,
      chat: { id: chatId, type: "supergroup" },
      date: 1770000000,
      from: { id: peer },
      text: "telegram-item",
    },
  };
  const first = await f.start();
  const { hook } = await f.listen();
  assert.equal((await first.stop()).code, 0);
  const service = await f.start({ IMDOT_TEST_TELEGRAM_UPDATES: JSON.stringify([update, update]) });
  f.snow.send(ordinary(-515, "qq-item"));
  await until(async () => (await f.status()).incoming === 2, "two platforms");
  assert.equal((await service.stop()).code, 0);
  assert.equal(f.mail.mails.length, 0);
  assert.equal(hook.events.length, 2);
  const groups = hook.events.map(({ body }) => {
    assert.equal(body.data.total, 1);
    assert.equal(body.data.folded, 0);
    assert.equal(body.data.groups.length, 1);
    return body.data.groups[0];
  });
  assert.deepEqual(groups.map((g) => g.platform).sort(), ["snowluma", "telegram"]);
  assert.deepEqual(groups.map((g) => g.chats[0].items[0].preview).sort(), ["qq-item", "telegram-item"]);
  const telegram = groups.find((g) => g.platform === "telegram").chats[0];
  assert.deepEqual(telegram.target, { chat_id: chatId });
  assert.equal(telegram.items[0].update_id, 1);
});

test("an unreadable preference store never sends a notification or breaks owner mail", async (t) => {
  const f = await fixture(t, { owner: true });
  mkdirSync(f.ctx.dir, { mode: 0o700 });
  writeFileSync(join(f.ctx.dir, "notifications.sqlite"), "broken", { mode: 0o600 });
  await f.start();
  const result = await post(f.port, "tools/call", command(getSettings, {}));
  assert.equal(result.body.result.isError, true);
  f.snow.send(incoming(388, "owner-only"));
  await until(async () => (await f.status()).mandatory.accepted === 1, "owner mail");
  const s = await f.status();
  assert.equal(s.ready, false);
  assert.equal(s.notifications.state, "offline");
  assert.equal(f.mail.mails.length, 1);
  assert.match(mailText(f.mail.mails[0]), /owner-only/);
});

test("MCP 2026-07-28 receives independent notifications and applies mute at intake", async (t) => {
  const f = await fixture(t, { bot: true });
  const service = await f.start();
  const hook = await webhook(t, f.cert.tls);
  const events = new EventsClientExtension({ webhook: { url: hook.url } });
  const client = new Client(
    { name: "notification-mcp", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [events] },
  );
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + f.port + "/mcp"), {
      requestInit: { headers },
    }),
  );
  assert.equal(client.getProtocolEra(), "modern");
  assert.deepEqual(
    (await events.list()).events.map((e) => e.name),
    [name],
  );
  const subscription = await events.subscribe({ name, arguments: {}, delivery: "webhook" });
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name),
    [getSettings, setSettings],
  );
  const invoke = async (name, args) => {
    const res = await client.callTool(command(name, args));
    assert.ok(!res.isError, JSON.stringify(res.content));
    return res.structuredContent;
  };
  const topic = { platform: "telegram", target: { chat_id: chatId, message_thread_id: 24 } };
  const chat = { platform: "telegram", target: { chat_id: chatId } };
  assert.equal((await invoke(setSettings, { ...chat, mode: "muted" })).mode, "muted");
  assert.deepEqual((await invoke(getSettings, topic)).inherited_from, { chat_id: chatId });
  assert.equal((await invoke(setSettings, { ...topic, mode: "mentions_only" })).mode, "mentions_only");
  assert.equal((await invoke(getSettings, { platform: "telegram" })).overrides.length, 2);
  assert.equal((await invoke(setSettings, { ...topic, mode: "normal" })).mode, "muted");
  assert.equal((await invoke(setSettings, { ...chat, mode: "normal" })).mode, "normal");
  assert.deepEqual((await invoke(getSettings, {})).overrides, []);
  f.snow.send(incoming(-663, "first DM", true));
  await until(async () => (await f.status()).notifications.delivery.accepted === 1, "first delivery");
  const event = hook.events[0];
  const response = await events.createWebhookHandler()(
    new Request(hook.url, { method: "POST", headers: event.headers, body: event.raw }),
  );
  assert.equal(response.status, 200);
  const { value } = await subscription[Symbol.asyncIterator]().next();
  assert.equal(value.name, name);
  assert.equal(items(value.data)[0].message_id, -663);
  assert.equal(items(value.data)[0].preview, "first DM");
  f.snow.send(ordinary(-664, "second delivery"));
  await until(async () => (await f.status()).notifications.delivery.accepted === 2, "ordinary after DM");
  await invoke(setSettings, { ...address, mode: "muted" });
  f.snow.send(ordinary(-665, "muted"));
  await until(async () => (await f.status()).notifications.muted === 1, "muted at intake");
  const state = await f.status();
  assert.equal(state.notifications.delivery.pending, 0);
  assert.equal(state.notifications.enqueued, 2);
  assert.equal(items(hook.events[1].body.data)[0].message_id, -664);
  await subscription.cancel();
  assert.equal((await f.status()).notifications.delivery.subscriptions, 0);
  await client.close();
  assert.equal((await service.stop()).code, 0);
  assert.equal(hook.events.length, 2);
  assert.equal(f.mail.mails.length, 0);
});

test("Telegram topic overrides admit direct mentions while the parent chat is muted", async (t) => {
  const config = {
    version: 1,
    telegram: { botId, polling: true },
    notifications: { platforms: ["telegram"], includeText: true },
  };
  const { service, sent } = await subscribed(t, loadConfig(configFile(t, config)));
  const chat = { platform: "telegram", target: { chat_id: chatId } };
  const topic = { platform: "telegram", target: { chat_id: chatId, message_thread_id: 52 } };
  const emit = (id, thread, mention) => {
    const update = {
      update_id: id,
      message: {
        message_id: id,
        chat: { id: chatId, type: "supergroup" },
        message_thread_id: thread,
        date: 1770000000,
        from: { id: peer },
        text: mention ? "@dot_test_bot" : "private-item",
        ...(mention ? { entities: [{ type: "mention", offset: 0, length: 13 }] } : {}),
      },
    };
    service.dispatch(decodeUpdate(update, botId), update, "dot_test_bot");
  };
  service.call(command(setSettings, { ...topic, mode: "mentions_only" }));
  service.call(command(setSettings, { ...chat, mode: "muted" }));
  emit(1, 51, false);
  emit(2, 52, false);
  emit(3, 51, true);
  emit(4, 52, true);
  await service.drain(100);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].groups[0].chats[0].target, topic.target);
  assert.equal(items(sent[0])[0].mentioned, true);
  assert.doesNotMatch(JSON.stringify(sent), /private-item|话题 51/);
  assert.equal(service.status.muted, 3);
});

for (const notificationPreview of [true, false]) {
  test(
    "notification previews can differ from Mandatory mail · notification " + notificationPreview,
    async (t) => {
      const f = await fixture(t, { owner: true, includeText: !notificationPreview, notificationPreview });
      const service = await f.start();
      const { hook } = await f.listen();
      const prefix = "测试".repeat(24) + "🌙好";
      const end = "余下内容留在原消息";
      f.snow.send(incoming(-636, prefix + end));
      await until(async () => {
        const s = await f.status();
        return s.mandatory.accepted === 1 && s.notifications.delivery.accepted === 1;
      }, "both preview decisions");
      assert.equal((await f.status()).notifications.includeText, notificationPreview);
      assert.equal(f.mail.mails.length, 1);
      const owner = mailText(f.mail.mails[0]);
      const [item] = items(hook.events[0].body.data);
      assert.equal(item.message_id, -636);
      assert.equal(item.preview, notificationPreview ? prefix + "…" : undefined);
      assert.equal(hook.events[0].raw.includes(end), false);
      assert.equal(owner.includes(prefix + end), !notificationPreview);
      assert.doesNotMatch(JSON.stringify([service.capture, await f.status()]), /测试测试|余下内容/);
    },
  );
}

test("preview permission changes bind a new daemon and subscription scope", async (t) => {
  const f = await fixture(t, { owner: true, includeText: false });
  const service = await f.start();
  await f.listen();
  const saved = {
    ...f.config,
    notifications: { ...f.config.notifications, includeText: true, includeMedia: true, timeZone: "UTC" },
  };
  writeFileSync(f.file, JSON.stringify(saved));
  assert.notEqual(loadConfig(f.file).fingerprint, f.ctx.fingerprint);
  const pending = await child(t, "status", f.file, ["--check"]).done;
  assert.equal(pending.code, 1);
  assert.equal((await f.status()).notifications.includeText, false);
  await service.stop();
  await f.start();
  const active = await child(t, "status", f.file, ["--check"]).done;
  assert.equal(active.code, 0);
  assert.equal(JSON.parse(active.stdout).notifications.delivery.subscriptions, 0);
  assert.equal(JSON.parse(active.stdout).notifications.includeText, true);
  assert.equal(JSON.parse(active.stdout).notifications.includeMedia, true);
  assert.equal(JSON.parse(active.stdout).notifications.timeZone, "UTC");
  assert.doesNotMatch(active.stderr, /尚未应用/);
  const changed = {
    ...saved,
    mandatory: { ...saved.mandatory, email: { ...saved.mandatory.email, dot: "other@example.invalid" } },
  };
  writeFileSync(f.file, JSON.stringify(changed));
  assert.notEqual(loadConfig(f.file).fingerprint, f.ctx.fingerprint);
});

async function graphNotifications(t, media = false) {
  t.mock.method(console, "log", () => {});
  const graph = microsoft(t);
  graph.expired = false;
  const login = await authorizeMicrosoft(clientId, "device");
  const file = configFile(t, {
    version: 1,
    snowluma: { url: "ws://127.0.0.1:1", selfId: self, events: false, reads: ["download_file_image_stream"] },
    mandatory: {
      email: { provider: "microsoft", accountId: login.accountId, clientId, owner, dot, includeText: false },
      rules: [{ message_type: "private" }],
    },
    notifications: { platforms: ["snowluma"], includeText: true, includeMedia: media },
  });
  const ctx = loadConfig(file);
  const key = randomBytes(32).toString("base64url");
  writeFileSync(join(dirname(file), ".env"), cacheKeyName + "=" + key);
  commit([encryptedCache(ctx, login, login.cache, key)]);
  const mandatory = new MandatoryEmail(ctx, ctx.config.mandatory);
  const { service: notifications, sent } = await subscribed(t, ctx, {
    qq: {
      async readPreview() {
        return { base64: png.toString("base64") };
      },
    },
  });
  t.after(() => mandatory.close());
  return { notifications, mandatory, graph, sent };
}

test("Graph delivers owner metadata independently of the webhook preview", async (t) => {
  const { notifications, mandatory, graph, sent } = await graphNotifications(t);
  const prefix = "只在通知中心中显示".padEnd(50, "文");
  const event = decodeEvent(incoming(78, prefix + "不发送的尾部", true), self);
  mandatory.dispatch(event);
  notifications.dispatch(event);
  await until(() => graph.sent.length === 1 && sent.length === 1, "synthetic Graph and callback sends");
  const other = JSON.parse(graph.sent[0].body);
  assert.equal(items(sent[0])[0].preview, prefix + "…");
  assert.doesNotMatch(JSON.stringify(sent), /不发送的尾部/);
  assert.doesNotMatch(other.message.body.content, /只在通知中心/);
  assert.equal(other.saveToSentItems, true);
  assert.equal(other.message.toRecipients[0].emailAddress.address, dot);
});

test("live QQ lookups enrich a notification with public forward fields", async (t) => {
  const f = await fixture(t, {
    owner: true,
    reads: ["get_group_info", "get_forward_msg", "get_group_member_info"],
  });
  const service = await f.start();
  const { hook } = await f.listen();
  const ids = [];
  f.snow.respond = ({ action, params }, reply) => {
    if (action === "get_group_info") {
      assert.deepEqual(params, { group_id: group });
      return reply({ group_id: group, group_name: "临时读到的群名" });
    }
    if (action === "get_group_member_info") {
      assert.deepEqual(params, { group_id: group, user_id: peer });
      return reply({ group_id: group, user_id: peer, card: "临时读到的群名片", nickname: "昵称" });
    }
    assert.equal(action, "get_forward_msg");
    ids.push(params.id);
    reply({
      messages: Array.from({ length: 6 }, (_, i) => ({
        sender: { nickname: "小白" },
        message_id: 84006 + i,
        message: [{ type: "text", data: { text: i >= 4 ? "隐藏尾部" : "第" + (i + 1) + "行" } }],
      })),
    });
  };
  const p = incoming(-702, "");
  f.snow.send({
    ...p,
    sender: {},
    message: [p.message[0], { type: "forward", data: { id: "private-resource-id" } }],
  });
  await until(
    async () => (await f.status()).notifications.delivery.accepted === 1 && f.mail.mails.length === 1,
    "forward notification",
  );
  const chat = hook.events[0].body.data.groups[0].chats[0];
  assert.equal(chat.name, "临时读到的群名");
  assert.equal(chat.target.group_id, group);
  const [item] = chat.items;
  assert.equal(item.message_id, -702);
  assert.equal(item.sender_id, peer);
  assert.equal(item.sender_name, "临时读到的群名片");
  assert.deepEqual(item.forward, {
    title: "小白的聊天记录",
    count: 6,
    lines: [1, 2, 3, 4].map((n) => "小白： 第" + n + "行"),
  });
  assert.doesNotMatch(hook.events[0].raw, /隐藏尾部|84006|private-resource-id/);
  assert.deepEqual(ids, ["private-resource-id"]);
  const state = await f.status();
  assert.equal(state.snowluma.connections, 1);
  assert.equal(state.incoming, 1);
  assert.equal(state.snowluma.pending, 0);
  const owner = mailText(f.mail.mails[0]);
  assert.doesNotMatch(
    owner + JSON.stringify([state, service.capture]),
    /临时读到|隐藏尾部|第1行|小白|private-resource-id/,
  );
});

test("oversized forward lookup falls back without dropping the QQ session or retrying delivery", async (t) => {
  const f = await fixture(t, { reads: ["get_forward_msg"] });
  const service = await f.start();
  const { hook } = await f.listen();
  f.snow.respond = (_, reply) => reply({ messages: [{ message: "z".repeat(4 * 1024 * 1024) }] });
  f.snow.send({ ...incoming(-712, "", true), message: "[CQ:forward,id=too-large]" });
  await until(async () => (await f.status()).notifications.delivery.accepted === 1, "fallback");
  const state = await f.status();
  assert.equal(state.ready, true);
  assert.equal(state.snowluma.connections, 1);
  assert.equal(state.snowluma.pending, 0);
  assert.equal(f.mail.mails.length, 0);
  assert.match(items(hook.events[0].body.data)[0].reference, /消息 ID -712.*合并转发/);
  assert.doesNotMatch(hook.events[0].raw + JSON.stringify(service.capture), /too-large|zzzzz/);
});

test("the callback receives a bounded JPEG from isolated SnowLuma cache frames", ffmpeg, async (t) => {
  const f = await fixture(t, {
    includeText: false,
    includeMedia: true,
    owner: true,
    reads: ["download_file_image_stream"],
  });
  const service = await f.start();
  const { hook } = await f.listen();
  f.snow.respond = ({ action, params, echo }, _, ws) => {
    assert.equal(action, "download_file_image_stream");
    assert.deepEqual(params, { file_id: "only-cached.png" });
    const send = (data) =>
      ws.send(JSON.stringify({ stream: "stream-action", status: "ok", retcode: 0, echo, data }));
    const file_name = "sensitive-name.png";
    const data = png.toString("base64");
    send({ type: "stream", data_type: "file_info", file_size: png.length, file_name, chunk_size: 65536 });
    send({
      type: "stream",
      data_type: "file_chunk",
      index: 0,
      data,
      base64_size: data.length,
      size: png.length,
      progress: 100,
    });
    send({
      type: "response",
      data_type: "file_complete",
      file_name,
      total_chunks: 1,
      total_bytes: png.length,
      message: "complete",
    });
  };
  const p = incoming(-741, "text-is-off");
  f.snow.send({
    ...p,
    group_name: "name-is-off",
    message: [...p.message, { type: "image", data: { file: "only-cached.png" } }],
  });
  await until(
    async () => (await f.status()).notifications.delivery.accepted === 1 && f.mail.mails.length === 1,
    "media notification",
  );
  const state = await f.status();
  assert.equal(state.notifications.includeMedia, true);
  assert.equal(state.notifications.includeText, false);
  assert.deepEqual(state.notifications.thumbnails, { rendered: 1, unavailable: 0 });
  const item = items(hook.events[0].body.data)[0];
  assert.match(item.reference, /消息 ID -741 .*图片/);
  const [image] = item.thumbnails;
  assert.equal(image.mime_type, "image/jpeg");
  const bytes = Buffer.from(image.base64, "base64");
  assert.equal(bytes.readUInt16BE(0), 0xffd8);
  assert.ok(bytes.length <= 96 * 1024);
  const owner = f.mail.mails[0];
  assert.doesNotMatch(owner.raw, /image\/jpeg|multipart/);
  assert.doesNotMatch(
    JSON.stringify([service.capture, state, item, mailText(owner)]),
    /text-is-off|name-is-off|local-only|only-cached|sensitive-name/,
  );
});

test("notification video covers remain isolated from Mandatory Graph mail", ffmpeg, async (t) => {
  const { notifications, mandatory, graph, sent } = await graphNotifications(t, true);
  const packet = { ...incoming(-176, "<body-tag>&hello", true), sender: { nickname: "<nick>" } };
  packet.message.push({ type: "video", data: { thumb: "private-video-thumb.jpg" } });
  const event = decodeEvent(packet, self);
  mandatory.dispatch(event);
  notifications.dispatch(event, packet);
  await until(() => graph.sent.length === 1 && sent.length === 1, "Graph mail and notification preview");
  const { message, saveToSentItems } = JSON.parse(graph.sent[0].body);
  assert.equal(saveToSentItems, true);
  assert.deepEqual(message.toRecipients, [{ emailAddress: { address: dot } }]);
  assert.equal(message.body.contentType, "Text");
  assert.equal(message.attachments, undefined);
  const item = items(sent[0])[0];
  assert.equal(item.thumbnails[0].type, "video");
  assert.equal(item.preview, "<body-tag>&hello");
  assert.equal(sent[0].groups[0].chats[0].name, "<nick>");
  assert.doesNotMatch(
    JSON.stringify([message, notifications.status]),
    /private-video|<body-tag>|<nick>|base64/,
  );
  assert.doesNotMatch(JSON.stringify(sent), /private-video/);
});

test("unsubscribed notifications leave inbound content and preview resources untouched", async (t) => {
  const f = await fixture(t, {
    events: true,
    reads: ["get_forward_msg", "get_group_info", "get_group_member_info"],
  });
  const service = await f.start();
  const hook = await webhook(t, f.cert.tls);
  const denied = await post(f.port, "events/subscribe", {
    ...subscribe(hook.url),
    arguments: { user_id: peer },
  });
  assert.equal(denied.body.error.code, -32602);
  assert.equal(hook.challenges.length, 0);
  const mixed = await post(f.port, "events/subscribe", subscribe(hook.url.replace("callback.", "mixed.")));
  assert.equal(mixed.body.error.code, -32015);
  assert.equal(mixed.body.error.data.reason, "blocked_address");
  assert.equal(hook.challenges.length, 0);
  const packet = incoming(-421, "before-subscription");
  f.snow.send({
    ...packet,
    message: [packet.message[0], { type: "forward", data: { id: "private-forward" } }],
  });
  await until(async () => (await f.status()).incoming === 1, "inbound event");
  const state = (await f.status()).notifications;
  assert.equal(state.received, 0);
  assert.equal(state.delivery.pending, 0);
  assert.equal(state.delivery.attempts, 0);
  assert.ok(f.snow.calls.every(({ action }) => ["get_status", "get_login_info"].includes(action)));
  await f.listen(undefined, hook);
  f.snow.send(incoming(-422, "after-subscription", true));
  await until(() => hook.events.length === 1, "active subscription");
  assert.deepEqual(
    items(hook.events[0].body.data).map((i) => i.message_id),
    [-422],
  );
  assert.equal((await service.stop()).code, 0);
  assert.equal(f.mail.mails.length, 0);
  assert.equal(f.mail.auth, 0);
});

const waitTool = "imdot_experiment_wait_qq";
const waitEnv = { IMDOT_WAIT_QQ: "group:" + group };
const waitArgs = (timeout_seconds = 30, target = address.target) =>
  command(waitTool, { target, timeout_seconds });
const pendingWait = (f, count = 1) =>
  until(async () => (await f.status()).calls.pending === count, "wait pending " + count);

test("QQ wait experiment: configurable HTTP timeout, no automatic renewal", async (t) => {
  const f = await fixture(t);
  const service = await f.start(waitEnv);
  await f.listen();
  const seconds = Number(process.env.IMDOT_TEST_WAIT_SECONDS ?? 1);
  const start = new Date().toISOString();
  const result = (await post(f.port, "tools/call", waitArgs(seconds))).body.result;
  const end = new Date().toISOString();
  const data = result.structuredContent;
  t.diagnostic(JSON.stringify({ start, end, data }));
  assert.equal(data.status, "timeout");
  assert.ok(data.elapsed_ms >= seconds * 1000 - 2);
  assert.ok(Date.parse(data.ended_at) >= Date.parse(data.started_at));
  assert.equal(data.message_id, undefined);
  assert.equal((await f.status()).calls.pending, 0);
  assert.match(service.capture.stderr, new RegExp(data.request_id + " start"));
});

test("QQ wait experiment: a single eligible arrival while other tools, native events and email continue", async (t) => {
  const f = await fixture(t, { owner: true, events: true });
  const service = await f.start(waitEnv);
  const client = new Client(
    { name: "wait-test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + f.port + "/mcp"), {
      requestInit: { headers },
    }),
  );
  assert.equal(client.getProtocolEra(), "modern");
  const tool = (await client.listTools()).tools.find((tool) => tool.name === waitTool);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal((await client.callTool(waitArgs())).isError, true);
  const { hook } = await f.listen();
  const native = await webhook(t, f.cert.tls);
  assert.ok(
    (
      await post(f.port, "events/subscribe", {
        name: "snowluma.group_message",
        arguments: { group_id: group },
        delivery: { mode: "webhook", url: native.url, secret: key(4) },
      })
    ).body.result.id,
  );
  for (const args of [
    waitArgs(0),
    waitArgs(181),
    waitArgs(1.5),
    waitArgs(1, { user_id: group }),
    waitArgs(1, { group_id: group, user_id: peer }),
    waitArgs(1, { group_id: group + 1 }),
  ])
    assert.equal((await client.callTool(args)).isError, true);
  await client.callTool(command(setSettings, { ...address, mode: "mentions_only" }));
  f.snow.send(incoming(-710, "before"));
  await until(async () => (await f.status()).notifications.delivery.accepted === 1, "initial wake");
  const waiting = client.callTool(waitArgs());
  await pendingWait(f);
  assert.equal((await client.callTool(waitArgs())).isError, true);
  assert.equal(
    (await client.callTool(command(getSettings, address))).structuredContent.mode,
    "mentions_only",
  );
  f.snow.send(incoming(-711, "other", true));
  f.snow.send(ordinary(-712, "muted by policy"));
  await until(async () => {
    const s = await f.status();
    return s.mandatory.accepted === 2 && s.events.accepted === 2 && s.notifications.delivery.accepted === 2;
  }, "independent deliveries during wait");
  assert.equal((await f.status()).calls.pending, 1);
  t.diagnostic(new Date().toISOString() + " concurrent tools, email and both webhook paths completed");
  f.snow.send(incoming(-710, "before"));
  const injected = new Date().toISOString();
  f.snow.send(incoming(-713, "eligible"));
  const data = (await waiting).structuredContent;
  const received = new Date().toISOString();
  assert.equal(data.status, "message");
  assert.equal(data.message_id, -713);
  assert.equal(data.preview, "eligible");
  assert.deepEqual(data.target, address.target);
  t.diagnostic(
    JSON.stringify({
      start: data.started_at,
      injected,
      end: data.ended_at,
      received,
      elapsed_ms: data.elapsed_ms,
    }),
  );
  await until(
    () =>
      hook.events.some((e) => items(e.body.data)[0].message_id === -713) &&
      native.events.some((e) => e.body.data.message_id === -713),
    "same native arrival",
  );
  assert.equal(hook.events.filter((e) => items(e.body.data)[0].message_id === -713).length, 1);
  const next = client.callTool(waitArgs());
  await pendingWait(f);
  const reused = incoming(-713, "later arrival");
  f.snow.send({ ...reused, time: reused.time + 1 });
  assert.equal((await next).structuredContent.preview, "later arrival");
  assert.doesNotMatch(service.capture.stderr, /eligible|muted by policy/);
});

test("QQ wait experiment: HTTP disconnect releases slot, shutdown interrupts long call", async (t) => {
  const f = await fixture(t);
  const service = await f.start(waitEnv);
  await f.listen();
  const controller = new AbortController();
  const waiting = post(f.port, "tools/call", waitArgs(180), { signal: controller.signal });
  await pendingWait(f);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  await pendingWait(f, 0);
  assert.match(service.capture.stderr, /wait-qq .* abort/);
  const second = post(f.port, "tools/call", waitArgs(180));
  await pendingWait(f);
  const stop = service.stop();
  assert.equal((await second).body.result.isError, true);
  assert.equal((await stop).code, 0);
});

test("QQ wait experiment: OAuth grant, private target, hidden text and subscription replacement", async (t) => {
  const f = await fixture(t, { oauth: true, includeText: false });
  const grants = new Grants(f.ctx);
  t.after(() => grants.close());
  const issue = () => {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const tokens = grants.exchange(grants.approve(grants.pair(), challenge), verifier);
    return { headers: { ...headers, Authorization: "Bearer " + tokens.access_token } };
  };
  const auth = issue();
  await f.start({ IMDOT_WAIT_QQ: "private:" + peer });
  const { hook } = await f.listen(auth);
  const call = async (options = auth) =>
    (await post(f.port, "tools/call", waitArgs(1, { user_id: peer }), options)).body.result;
  assert.equal((await call(issue())).isError, true);
  const first = call();
  await pendingWait(f);
  f.snow.send(incoming(-721, "no-preview", true));
  const result = await first;
  assert.equal(result.structuredContent.message_id, -721);
  assert.doesNotMatch(JSON.stringify(result), /no-preview/);
  const old = call();
  await pendingWait(f);
  await post(f.port, "events/unsubscribe", cancel(hook.url), auth);
  await f.listen(auth, hook);
  f.snow.send(incoming(-722, "replacement", true));
  assert.equal((await old).isError, true);
  const revoked = call();
  await pendingWait(f);
  grants.revoke(auth.headers.Authorization.slice(7));
  f.snow.send(incoming(-723, "revoked", true));
  assert.equal((await revoked).isError, true);
});
