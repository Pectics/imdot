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
import { Notifications } from "../dist/notifications/service.js";
import { decodeUpdate } from "../dist/telegram/events.js";
import { MailQueue } from "../dist/mail-queue.js";
import { loadConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { Grants } from "../dist/oauth/store.js";
import { getSettings, setSettings } from "../dist/notifications/tools.js";
import { configFile, child, connect, post, headers, freePort, until } from "./support.mjs";
import { snowFixture, env, group, peer, self, incoming } from "./snowluma.mjs";
import { localSmtp, mailText, mimeParts, password, webhook, key, verifySigned } from "./notifications.mjs";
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
    digestPreview,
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
      includeText: digestPreview,
      includeMedia,
      platforms: bot ? ["snowluma", "telegram"] : ["snowluma"],
      ...(!owner ? { email } : {}),
    },
  };
  const file = configFile(t, config);
  const ctx = loadConfig(file);
  const status = () => rpc(ctx, "status");
  async function start(extra = {}) {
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
  return { cert, ctx, file, config, port, mail, snow, status, start };
}

test("one event, two independent emails and a signed webhook; muting with MCP leaves the other paths intact", async (t) => {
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
  assert.equal(f.mail.mails.length, 2);
  assert.equal(f.mail.mails.filter((m) => mailText(m).includes("【SnowLuma · QQ】")).length, 1);
  for (const m of f.mail.mails) {
    assert.match(mailText(m), /test-one/);
    assert.deepEqual(m.recipients, ["RCPT TO:<dot@example.invalid>"]);
  }
  verifySigned(hook.events[0], result.body.result.id, key(4));
  const bodies = f.mail.mails.map(mailText);
  const digest = bodies.find((body) => body.includes("通知中心") || body.includes("【SnowLuma · QQ】"));
  assert.match(digest, /"闲聊小组"（群 23456）/);
  assert.match(digest, /"该群已被封禁"（QQ 34567） · @本人 · 消息 ID -301/);
  assert.doesNotMatch(digest, /昵称/);
  assert.doesNotMatch(
    bodies.find((body) => body !== digest) + JSON.stringify(hook.events[0]),
    /闲聊小组|该群已被封禁|昵称/,
  );
  const changed = await invoke(setSettings, { ...address, mode: "muted", duration: null });
  assert.deepEqual(changed, { ...address, mode: "muted", expires_at: null, mandatory: "always" });
  f.snow.send(incoming(-302, "test-two"));
  await until(async () => {
    const s = await f.status();
    return s.mandatory.accepted === 2 && s.notifications.muted === 1 && s.events.accepted === 2;
  }, "independent mandatory and webhook");
  assert.equal(f.mail.mails.length, 3);
  assert.equal((await f.status()).notifications.digest.pending, 0);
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
  assert.doesNotMatch(
    JSON.stringify([service.capture, restarted.capture, await f.status()]),
    /test-one|test-two|example.invalid|fixture-only/,
  );
  assert.doesNotMatch(readFileSync(join(f.ctx.dir, "notifications.sqlite"), "latin1"), /test-one|test-two/);
});

test("verified OAuth over HTTP can manage a single conversation without native writes or MCP Events", async (t) => {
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
  assert.equal((await post(f.port, "events/list", {}, auth)).body.error.code, -32601);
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
  await until(async () => (await f.status()).notifications.delivery.accepted === 1, "metadata-only email");
  const state = await f.status();
  assert.equal(state.mandatory, null);
  assert.equal(state.notifications.muted, 1);
  const text = mailText(f.mail.mails[0]);
  assert.match(text, /@本人.*-412/);
  assert.doesNotMatch(text, /-411|silent|never-forward-private-text|local-only/);
  assert.equal((await call(getSettings, {})).structuredContent.overrides.length, 1);
  grants.revoke(tokens.access_token);
  assert.equal((await post(f.port, "tools/call", command(getSettings, {}), auth)).status, 401);
  assert.equal((await service.stop()).code, 0);
  assert.deepEqual(
    f.snow.calls.filter((x) => !["get_status", "get_login_info"].includes(x.action)),
    [],
  );
});

test("QQ and Telegram share one digest, grouped by platform on graceful shutdown", async (t) => {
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
  const service = await f.start({ IMDOT_TEST_TELEGRAM_UPDATES: JSON.stringify([update]) });
  f.snow.send(ordinary(-515, "qq-item"));
  await until(async () => (await f.status()).incoming === 2, "two platforms");
  assert.equal((await service.stop()).code, 0);
  assert.equal(f.mail.mails.length, 1);
  const text = mailText(f.mail.mails[0]);
  assert.match(text, /【SnowLuma · QQ】[^【]+qq-item/s);
  assert.match(text, /【Telegram】[^【]+telegram-item/s);
});

test("an unreadable preference store never sends a default-all digest or breaks owner mail", async (t) => {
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

test("MCP 2026-07-28 fetches live topic settings and clears pending QQ previews after mute", async (t) => {
  const f = await fixture(t, { bot: true });
  const service = await f.start();
  const client = new Client(
    { name: "notification-mcp", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + f.port + "/mcp"), {
      requestInit: { headers },
    }),
  );
  assert.equal(client.getProtocolEra(), "modern");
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
  f.snow.send(ordinary(-664, "buffered"));
  await until(async () => (await f.status()).notifications.digest.pending === 1, "buffered while throttled");
  await invoke(setSettings, { ...address, mode: "muted" });
  const state = await f.status();
  assert.equal(state.notifications.digest.pending, 0);
  assert.equal(state.notifications.digest.forgotten, 1);
  await client.close();
  assert.equal((await service.stop()).code, 0);
  assert.equal(f.mail.mails.length, 1);
});

test("Telegram parent mute rechecks pending topics; a direct mention in an override remains eligible", async (t) => {
  const email = {
    owner: "test@example.invalid",
    dot: "dot@example.invalid",
    host: "smtp.example.invalid",
    port: 465,
    tls: "implicit",
    includeText: true,
  };
  const config = {
    version: 1,
    telegram: { botId, polling: true },
    notifications: { platforms: ["telegram"], email },
  };
  const sent = [];
  const service = new Notifications(loadConfig(configFile(t, config)), {
    notificationQueue: () =>
      new MailQueue({
        async send(msg, submit) {
          submit();
          sent.push(msg);
          return { copyFailed: false };
        },
        close() {},
      }),
  });
  t.after(() => service.close());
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
  emit(1, 51, false);
  emit(2, 52, false);
  assert.equal(service.status.digest.pending, 2);
  service.call(command(setSettings, { ...topic, mode: "mentions_only" }));
  assert.equal(service.status.digest.pending, 1);
  service.call(command(setSettings, { ...chat, mode: "muted" }));
  assert.equal(service.status.digest.pending, 0);
  emit(3, 51, true);
  emit(4, 52, true);
  await service.drain(100);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /话题 52/);
  assert.doesNotMatch(sent[0].text, /private-item|话题 51/);
  assert.equal(service.status.muted, 1);
});

for (const digestPreview of [true, false]) {
  test("notification previews can differ from Mandatory mail · digest " + digestPreview, async (t) => {
    const f = await fixture(t, { owner: true, includeText: !digestPreview, digestPreview });
    const service = await f.start();
    const prefix = "测试".repeat(24) + "🌙好";
    const end = "余下内容留在原消息";
    f.snow.send(incoming(-636, prefix + end));
    await until(async () => {
      const s = await f.status();
      return s.mandatory.accepted === 1 && s.notifications.delivery.accepted === 1;
    }, "both preview decisions");
    assert.equal((await f.status()).notifications.includeText, digestPreview);
    const bodies = f.mail.mails.map(mailText);
    const digest = bodies.find((body) => body.includes("【SnowLuma · QQ】"));
    const owner = bodies.find((body) => !body.includes("【SnowLuma · QQ】"));
    assert.ok(digest && owner);
    assert.match(digest, /-636/);
    assert.equal(digest.includes(prefix + "…"), digestPreview);
    assert.equal(digest.includes(end), false);
    assert.equal(owner.includes(prefix + end), !digestPreview);
    assert.doesNotMatch(JSON.stringify([service.capture, await f.status()]), /测试测试|余下内容/);
  });
}

test("status distinguishes pending preview changes without losing the daemon or reopening OAuth", async (t) => {
  const f = await fixture(t, { owner: true, includeText: false });
  const service = await f.start();
  const saved = {
    ...f.config,
    notifications: { ...f.config.notifications, includeText: true, includeMedia: true, timeZone: "UTC" },
  };
  writeFileSync(f.file, JSON.stringify(saved));
  assert.equal(loadConfig(f.file).fingerprint, f.ctx.fingerprint);
  const pending = await child(t, "status", f.file, ["--check"]).done;
  assert.equal(pending.code, 0);
  assert.equal(JSON.parse(pending.stdout).notifications.includeText, false);
  assert.match(pending.stderr, /正文预览尚未应用.*关闭/);
  assert.match(pending.stderr, /缩略图设置尚未应用/);
  assert.match(pending.stderr, /显示时区尚未应用/);
  await service.stop();
  await f.start();
  const active = await child(t, "status", f.file, ["--check"]).done;
  assert.equal(active.code, 0);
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
  const notifications = new Notifications(ctx, mandatory, {
    qq: {
      async readPreview() {
        return { base64: png.toString("base64") };
      },
    },
  });
  t.after(() => {
    notifications.close();
    mandatory.close();
  });
  return { notifications, mandatory, graph };
}

test("Microsoft Graph receives a 50-character notification preview while owner mail stays metadata-only", async (t) => {
  const { notifications, mandatory, graph } = await graphNotifications(t);
  const prefix = "只在通知中心中显示".padEnd(50, "文");
  const event = decodeEvent(incoming(78, prefix + "不发送的尾部", true), self);
  mandatory.dispatch(event);
  notifications.dispatch(event);
  await until(() => graph.sent.length === 2, "two synthetic Graph sends");
  const requests = graph.sent.map((options) => JSON.parse(options.body));
  const digest = requests.find((r) => r.message.subject.includes("通知中心"));
  const other = requests.find((r) => r !== digest);
  assert.equal(digest.message.body.contentType, "Text");
  assert.ok(digest.message.body.content.includes(prefix + "…"));
  assert.doesNotMatch(digest.message.body.content, /不发送的尾部/);
  assert.doesNotMatch(other.message.body.content, /只在通知中心/);
  for (const r of requests) {
    assert.equal(r.saveToSentItems, true);
    assert.equal(r.message.toRecipients[0].emailAddress.address, dot);
  }
});

test("live QQ resource-only forwards enrich the selected SMTP digest without affecting owner mail or events", async (t) => {
  const f = await fixture(t, {
    owner: true,
    reads: ["get_group_info", "get_forward_msg", "get_group_member_info"],
  });
  const service = await f.start();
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
    async () => (await f.status()).notifications.delivery.accepted === 1 && f.mail.mails.length === 2,
    "forward digest",
  );
  const mime = f.mail.mails.find((m) => /multipart\/alternative/.test(m.raw));
  assert.ok(mime);
  const parts = mimeParts(mime.raw);
  assert.deepEqual(
    parts.map((p) => p.type),
    ["text/plain", "text/html"],
  );
  for (const { body } of parts) {
    assert.match(
      body,
      /临时读到的群名.*23456.*临时读到的群名片.*34567.*消息 ID -702.*小白的聊天记录.*第1行.*第4行.*查看 6 条转发消息/s,
    );
    assert.doesNotMatch(body, /隐藏尾部|84006|private-resource-id/);
  }
  assert.deepEqual(ids, ["private-resource-id"]);
  const state = await f.status();
  assert.equal(state.snowluma.connections, 1);
  assert.equal(state.incoming, 1);
  assert.equal(state.snowluma.pending, 0);
  const owner = mailText(f.mail.mails.find((m) => m !== mime));
  assert.doesNotMatch(
    owner + JSON.stringify([state, service.capture]),
    /临时读到|隐藏尾部|第1行|小白|private-resource-id/,
  );
});

test("oversized forward lookup falls back without dropping the QQ session or retrying delivery", async (t) => {
  const f = await fixture(t, { reads: ["get_forward_msg"] });
  const service = await f.start();
  f.snow.respond = (_, reply) => reply({ messages: [{ message: "z".repeat(4 * 1024 * 1024) }] });
  f.snow.send({ ...incoming(-712, "", true), message: "[CQ:forward,id=too-large]" });
  await until(async () => (await f.status()).notifications.delivery.accepted === 1, "fallback");
  const state = await f.status();
  assert.equal(state.ready, true);
  assert.equal(state.snowluma.connections, 1);
  assert.equal(state.snowluma.pending, 0);
  assert.equal(f.mail.mails.length, 1);
  assert.match(mailText(f.mail.mails[0]), /消息 ID -712.*\[合并转发\]/);
  assert.doesNotMatch(mailText(f.mail.mails[0]) + JSON.stringify(service.capture), /too-large|zzzzz/);
});

test(
  "SMTP accepts a CID thumbnail from isolated SnowLuma cache frames without exposing the cache ID",
  ffmpeg,
  async (t) => {
    const f = await fixture(t, {
      includeText: false,
      includeMedia: true,
      owner: true,
      reads: ["download_file_image_stream"],
    });
    const service = await f.start();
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
      async () => (await f.status()).notifications.delivery.accepted === 1 && f.mail.mails.length === 2,
      "SMTP media digest",
    );
    const state = await f.status();
    assert.equal(state.notifications.includeMedia, true);
    assert.equal(state.notifications.includeText, false);
    assert.deepEqual(state.notifications.thumbnails, { rendered: 1, unavailable: 0 });
    const msg = f.mail.mails.find((m) => m.raw.includes("multipart/related"));
    assert.ok(msg);
    assert.deepEqual(msg.recipients, ["RCPT TO:<dot@example.invalid>"]);
    const [text, html, image] = mimeParts(msg.raw);
    assert.match(text.body, /消息 ID -741 .*图片.*图片缩略图/s);
    assert.match(html.body, /消息 ID -741.*图片缩略图/s);
    const cid = html.body.match(/src="cid:([^"]+)"/)[1];
    assert.ok(image.head.includes("Content-ID: <" + cid + ">"));
    assert.equal(image.type, "image/jpeg");
    assert.equal(image.bytes.readUInt16BE(0), 0xffd8);
    assert.ok(image.bytes.length <= 96 * 1024);
    const owner = f.mail.mails.find((m) => m !== msg);
    assert.doesNotMatch(owner.raw, /image\/jpeg|multipart/);
    assert.doesNotMatch(
      JSON.stringify([service.capture, state, text.body, html.body, image.head, mailText(owner)]),
      /text-is-off|name-is-off|local-only|only-cached|sensitive-name/,
    );
  },
);

test(
  "Graph uses inline JPEG attachments for rich digests and keeps Mandatory mail text-only",
  ffmpeg,
  async (t) => {
    const { notifications, mandatory, graph } = await graphNotifications(t, true);
    const packet = { ...incoming(-176, "<body-tag>&hello", true), sender: { nickname: "<nick>" } };
    packet.message.push({ type: "video", data: { thumb: "private-video-thumb.jpg" } });
    const event = decodeEvent(packet, self);
    mandatory.dispatch(event);
    notifications.dispatch(event, packet);
    await until(() => graph.sent.length === 2, "Graph inline image");
    const requests = graph.sent.map((options) => JSON.parse(options.body));
    const { message: digest, saveToSentItems } = requests.find((r) => r.message.subject.includes("通知中心"));
    const other = requests.find((r) => r.message !== digest).message;
    assert.equal(saveToSentItems, true);
    assert.deepEqual(digest.toRecipients, [{ emailAddress: { address: dot } }]);
    assert.equal(digest.body.contentType, "HTML");
    assert.equal(digest.attachments.length, 1);
    const [pic] = digest.attachments;
    assert.equal(pic["@odata.type"], "#microsoft.graph.fileAttachment");
    assert.equal(pic.contentType, "image/jpeg");
    assert.equal(pic.isInline, true);
    assert.ok(pic.name.includes("-176"));
    assert.ok(digest.body.content.includes('src="cid:' + pic.contentId + '"'));
    assert.match(digest.body.content, /&lt;nick&gt;.*消息 ID -176.*&lt;body-tag&gt;&amp;hello.*视频封面/s);
    assert.equal(Buffer.from(pic.contentBytes, "base64").readUInt16BE(0), 0xffd8);
    assert.equal(other.body.contentType, "Text");
    assert.equal(other.attachments, undefined);
    assert.doesNotMatch(
      JSON.stringify([other, digest.body, notifications.status]),
      /private-video|<body-tag>|<nick>|base64/,
    );
  },
);
