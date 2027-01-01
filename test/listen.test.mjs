import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { chmodSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { catalog } from "../dist/catalog.js";
import { parseConfig, loadConfig } from "../dist/config.js";
import { parseListen, listenName, maxWaitSeconds } from "../dist/notifications/listen-tools.js";
import { debounceMs } from "../dist/notifications/batch.js";
import { setSettings } from "../dist/notifications/tools.js";
import { decodeEvent } from "../dist/snowluma/messages.js";
import { decodeUpdate } from "../dist/telegram/events.js";
import { center, items, subscribe, cancel, defaultUrl } from "./notification-fixture.mjs";
import { key as secret } from "./notifications.mjs";
import { incoming, self, group, peer } from "./snowluma.mjs";
import { configFile } from "./support.mjs";
import { botId, chatId } from "./telegram-fixture.mjs";

const leaseMs = maxWaitSeconds * 1000;
const config = {
  version: 1,
  snowluma: { selfId: self, url: "ws://127.0.0.1:9", reads: [], events: false },
  telegram: { botId, polling: true, reads: [] },
  notifications: { platforms: ["snowluma", "telegram"], includeText: true },
};
const groupId = "snowluma:group:" + group;
const dmId = "snowluma:dm:" + peer;
const first = "a".repeat(43),
  second = "b".repeat(43);
const otherUrl = defaultUrl + "/other";
const call = (name, args) => ({ name, arguments: args });
const listen = (conversation_id = groupId, extra = {}) => call(listenName, { conversation_id, ...extra });
const ack = ({ conversation_id, receipt }) => listen(conversation_id, { ack: receipt, timeout_seconds: 0 });
const emptySignal = () => new AbortController().signal;
const msgIds = (sent) => sent.flatMap((r) => items(r.body.data).map((i) => i.message_id));
const ok = { status: 204, body: "" };
const verify = (raw) => ({ status: 200, body: JSON.stringify({ challenge: JSON.parse(raw).challenge }) });

test("one listen tool validates waits and final ACKs identically in MCP and the daemon", () => {
  const validate = new AjvJsonSchemaValidator();
  assert.equal(catalog(parseConfig({ ...config, notifications: undefined })).tools.length, 0);
  for (const platforms of [["snowluma"], ["telegram"], ["telegram", "snowluma"]]) {
    const { tools } = catalog(parseConfig({ ...config, notifications: { platforms } }), true);
    const tool = tools.find((t) => t.name === listenName);
    assert.ok(tool);
    assert.equal(tool.outputSchema.type, "object");
    assert.doesNotMatch(JSON.stringify(tool.outputSchema), /\$schema|draft-07|\$ref/);
    const validateResult = validate.getValidator(tool.outputSchema);
    assert.equal(validateResult({}).valid, false);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.doesNotMatch(JSON.stringify(tool.inputSchema), /\$schema|draft-07|\$ref/);
    assert.deepEqual(tool._meta.securitySchemes, [{ type: "oauth2", scopes: ["imdot"] }]);
    assert.equal(tool.annotations.idempotentHint, false);
    const validateArgs = validate.getValidator(tool.inputSchema);
    const receipt = "rcpt_" + "a".repeat(43);
    const id = platforms.includes("snowluma") ? dmId : "telegram:group:-9:thread:9";
    const result = { conversation_id: id, event_id: "evt_01234567-89ab-cdef-0123-456789abcdef" };
    for (const status of ["acked", "expired"]) {
      assert.equal(validateResult({ ...result, status }).valid, true);
      assert.equal(validateResult({ ...result, status, receipt }).valid, false);
    }
    assert.throws(() => parseListen(platforms, call("imdot_ack", { conversation_id: id, receipt })), {
      code: -32602,
    });
    const check = (command, valid) => {
      assert.equal(validateArgs(command.arguments).valid, valid, JSON.stringify(command));
      const parse = () => parseListen(platforms, command);
      if (valid) assert.doesNotThrow(parse);
      else assert.throws(parse, { code: -32602 });
    };
    check(listen("snowluma:group:1"), platforms.includes("snowluma"));
    check(listen("telegram:group:-1:direct:9"), platforms.includes("telegram"));
    check(listen(id, { timeout_seconds: 90, ack: receipt, subscription_id: "sub_" + "A".repeat(43) }), true);
    check(listen(id, { timeout_seconds: 1 }), true);
    check(listen(id, { ack: receipt }), true);
    check(listen(id, { subscription_id: "sub_" + "A".repeat(43) }), true);
    check(listen(id, { timeout_seconds: 0, ack: receipt, subscription_id: "sub_" + "A".repeat(43) }), false);
    check(listen(id, { timeout_seconds: 0, receipt }), false);
    check(listen(id, { timeout_seconds: 1, ack_timeout_seconds: 120 }), true);
    check(listen(id, { timeout_seconds: 0, ack: receipt, ack_timeout_seconds: 1 }), false);
    for (const value of [-1, 0, 1.5, "15", null]) check(listen(id, { ack_timeout_seconds: value }), false);
    check(ack({ conversation_id: id, receipt }), true);
    for (const value of [0, -1, 91, 1.1, "90", null]) check(listen(id, { timeout_seconds: value }), false);
    for (const extra of [
      { grant: first },
      { max: 1 },
      { target: {} },
      { subscription_id: "x" },
      { ack: [receipt] },
      { ack: 1 },
      { ack: null },
      { ack: "" },
    ])
      check(listen(id, extra), false);
    for (const value of [null, [], [receipt], "evt_123", receipt + "x", undefined])
      check(ack({ conversation_id: id, receipt: value }), false);
    for (const command of [
      listen("*"),
      listen("snowluma:dm:12:thread:4"),
      listen("telegram:group:1"),
      listen(id, { conversation_id: [id] }),
      listen(id, { timeout_seconds: 0, ack: receipt, event_id: "forged" }),
    ])
      check(command, false);
  }
});

function mockTime(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_800_000_000_000 });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
}

function start(t, options = {}, ctx = loadConfig(configFile(t, config))) {
  const f = center(t, ctx, options);
  const { service } = f;
  function emit(id, text = "packet-" + id, direct = false, extra = {}) {
    const packet = { ...incoming(id, text, direct), ...extra };
    const event = decodeEvent(packet, self);
    if (event) service.dispatch(event, packet);
  }
  function telegram(id, extra = {}) {
    const update = {
      update_id: id,
      message: {
        message_id: id,
        date: 1770000000,
        from: { id: peer },
        chat: { id: chatId, type: "supergroup" },
        text: "tg" + id,
        ...extra,
      },
    };
    service.dispatch(decodeUpdate(update, botId), update);
  }
  const invoke = (params, grant, signal = emptySignal()) => service.listener.call(params, grant, signal);
  return { ...f, ctx, events: service.events, emit, telegram, invoke };
}

test("the caller sets the ACK deadline at return; an unconfirmed burst falls back in order", async (t) => {
  const tick = mockTime(t);
  const f = start(t);
  await f.events.change(subscribe(), false);
  f.emit(1);
  const waiting = f.invoke(listen(groupId, { timeout_seconds: 5, ack_timeout_seconds: 2 }));
  await tick(4500);
  f.emit(2);
  const hit = await waiting;
  assert.equal(Date.parse(hit.ack_deadline), Date.now() + 2000);
  assert.equal(hit.message_id, 2);
  assert.equal(hit.items[0].event_id, hit.event_id);
  await tick(1999);
  f.emit(3);
  f.emit(2);
  assert.equal(f.service.status.listen.buffered, 2);
  await assert.rejects(f.invoke(listen()), /待确认/);
  await assert.rejects(f.invoke(ack({ ...hit, receipt: "rcpt_" + "a".repeat(43) })));
  await assert.rejects(f.invoke(ack({ ...hit, conversation_id: dmId })));
  assert.deepEqual(msgIds(f.sent), [1]);
  await tick(1);
  const late = await f.invoke(ack(hit));
  assert.deepEqual(late, { status: "expired", event_id: hit.event_id, conversation_id: groupId });
  assert.deepEqual(await f.invoke(ack(hit)), late);
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [1, 2, 3, 2]);
  const batch = items(f.sent[1].body.data);
  assert.equal(batch.length, 3);
  assert.equal(batch[0].event_id, hit.event_id);
  assert.notEqual(batch[2].event_id, hit.event_id);
  assert.equal(f.service.status.listen.pending, 0);
});

test("ACK and continue immediately returns the exact backlog; final and stale ACKs cannot confirm the tail", async (t) => {
  const tick = mockTime(t);
  const f = start(t);
  await f.events.change(subscribe(), false);
  const first = f.invoke(listen(groupId, { timeout_seconds: 7 }));
  f.emit(41);
  const hit = await first;
  assert.equal(Date.parse(hit.ack_deadline), Date.now() + 7000);
  f.emit(42);
  f.emit(43);
  const next = await f.invoke(
    listen(groupId, { ack: hit.receipt, timeout_seconds: 1, ack_timeout_seconds: 120 }),
  );
  assert.equal(next.acknowledged.event_id, hit.event_id);
  assert.equal(Date.parse(next.ack_deadline), Date.now() + 120000);
  assert.equal(next.has_more, false);
  assert.deepEqual(
    next.items.map((x) => x.message_id),
    [42, 43],
  );
  assert.equal(f.service.status.listen.held, 2);
  f.emit(44);
  f.emit(45);
  assert.equal((await f.invoke(ack(hit))).status, "acked");
  await assert.rejects(f.invoke(listen(groupId, { ack: hit.receipt })), /待确认/);
  await tick(leaseMs);
  await tick(debounceMs);
  assert.equal(f.sent.length, 0);
  const done = await f.invoke(ack(next));
  assert.deepEqual(await f.invoke(ack(next)), done);
  assert.equal(done.status, "acked");
  assert.equal(f.service.status.listen.acked, 3);
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [44, 45]);
  assert.equal(f.service.status.listen.pending, 0);
});

test("a final ACK works offline and leaves an existing wait untouched", async (t) => {
  const tick = mockTime(t);
  let online = true;
  const f = start(t, { online: () => online });
  await f.events.change(subscribe(), false);
  const initial = f.invoke(listen());
  f.emit(41);
  const hit = await initial;
  const waiting = f.invoke(listen(dmId));
  await assert.rejects(f.invoke(listen(dmId)), /已有相同等待/);
  assert.equal(f.service.status.listen.held, 1);
  online = false;
  await assert.rejects(f.invoke(listen(dmId)), /尚未就绪/);
  const done = await f.invoke(ack(hit));
  assert.deepEqual(done, { status: "acked", conversation_id: groupId, event_id: hit.event_id });
  assert.deepEqual(await f.invoke(ack(hit)), done);
  assert.equal(f.service.status.listen.waiting, 1);
  assert.equal(f.service.status.listen.acked, 1);
  assert.equal(f.service.status.listen.timeouts, 0);
  online = true;
  f.emit(42, "direct", true);
  const next = await waiting;
  assert.equal(next.message_id, 42);
  await f.invoke(ack(next));
  f.emit(43);
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [43]);
});

test("a piggybacked ACK commits once even when the next listen times out or is cancelled", async (t) => {
  const tick = mockTime(t);
  const f = start(t);
  await f.events.change(subscribe(), false);
  for (const cancel of [false, true]) {
    const initial = f.invoke(listen());
    f.emit(cancel ? 45 : 44);
    const hit = await initial;
    const controller = new AbortController();
    const waiting = f.invoke(
      listen(groupId, { ack: hit.receipt, timeout_seconds: 1 }),
      undefined,
      controller.signal,
    );
    assert.equal(f.service.status.listen.pending, 0);
    const done = { status: "acked", conversation_id: groupId, event_id: hit.event_id };
    if (cancel) {
      controller.abort();
      await assert.rejects(waiting, /取消/);
    } else {
      await tick(1000);
      const quiet = await waiting;
      assert.equal(quiet.status, "timeout");
      assert.deepEqual(quiet.acknowledged, done);
    }
    assert.deepEqual(await f.invoke(ack(hit)), done);
  }
  assert.equal(f.service.status.listen.acked, 2);
  assert.equal(f.service.status.listen.timeouts, 1);
  assert.equal(f.service.status.listen.waiting, 0);
  await tick(leaseMs);
  await tick(debounceMs);
  assert.equal(f.sent.length, 0);
});

test("two topics and a DM hold independent calls; muted, non-mention and protected content obey the normal policy", async (t) => {
  const tick = mockTime(t);
  const f = start(t);
  await f.events.change(subscribe(), false);
  const set = (platform, target, mode) => f.service.call(call(setSettings, { platform, target, mode }));
  set("telegram", { chat_id: chatId }, "muted");
  set("telegram", { chat_id: chatId, message_thread_id: 7 }, "mentions_only");
  set("snowluma", { group_id: group }, "mentions_only");
  const tg = "telegram:group:" + chatId;
  const topic = f.invoke(listen(tg + ":thread:7"));
  const other = f.invoke(listen(tg + ":thread:8", { timeout_seconds: 1 }));
  const direct = f.invoke(listen(dmId));
  const groupWait = f.invoke(listen());
  f.telegram(1, { message_thread_id: 7 });
  f.telegram(2, { message_thread_id: 8 });
  f.emit(3, "silenced", false, { message: "silenced" });
  f.emit(4, "not from self", false, { user_id: self });
  f.emit(5, "not from other account", false, { self_id: self + 1 });
  assert.equal(f.service.status.listen.waiting, 4);
  f.telegram(6, {
    message_thread_id: 7,
    text: "hello",
    entities: [{ type: "text_mention", offset: 0, length: 5, user: { id: botId } }],
    has_protected_content: true,
  });
  f.emit(7, "allowed");
  f.emit(8, "private", true);
  const hit = await topic;
  assert.equal(hit.conversation_id, tg + ":thread:7");
  assert.equal(hit.update_id, 6);
  assert.equal(hit.preview, undefined);
  assert.equal((await direct).message_id, 8);
  assert.equal((await groupWait).message_id, 7);
  for (const event of [hit, await direct, await groupWait]) await f.invoke(ack(event));
  await tick(1000);
  assert.equal((await other).status, "timeout");
  assert.equal(f.service.status.muted, 3);
  assert.equal(f.sent.length, 0);
  set("telegram", { chat_id: chatId }, "normal");
  const topicWait = f.invoke(listen(tg + ":direct:22"));
  f.telegram(9, { direct_messages_topic: { topic_id: 23 } });
  f.telegram(10, { direct_messages_topic: { topic_id: 22 } });
  const result = await topicWait;
  assert.equal(result.update_id, 10);
  await f.invoke(ack(result));
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [9]);
  assert.equal(f.sent[0].body.data.groups[0].chats[0].conversation_id, tg + ":direct:23");
});

test("two subscriptions of one grant require explicit routing; other grants get independent receipts", async (t) => {
  const tick = mockTime(t);
  const f = start(t, { grantActive: () => true });
  const main = await f.events.change(subscribe(), false, first);
  await f.events.change(subscribe(otherUrl), false, first);
  const distant = await f.events.change(subscribe(otherUrl + "2"), false, second);
  await assert.rejects(f.invoke(listen(), first), /多个通知订阅/);
  await assert.rejects(f.invoke(listen(groupId, { subscription_id: distant.id }), first));
  const a = f.invoke(listen(groupId, { subscription_id: main.id }), first);
  const b = f.invoke(listen(), second);
  f.emit(11);
  const [l, r] = await Promise.all([a, b]);
  assert.equal(l.event_id, r.event_id);
  assert.notEqual(l.receipt, r.receipt);
  await assert.rejects(f.invoke(ack(l), second));
  await assert.rejects(f.invoke(ack(l)));
  assert.equal((await f.invoke(ack(l), first)).status, "acked");
  await tick(leaseMs);
  await tick(debounceMs);
  assert.deepEqual(f.sent.map((x) => x.url).sort(), [otherUrl, otherUrl + "2"]);
  assert.ok(f.sent.every((x) => items(x.body.data)[0].event_id === l.event_id));
  assert.equal((await f.invoke(ack(r), second)).status, "expired");
});

test("renewal preserves a waiter, replacement does not inherit it or its outbox even across restart", async (t) => {
  const tick = mockTime(t);
  const f = start(t, { grantActive: () => true });
  await f.events.change(subscribe(), false, first);
  const waiting = f.invoke(listen(), first);
  await f.events.change(subscribe(defaultUrl, secret(9)), false, first);
  f.emit(12);
  const prior = await waiting;
  const stale = f.invoke(listen(dmId), first);
  const cancelled = assert.rejects(stale, /失效/);
  await f.events.change(cancel(), true, first);
  await f.events.change(subscribe(), false, first);
  await tick(500);
  await cancelled;
  f.emit(13);
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [13]);
  const next = f.invoke(listen(), first);
  f.emit(14);
  const secondLease = await next;
  await f.events.change(subscribe(), false, second);
  await assert.rejects(f.invoke(ack(secondLease), second));
  f.service.close();
  const g = start(t, { grantActive: () => true }, f.ctx);
  await tick(leaseMs);
  await tick(debounceMs);
  assert.equal(g.sent.length, 0);
  assert.equal(g.service.status.listen.pending, 0);
  assert.equal((await g.invoke(ack(prior), first)).status, "expired");
  g.emit(15);
  await tick(debounceMs);
  assert.deepEqual(msgIds(g.sent), [15]);
});

test("ACK loses at the exact deadline, including before a sweep and while a fallback request is in flight", async (t) => {
  const tick = mockTime(t);
  const gate = Promise.withResolvers();
  const attempts = [];
  const f = start(t, {
    post: async (_row, id, raw, challenge) => {
      if (challenge) return verify(raw);
      attempts.push([id, raw]);
      return gate.promise;
    },
  });
  await f.events.change(subscribe(), false);
  const wait = f.invoke(listen());
  f.emit(16);
  const hit = await wait;
  t.mock.timers.setTime(Date.parse(hit.ack_deadline));
  assert.equal((await f.invoke(ack(hit))).status, "expired");
  await tick(500);
  assert.equal(attempts.length, 1);
  assert.equal((await f.invoke(ack(hit))).status, "expired");
  gate.resolve(ok);
  await settle();
  await tick(1500);
  assert.equal(attempts.length, 1);
  assert.equal(f.service.status.listen.pending, 0);
});

test("durable outbox replays an uncertain native outcome with the same signed payload only to the original account", async (t) => {
  const tick = mockTime(t);
  let attempt;
  const f = start(t, {
    post: async (_row, id, raw, challenge, signal) => {
      if (challenge) return verify(raw);
      attempt = { id, raw };
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve(ok), { once: true }));
    },
  });
  await f.events.change(subscribe(), false);
  const wait = f.invoke(listen());
  f.emit(17);
  const hit = await wait;
  await tick(leaseMs);
  await tick(debounceMs);
  assert.equal(attempt.id, hit.event_id);
  f.service.close();
  let online = false;
  const g = start(t, { online: (platform) => platform === "telegram" || online }, f.ctx);
  await tick(1000);
  assert.equal(g.sent.length, 0);
  assert.equal((await g.invoke(ack(hit))).status, "expired");
  online = true;
  await tick(500);
  await tick(debounceMs);
  assert.equal(g.sent.length, 1);
  assert.deepEqual({ id: g.sent[0].id, raw: g.sent[0].raw }, attempt);
  const again = g.invoke(listen());
  g.emit(18);
  const old = await again;
  g.service.close();
  writeFileSync(
    f.ctx.file,
    JSON.stringify({ ...config, snowluma: { ...config.snowluma, selfId: self + 1 } }),
  );
  const replaced = start(t, {}, loadConfig(f.ctx.file));
  await replaced.events.change(subscribe(), false);
  await tick(leaseMs);
  await tick(debounceMs);
  assert.equal(replaced.sent.length, 0);
  await assert.rejects(replaced.invoke(ack(old)));
  replaced.service.close();
  const restored = start(t, {}, f.ctx);
  await tick(leaseMs);
  await tick(debounceMs);
  assert.equal(restored.sent.length, 0);
});

test("storage failures never grant a phantom receipt or silence the ordinary route", async (t) => {
  const tick = mockTime(t);
  const f = start(t);
  await f.events.change(subscribe(), false);
  const path = join(f.ctx.dir, "listen.sqlite");
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER full BEFORE INSERT ON receipts BEGIN SELECT RAISE(FAIL,'private error'); END");
  const wait = f.invoke(listen());
  f.emit(19);
  await assert.rejects(wait, /监听暂不可用/);
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [19]);
  db.exec("DROP TRIGGER full");
  const second = f.invoke(listen());
  f.emit(20, "private-preview");
  const hit = await second;
  db.exec("CREATE TRIGGER full BEFORE UPDATE ON receipts BEGIN SELECT RAISE(FAIL,'private error'); END");
  await assert.rejects(f.invoke(ack(hit)), /监听暂不可用/);
  await tick(leaseMs);
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [19, 20]);
  await tick(2000);
  assert.deepEqual(msgIds(f.sent), [19, 20]);
  db.exec("DROP TRIGGER full");
  await tick(500);
  assert.equal(f.service.status.listen.pending, 0);
  assert.doesNotMatch(readFileSync(path, "latin1"), /private-preview|rcpt_/);
  f.service.close();
  chmodSync(path, 0o644);
  const broken = start(t, {}, f.ctx);
  await assert.rejects(broken.invoke(listen()), /监听暂不可用/);
  broken.emit(21);
  await tick(debounceMs);
  assert.deepEqual(msgIds(broken.sent), [21]);
  assert.equal(broken.service.status.listen.available, false);
});

test("waiter slots are bounded independently of the number of buffered items", async (t) => {
  const f = start(t);
  await f.events.change(subscribe(), false);
  const controller = new AbortController();
  const waits = [];
  for (let i = 1; i <= 16; i++)
    waits.push(assert.rejects(f.invoke(listen("snowluma:dm:" + i), undefined, controller.signal), /取消/));
  await assert.rejects(f.invoke(listen()), /容量/);
  controller.abort();
  await Promise.all(waits);
  assert.equal(f.service.status.listen.waiting, 0);
  const wait = f.invoke(listen());
  f.emit(1);
  const hit = await wait;
  for (let n = 2; n <= 161; n++) f.emit(n);
  assert.equal(f.service.status.listen.buffered, 160);
  const batch = await f.invoke(listen(groupId, { ack: hit.receipt }));
  assert.equal(batch.items.length, 160);
  assert.equal(batch.has_more, false);
  assert.deepEqual(
    batch.items.map((x) => x.message_id),
    Array.from({ length: 160 }, (_, i) => i + 2),
  );
  await f.invoke(ack(batch));
  assert.equal(f.service.status.listen.pending, 0);
  assert.equal(f.sent.length, 0);
});

test("a temporarily unreadable grant stops sending without destroying a previously leased fallback", async (t) => {
  const tick = mockTime(t);
  let unavailable = false;
  const f = start(t, {
    grantActive: () => {
      if (unavailable) throw new Error("temporary grant DB problem");
      return true;
    },
  });
  await f.events.change(subscribe(), false, first);
  const wait = f.invoke(listen(), first);
  f.emit(22);
  const hit = await wait;
  unavailable = true;
  await tick(leaseMs + 500);
  assert.equal(f.sent.length, 0);
  assert.equal(f.service.status.listen.pending, 1);
  unavailable = false;
  await tick(500);
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [22]);
  assert.equal(f.sent[0].id, hit.event_id);
  assert.equal(f.service.status.listen.pending, 0);
});

test("a shortened renewal releases the fallback before expiry, a cancelled subscription never receives it", async (t) => {
  const tick = mockTime(t);
  const ctx = loadConfig(
    configFile(t, { ...config, snowluma: { ...config.snowluma, reads: ["get_group_info"] } }),
  );
  let reads = 0;
  const f = start(
    t,
    {
      sources: {
        qq: {
          readPreview: async () => {
            reads++;
            return new Promise(() => {});
          },
        },
      },
    },
    ctx,
  );
  await f.events.change(subscribe(), false);
  const wait = f.invoke(listen());
  f.emit(23);
  const hit = await wait;
  await f.events.change({ ...subscribe(), ttlMs: 2000 }, false);
  await tick(1000);
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [23]);
  assert.equal(reads, 0);
  assert.equal((await f.invoke(ack(hit))).status, "expired");
  await f.events.change(subscribe(), false);
  const other = f.invoke(listen());
  f.emit(24);
  await other;
  await f.events.change(cancel(), true);
  await tick(leaseMs);
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [23]);
  assert.equal(f.service.status.listen.retired, 1);
});

test("a saturated queue defers a durable fallback without consuming a slot or losing the event", async (t) => {
  const tick = mockTime(t);
  const gate = Promise.withResolvers();
  const delivered = [];
  const f = start(t, {
    post: async (_row, id, raw, challenge) => {
      if (challenge) return verify(raw);
      delivered.push(id);
      return gate.promise;
    },
  });
  await f.events.change(subscribe(), false);
  const wait = f.invoke(listen(groupId, { ack_timeout_seconds: 200 }));
  f.emit(25);
  const hit = await wait;
  const size = f.events.status.capacity + 4;
  await tick(200000 - size * debounceMs - 500);
  // Saturate the real queue using separate DM windows. Avoid advancing
  // the HTTP deadlines until the simulated requests have started.
  for (let i = 0; i < size; i++) {
    f.emit(100 + i, "busy", true);
    t.mock.timers.tick(debounceMs);
  }
  await settle();
  assert.equal(f.events.status.queued, size - 4);
  await tick(500);
  assert.equal(f.events.status.dropped, 0);
  assert.equal(f.service.status.listen.pending, 1);
  assert.equal((await f.invoke(ack(hit))).status, "expired");
  assert.equal(delivered.length, 4);
  gate.resolve(ok);
  await settle();
  assert.equal(delivered.length, size);
  await tick(500);
  await tick(debounceMs);
  assert.equal(delivered.length, size + 1);
  assert.equal(delivered.at(-1), hit.event_id);
  assert.equal(f.service.status.listen.pending, 0);
});

test("receipt cleanup bounds tombstones without evicting pending entries; private DB damage isolates listening", async (t) => {
  const tick = mockTime(t);
  const f = start(t);
  await f.events.change(subscribe(), false);
  const wait = f.invoke(listen());
  f.emit(26);
  const hit = await wait;
  const path = join(f.ctx.dir, "listen.sqlite");
  const db = new DatabaseSync(path);
  const seed = db.prepare("SELECT owner,event_id FROM receipts WHERE payload IS NOT NULL").get();
  db.exec("BEGIN");
  const insert = db.prepare("INSERT INTO receipts VALUES(?,?,?,?,NULL,'acked')");
  for (let i = 0; i < 2048; i++) insert.run("fixture" + i, seed.owner, seed.event_id, Date.now() + 500);
  db.exec("COMMIT");
  const next = f.invoke(listen(dmId));
  f.emit(27, "separate", true);
  await f.invoke(ack(await next));
  assert.equal(db.prepare("SELECT count(*) n FROM receipts WHERE payload IS NULL").get().n, 2048);
  assert.equal(db.prepare("SELECT count(*) n FROM receipts WHERE payload IS NOT NULL").get().n, 1);
  assert.equal((await f.invoke(ack(hit))).status, "acked");
  await tick(15 * 60 * 1000 + 1000);
  await assert.rejects(f.invoke(ack(hit)), /无效/);
  assert.equal(db.prepare("SELECT count(*) n FROM receipts").get().n, 0);
  db.close();
  f.service.close();
  writeFileSync(path, "corrupt");
  const broken = start(t, {}, f.ctx);
  assert.equal(broken.service.status.listen.available, false);
  broken.emit(28);
  await tick(debounceMs);
  assert.deepEqual(msgIds(broken.sent), [28]);
  assert.equal(readFileSync(path, "utf8"), "corrupt");
});

test("only an unacknowledged live result needs optional preview lookups, never persisted with resource handles", async (t) => {
  const tick = mockTime(t);
  const ctx = loadConfig(
    configFile(t, { ...config, snowluma: { ...config.snowluma, reads: ["get_forward_msg"] } }),
  );
  const reads = [];
  const f = start(
    t,
    {
      sources: {
        qq: {
          async readPreview(query) {
            reads.push(query);
            return { messages: [{ sender: { nickname: "fixture" }, message: "preview from lookup" }] };
          },
        },
      },
    },
    ctx,
  );
  await f.events.change(subscribe(), false);
  const packet = { message: [{ type: "forward", data: { id: "private-forward-ref" } }] };
  const known = f.invoke(listen());
  f.emit(29, "", false, packet);
  await f.invoke(ack(await known));
  const pending = f.invoke(listen());
  f.emit(30, "", false, packet);
  const second = await pending;
  assert.deepEqual(reads, []);
  assert.doesNotMatch(JSON.stringify(second), /private-forward-ref/);
  assert.doesNotMatch(readFileSync(join(ctx.dir, "listen.sqlite"), "latin1"), /private-forward-ref/);
  await tick(leaseMs);
  await tick(debounceMs);
  assert.deepEqual(reads, [{ action: "get_forward_msg", id: "private-forward-ref" }]);
  assert.equal(f.sent.length, 1);
  const [item] = items(f.sent[0].body.data);
  assert.equal(item.event_id, second.event_id);
  assert.match(item.forward.lines[0], /preview from lookup/);
});

test("pre-listen subscription files load as their original instance; a fresh one cannot adopt an old receipt", async (t) => {
  const tick = mockTime(t);
  const original = start(t);
  const sub = await original.events.change(subscribe(), false);
  const { ctx } = original;
  original.service.close();
  const file = join(
    ctx.dir,
    readdirSync(ctx.dir).find((name) => name.startsWith("subscriptions-")),
  );
  const [row] = JSON.parse(readFileSync(file, "utf8"));
  delete row.instance;
  writeFileSync(file, JSON.stringify([row]));
  const upgraded = start(t, {}, ctx);
  const pending = upgraded.invoke(listen());
  await upgraded.events.change(subscribe(defaultUrl, secret(8)), false);
  upgraded.emit(31);
  const hit = await pending;
  upgraded.service.close();
  const restored = start(t, {}, ctx);
  await tick(500);
  await tick(debounceMs);
  assert.equal(restored.sent[0].id, hit.event_id);
  const next = restored.invoke(listen());
  restored.emit(32);
  const old = await next;
  await restored.events.change(cancel(), true);
  const fresh = await restored.events.change(subscribe(defaultUrl, secret(8)), false);
  assert.equal(fresh.id, sub.id);
  restored.service.close();
  const restarted = start(t, {}, ctx);
  await tick(500);
  assert.equal(restarted.sent.length, 0);
  assert.equal((await restarted.invoke(ack(old))).status, "expired");
});

test("late ACK during retry cannot displace an already released fallback; failed transport retries retain its identity", async (t) => {
  const tick = mockTime(t);
  const sent = [];
  const f = start(t, {
    post: async (row, id, raw, challenge) => {
      if (challenge) return verify(raw);
      sent.push({ id, raw, key: row.secret });
      return sent.length === 1 ? { status: 503, body: "" } : ok;
    },
  });
  await f.events.change(subscribe(), false);
  const wait = f.invoke(listen());
  f.emit(33);
  const hit = await wait;
  await tick(leaseMs);
  await tick(debounceMs);
  assert.equal(f.events.status.waiting, 1);
  await f.events.change(subscribe(defaultUrl, secret(9)), false);
  assert.equal((await f.invoke(ack(hit))).status, "expired");
  await tick(1000);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].id, hit.event_id);
  assert.equal(sent[0].id, sent[1].id);
  assert.equal(sent[0].raw, sent[1].raw);
  assert.equal(sent[1].key, secret(9));
  assert.equal(f.service.status.listen.pending, 0);
});

test("a byte-limited continuation ACK is atomic, keeps all tail items and never jumps the queue", async (t) => {
  const tick = mockTime(t);
  const f = start(t);
  await f.events.change(subscribe(), false);
  const wait = f.invoke(listen());
  f.emit(1);
  const first = await wait;
  for (let n = 2; n <= 181; n++) f.emit(n, "一" + "\u20dd".repeat(511));
  const middle = await f.invoke(listen(groupId, { ack: first.receipt }));
  assert.ok(middle.has_more);
  assert.ok(Buffer.byteLength(JSON.stringify(middle)) <= 256 * 1024);
  const expected = Array.from({ length: 180 }, (_, i) => i + 2);
  assert.deepEqual(
    middle.items.map((i) => i.message_id),
    expected.slice(0, middle.items.length),
  );
  assert.equal(f.service.status.listen.buffered, 180 - middle.items.length);
  f.emit(182);
  const db = new DatabaseSync(join(f.ctx.dir, "listen.sqlite"));
  t.after(() => db.close());
  const stored = () => db.prepare("SELECT count(*) n FROM receipts WHERE payload IS NOT NULL").get().n;
  db.exec("CREATE TRIGGER rollback_ack BEFORE UPDATE ON receipts BEGIN SELECT RAISE(FAIL,'private'); END");
  await assert.rejects(f.invoke(ack(middle)), /监听暂不可用/);
  assert.equal(stored(), 181);
  db.exec("DROP TRIGGER rollback_ack");
  const tail = await f.invoke(listen(groupId, { ack: middle.receipt }));
  assert.equal(tail.has_more, false);
  assert.equal(stored(), tail.items.length);
  assert.deepEqual(
    [...middle.items, ...tail.items].map((i) => i.message_id),
    [...expected, 182],
  );
  assert.ok(
    Buffer.byteLength(JSON.stringify({ ...middle, items: [...middle.items, tail.items[0]] })) > 256 * 1024,
  );
  assert.equal((await f.invoke(ack(middle))).status, "acked");
  assert.equal(f.service.status.listen.buffered, 0);
  await f.invoke(ack(tail));
  assert.equal(stored(), 0);
  await tick(leaseMs);
  await tick(debounceMs);
  assert.equal(f.sent.length, 0);
});

test("an expired batch plus arrivals during processing use one fallback with no receipt leakage", async (t) => {
  const tick = mockTime(t);
  const f = start(t);
  await f.events.change(subscribe(), false);
  const initial = f.invoke(listen());
  f.emit(1);
  const first = await initial;
  f.emit(2);
  f.emit(3);
  const second = await f.invoke(listen(groupId, { ack: first.receipt, ack_timeout_seconds: 1 }));
  f.emit(4);
  f.emit(5);
  await tick(1000);
  await tick(debounceMs);
  assert.deepEqual(msgIds(f.sent), [2, 3, 4, 5]);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(
    items(f.sent[0].body.data)
      .slice(0, 2)
      .map((i) => i.event_id),
    second.items.map((i) => i.event_id),
  );
  assert.doesNotMatch(f.sent[0].raw, /rcpt_/);
  assert.equal((await f.invoke(ack(second))).status, "expired");
  assert.equal(f.service.status.listen.pending, 0);
});
