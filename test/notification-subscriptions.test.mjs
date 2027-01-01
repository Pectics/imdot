import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { loadConfig } from "../dist/config.js";
import { McpEvents } from "../dist/events/service.js";
import { decodeEvent } from "../dist/snowluma/messages.js";
import { decodeUpdate } from "../dist/telegram/events.js";
import { setSettings } from "../dist/notifications/tools.js";
import { key } from "./notifications.mjs";
import { cancel, center, defaultUrl, items, name, subscribe } from "./notification-fixture.mjs";
import { configFile, until } from "./support.mjs";
import { group, incoming, peer, self } from "./snowluma.mjs";
import { botId, chatId } from "./telegram-fixture.mjs";

const base = {
  version: 1,
  snowluma: { url: "ws://127.0.0.1:9", selfId: self, events: true, reads: [] },
  telegram: { botId, polling: true, events: true },
  notifications: { platforms: ["snowluma", "telegram"], includeText: true },
};
const context = (t, config = base) => loadConfig(configFile(t, config));
const otherUrl = defaultUrl + "/second";
const first = "a".repeat(43);
const second = "b".repeat(43);
const messageIds = (payload) => items(payload).map((item) => item.message_id);
const ok = { status: 204, body: "" };
const echo = (body) => ({ status: 200, body: JSON.stringify({ challenge: JSON.parse(body).challenge }) });
function emit(service, id, urgent = false) {
  const packet = incoming(id, "incoming-" + id);
  if (!urgent) packet.message.shift();
  service.dispatch(decodeEvent(packet, self), packet);
}

test("concurrent renewals share one subscription and preserve the pending hook window", async (t) => {
  const { service, challenges, sent } = center(t, context(t));
  const { events } = service;
  const results = await Promise.all(Array.from({ length: 8 }, () => events.change(subscribe(), false)));
  assert.equal(new Set(results.map(({ id }) => id)).size, 1);
  assert.equal(challenges.length, 1);
  assert.equal(events.status.subscriptions, 1);
  emit(service, 1);
  assert.equal(service.status.enqueued, 1);
  const renewal = await events.change(subscribe(defaultUrl, key(8)), false);
  assert.equal(renewal.id, results[0].id);
  emit(service, 2, true);
  await service.drain(1000);
  assert.deepEqual(
    sent.map((e) => messageIds(e.body.data)),
    [[1, 2]],
  );
  for (const event of sent) assert.equal(event.id, event.body.eventId);
  assert.equal(service.status.delivery.accepted, 1);
});

test("each live endpoint receives only the arrivals during its subscription", async (t) => {
  const { service, sent } = center(t, context(t));
  const { events } = service;
  emit(service, 1);
  await events.change(subscribe(), false);
  emit(service, 2);
  await events.change(subscribe(otherUrl), false);
  emit(service, 3);
  await until(() => sent.flatMap((e) => items(e.body.data)).length === 3, "both hooks before cancel");
  await events.change(cancel(), true);
  emit(service, 4);
  await events.change(subscribe(), false);
  emit(service, 5, true);
  await service.drain(1000);
  const ids = (url) => sent.filter((e) => e.url === url).flatMap((e) => messageIds(e.body.data));
  assert.deepEqual(ids(defaultUrl), [2, 3, 5]);
  assert.deepEqual(ids(otherUrl), [3, 4, 5]);
  assert.equal(new Set(sent.map((e) => e.id)).size, sent.length);
  assert.equal(service.status.received, 4);
  assert.equal(service.status.enqueued, 6);
});

test("shared conversation preferences apply at ingress while admitted requests retain their content", async (t) => {
  const { service, sent } = center(t, context(t));
  await Promise.all([defaultUrl, otherUrl].map((url) => service.events.change(subscribe(url), false)));
  emit(service, 1);
  service.call({
    name: setSettings,
    arguments: { platform: "snowluma", target: { group_id: group }, mode: "muted" },
  });
  emit(service, 2, true);
  const packet = incoming(3, "other group");
  packet.group_id = group + 1;
  service.dispatch(decodeEvent(packet, self), packet);
  assert.equal(service.status.muted, 1);
  assert.equal(service.status.received, 3);
  assert.equal(service.status.enqueued, 4);
  await service.drain(1000);
  for (const url of [defaultUrl, otherUrl])
    assert.deepEqual(
      sent.filter((e) => e.url === url).flatMap((e) => messageIds(e.body.data)),
      [1, 3],
    );
});

test("grant changes and expiry isolate in-flight notification work", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const active = new Set([first, second]);
  const ctx = context(t, { ...base, snowluma: { ...base.snowluma, reads: ["get_group_info"] } });
  const gate = Promise.withResolvers();
  const signals = [];
  const { service, sent, challenges } = center(t, ctx, {
    grantActive: (g) => active.has(g),
    sources: {
      qq: {
        readPreview: async (_, signal) => {
          signals.push(signal);
          return gate.promise;
        },
      },
    },
  });
  const { events } = service;
  const sub = await events.change(subscribe(), false, first);
  emit(service, 1);
  await until(() => signals.length === 1, "initial lookup");
  const replacement = await events.change({ ...subscribe(), ttlMs: 1000 }, false, second);
  assert.equal(sub.id, replacement.id);
  assert.equal(signals[0].aborted, true);
  assert.equal(challenges.length, 2);
  emit(service, 2);
  await until(() => signals.length === 2, "replacement lookup");
  now += 1001;
  emit(service, 3, true);
  assert.equal(events.status.subscriptions, 0);
  await events.change(subscribe(), false, second);
  assert.equal(signals[1].aborted, true);
  emit(service, 4);
  active.delete(second);
  gate.resolve();
  await service.drain(1000);
  assert.equal(sent.length, 0);
  assert.equal(service.status.received, 3);
  assert.equal(events.status.aborted, 2);
  assert.equal(events.status.skipped, 3);
  assert.equal(events.status.suspended, 1);
});

test("cancellation wins over verification, queued renewals and a late challenge response", async (t) => {
  const verify = Promise.withResolvers();
  let request;
  const { service } = center(t, context(t), {
    post: async (_row, _id, raw, _verify, signal) => {
      request = { signal, raw };
      return verify.promise;
    },
  });
  const { events } = service;
  const firstCall = events.change(subscribe(), false);
  const refresh = events.change(subscribe(), false);
  const stopped = Promise.all([assert.rejects(firstCall), assert.rejects(refresh)]);
  await events.change(cancel(), true);
  assert.ok(request.signal.aborted);
  verify.resolve(echo(request.raw));
  await stopped;
  emit(service, 1, true);
  assert.equal(events.status.subscriptions, 0);
  assert.equal(service.status.received, 0);
});

test("unsubscribe aborts in-flight enrichment and a fresh subscription starts cleanly", async (t) => {
  const ctx = context(t, { ...base, snowluma: { ...base.snowluma, reads: ["get_group_info"] } });
  const gate = Promise.withResolvers();
  let lookup;
  const { service, sent } = center(t, ctx, {
    sources: {
      qq: {
        readPreview: async (_, signal) => {
          lookup = signal;
          return gate.promise;
        },
      },
    },
  });
  const { events } = service;
  await events.change(subscribe(), false);
  emit(service, 1, true);
  await until(() => !!lookup, "preview worker");
  await events.change(cancel(), true);
  assert.ok(lookup.aborted);
  assert.equal(events.status.aborted, 1);
  await events.change(subscribe(), false);
  gate.resolve({ group_id: group, group_name: "late lookup" });
  const packet = incoming(2, "fresh", true);
  service.dispatch(decodeEvent(packet, self), packet);
  await service.drain(1000);
  assert.equal(sent.length, 1);
  assert.deepEqual(messageIds(sent[0].body.data), [2]);
  assert.doesNotMatch(sent[0].raw, /late lookup|incoming-1/);
});

test("retry preserves the event and the selected previews across signing key rotation", async (t) => {
  const calls = [];
  let reads = 0;
  const ctx = context(t, { ...base, snowluma: { ...base.snowluma, reads: ["get_group_info"] } });
  const { service } = center(t, ctx, {
    sources: {
      qq: {
        async readPreview() {
          return { group_id: group, group_name: "preview-" + ++reads };
        },
      },
    },
    async post({ secret, previous }, id, raw, verify) {
      if (verify) return echo(raw);
      calls.push({ secret, previous, id, raw });
      return calls.length === 1 ? { status: 503, body: "" } : ok;
    },
  });
  const { events } = service;
  await events.change(subscribe(), false);
  emit(service, 7, true);
  await until(() => events.status.waiting === 1, "scheduled retry");
  await events.change(subscribe(defaultUrl, key(8)), false);
  await service.drain(3500);
  assert.equal(reads, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, calls[1].id);
  assert.equal(calls[0].raw, calls[1].raw);
  assert.equal(calls[1].secret, key(8));
  assert.equal(calls[1].previous.secret, key(7));
  assert.equal(events.status.accepted, 1);
  assert.equal(events.status.retries, 1);
  assert.equal(JSON.parse(calls[0].raw).data.groups[0].chats[0].name, "preview-1");
});

test("notification callbacks must satisfy every selected adapter's host policy", async (t) => {
  const config = {
    ...base,
    snowluma: { ...base.snowluma, callbackHosts: ["qq.example.invalid", "CALLBACK.IMDOT.TEST"] },
    telegram: { ...base.telegram, callbackHosts: ["tg.example.invalid", "callback.imdot.test"] },
  };
  const { service, challenges } = center(t, context(t, config));
  for (const url of [
    "http://callback.imdot.test/",
    "https://qq.example.invalid/",
    "https://tg.example.invalid/",
    "https://localhost/",
    "https://127.0.0.1/",
  ]) {
    await assert.rejects(service.events.change(subscribe(url), false), { code: -32015 });
  }
  assert.equal(challenges.length, 0);
  await service.events.change(subscribe(), false);
  assert.equal(challenges.length, 1);
  const blocked = center(
    t,
    context(t, { ...config, telegram: { ...base.telegram, callbackHosts: ["tg.example.invalid"] } }),
  );
  await assert.rejects(blocked.service.events.change(subscribe(), false), { code: -32015 });
  assert.equal(blocked.challenges.length, 0);
});

test("scope follows accounts and preview permissions, while platform order and mail rules are independent", async (t) => {
  const ctx = context(t);
  const { service } = center(t, ctx);
  await service.events.change(subscribe(), false);
  emit(service, 8, true);
  await service.drain(1000);
  service.close();
  const stored = join(
    ctx.dir,
    readdirSync(ctx.dir).find((key) => key.startsWith("subscriptions-")),
  );
  const rows = JSON.parse(readFileSync(stored, "utf8"));
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].rule, { notification: true });
  assert.doesNotMatch(JSON.stringify(rows), /incoming-8|local-only/);
  function restored(config) {
    writeFileSync(ctx.file, JSON.stringify(config));
    const next = center(t, loadConfig(ctx.file)).service;
    const state = next.events.status;
    next.close();
    return state;
  }
  assert.equal(
    restored({ ...base, notifications: { ...base.notifications, platforms: ["telegram", "snowluma"] } })
      .subscriptions,
    1,
  );
  assert.equal(restored({ ...base, snowluma: { ...base.snowluma, selfId: self + 1 } }).subscriptions, 0);
  assert.equal(restored({ ...base, telegram: { ...base.telegram, botId: botId + 1 } }).subscriptions, 0);
  assert.equal(
    restored({ ...base, notifications: { ...base.notifications, includeMedia: true } }).subscriptions,
    0,
  );
  assert.equal(restored({ ...base, notifications: { platforms: ["snowluma"] } }).subscriptions, 0);
  assert.equal(
    restored({ ...base, telegram: { ...base.telegram, callbackHosts: ["allowed.example.invalid"] } }).blocked,
    1,
  );
  assert.equal(
    restored({
      ...base,
      mandatory: {
        rules: [{ message_type: "private" }],
        email: {
          owner: "owner@example.invalid",
          dot: "dot@example.invalid",
          host: "smtp.example.invalid",
          tls: "implicit",
          port: 465,
        },
      },
    }).subscriptions,
    1,
  );
  writeFileSync(stored, JSON.stringify([{ ...rows[0], rule: { message_type: "group" } }]));
  assert.throws(() => restored(base), /订阅文件/);
});

test("platform rules and notification subscriptions have disjoint matchers and storage", async (t) => {
  const ctx = context(t);
  const { service, sent } = center(t, ctx);
  const received = [];
  const post = async (_row, _id, raw, verify) => {
    if (verify) return echo(raw);
    received.push(JSON.parse(raw));
    return ok;
  };
  const qq = new McpEvents(ctx.dir, ctx.config.snowluma, () => true, post);
  const tg = new McpEvents(ctx.dir, ctx.config.telegram, () => true, post);
  t.after(() => {
    qq.close();
    tg.close();
  });
  const rules = [
    { ...subscribe(), name: "snowluma.group_message", arguments: { user_id: peer + 1 } },
    { ...subscribe(), name: "telegram.message", arguments: { chat_id: chatId } },
  ];
  await assert.rejects(qq.change(subscribe(), false), { code: -32602 });
  await assert.rejects(tg.change(subscribe(), false), { code: -32602 });
  for (const rule of rules) await assert.rejects(service.events.change(rule, false), { code: -32602 });
  await Promise.all([
    qq.change(rules[0], false),
    tg.change(rules[1], false),
    service.events.change(subscribe(), false),
  ]);
  const update = {
    update_id: 14,
    message: {
      message_id: 289,
      date: 1770000000,
      from: { id: peer },
      chat: { id: chatId, type: "supergroup" },
      text: "matches",
    },
  };
  const event = decodeUpdate(update, botId);
  service.dispatch(event, update);
  tg.dispatch(event);
  qq.dispatch(decodeEvent(incoming(2, "filtered"), self));
  emit(service, 2, true);
  await service.drain(1000);
  await settle();
  assert.deepEqual(
    received.map((e) => e.name),
    ["telegram.message"],
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.data.groups.length, 2);
  assert.ok(sent.every((e) => e.body.name === name));
  assert.deepEqual(
    sent.flatMap((e) => messageIds(e.body.data)).sort((a, b) => a - b),
    [2, 289],
  );
  assert.equal(readdirSync(ctx.dir).filter((file) => file.startsWith("subscriptions-")).length, 3);
});

test("distinct QQ arrivals with the same message ID receive distinct event IDs", async (t) => {
  const { service, payloads, sent } = center(t, context(t));
  await service.events.change(subscribe(), false);
  emit(service, 23);
  emit(service, 23);
  await service.drain(1000);
  assert.equal(payloads.length, 1);
  assert.deepEqual(payloads.map(messageIds), [[23, 23]]);
  const [one, two] = items(sent[0].body.data);
  assert.notEqual(one.event_id, two.event_id);
});

test("one online platform can subscribe while inactive or mismatched sources stay isolated", async (t) => {
  const online = new Set();
  const { service, payloads } = center(t, context(t), { online: (platform) => online.has(platform) });
  await assert.rejects(service.events.change(subscribe(), false), /尚未就绪/);
  online.add("telegram");
  await service.events.change(subscribe(), false);
  emit(service, 8, true);
  const packet = incoming(9, "wrong account");
  online.add("snowluma");
  service.dispatch(
    { ...decodeEvent(packet, self), data: { ...decodeEvent(packet, self).data, self_id: self + 1 } },
    packet,
  );
  const poke = {
    time: 1770000000,
    self_id: self,
    user_id: peer,
    post_type: "notice",
    notice_type: "notify",
    sub_type: "poke",
    group_id: group,
    target_id: self,
  };
  service.dispatch(decodeEvent(poke, self), poke);
  await service.drain(1000);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].total, 1);
  const [item] = items(payloads[0]);
  assert.equal(item.source_event, "snowluma.poke");
  assert.deepEqual(item.notice, { user_id: peer, target_id: self });
  assert.doesNotMatch(JSON.stringify(payloads), /wrong account|incoming-8/);
});

test("notification routes keep their binding through renewal and restart, never through recreation", async (t) => {
  const ctx = context(t);
  const { service, sent } = center(t, ctx);
  const { id } = await service.events.change(subscribe(), false);
  const original = service.events.notificationTarget(id);
  await service.events.change(subscribe(defaultUrl, key(8)), false);
  assert.equal(service.events.notificationTarget(id).binding, original.binding);
  await service.events.change(subscribe(otherUrl), false);
  emit(service, 8);
  await service.drain(1000);
  assert.equal(sent.length, 2);
  const [a, b] = sent.map((r) => r.body.data.groups[0].chats[0]);
  assert.equal(a.conversation_id, "snowluma:group:" + group);
  assert.equal(a.items[0].event_id, b.items[0].event_id);
  assert.notEqual(a.subscription_id, b.subscription_id);
  assert.notEqual(sent[0].id, sent[1].id);
  service.close();
  const restored = center(t, ctx).service.events;
  assert.equal(restored.notificationTarget(id).binding, original.binding);
  await restored.change(cancel(), true);
  assert.equal(restored.notificationTarget(id), undefined);
  await restored.change(subscribe(defaultUrl, key(8)), false);
  assert.notEqual(restored.notificationTarget(id).binding, original.binding);
});
