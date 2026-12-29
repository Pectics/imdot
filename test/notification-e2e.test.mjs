import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Notifications } from "../dist/notifications/service.js";
import { decodeUpdate } from "../dist/telegram/events.js";
import { MailQueue } from "../dist/mail-queue.js";
import { loadConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { Grants } from "../dist/oauth/store.js";
import { getSettings, setSettings } from "../dist/notifications/tools.js";
import { configFile, child, connect, post, headers, freePort, until } from "./support.mjs";
import { snowFixture, env, group, peer, incoming } from "./snowluma.mjs";
import { localSmtp, mailText, password, webhook, key, verifySigned } from "./notifications.mjs";
import { localTls } from "./tls.mjs";
import { botId, chatId, env as tgEnv } from "./telegram-fixture.mjs";

const address = { platform: "snowluma", target: { group_id: group } };
const command = (name, args) => ({ name, arguments: args });
const ordinary = (id, text) => ({ ...incoming(id, text), message: [{ type: "text", data: { text } }] });

async function fixture(
  t,
  { owner = false, events = false, bot = false, oauth = false, includeText = true } = {},
) {
  const cert = localTls(t);
  const mail = await localSmtp(t, cert.tls);
  const email = { ...mail.config, includeText };
  const port = await freePort();
  const snow = await snowFixture(t);
  const config = {
    version: 1,
    mcp: { transport: "http", port, ...(oauth ? { publicOrigin: "https://test.example.invalid" } : {}) },
    snowluma: { ...snow.config, reads: [], writes: [], events },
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
    notifications: { platforms: bot ? ["snowluma", "telegram"] : ["snowluma"], ...(!owner ? { email } : {}) },
  };
  const file = configFile(t, config);
  const ctx = loadConfig(file);
  const status = () => rpc(ctx, "status");
  async function start(extra = {}) {
    const service = child(t, "start", file, [], {
      ...env,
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
  f.snow.send(incoming(-301, "test-one"));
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
  const tokens = grants.exchange(grants.approve(grants.pair(), challenge, true), verifier);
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
  assert.doesNotMatch(text, /-411|silent|never-forward-private-text/);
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
