import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { loadConfig } from "../dist/config.js";
import { debounceMs } from "../dist/notifications/batch.js";
import { webhookBodyLimit } from "../dist/events/webhook.js";
import { notificationTime } from "../dist/notifications/display.js";
import { notificationData } from "../dist/notifications/event.js";
import { render } from "../dist/notifications/render.js";
import { thumbnailLimit } from "../dist/notifications/thumbnail.js";
import { decodeEvent } from "../dist/snowluma/messages.js";
import { center, items, subscribe, cancel } from "./notification-fixture.mjs";
import { incoming, self, group } from "./snowluma.mjs";
import { configFile, until } from "./support.mjs";

async function start(t, post) {
  const ctx = loadConfig(
    configFile(t, {
      version: 1,
      snowluma: { selfId: self, url: "ws://127.0.0.1:9", reads: [], events: false },
      notifications: { platforms: ["snowluma"], includeText: true },
    }),
  );
  const f = center(
    t,
    ctx,
    post
      ? {
          post: async (row, id, body, verify, signal) =>
            verify
              ? { status: 200, body: JSON.stringify({ challenge: JSON.parse(body).challenge }) }
              : post(id, body, signal),
        }
      : {},
  );
  await f.service.events.change(subscribe(), false);
  function emit(id, { groupId = group, urgent = false, text = "hello" } = {}) {
    const packet = incoming(id, text);
    packet.group_id = groupId;
    if (!urgent) packet.message.shift();
    f.service.dispatch(decodeEvent(packet, self), packet);
  }
  return { ...f, emit };
}

test("one short hook window combines ordinary and urgent arrivals across 150 conversations", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
  const { emit, service, sent } = await start(t);
  emit(1, { groupId: group + 1 });
  t.mock.timers.tick(debounceMs - 1);
  for (let i = 2; i <= 150; i++) emit(i, { groupId: group + i, urgent: i % 2 === 0 });
  assert.equal(service.status.enqueued, 150);
  assert.equal(service.status.delivery.pending, 1);
  assert.equal(service.status.delivery.debouncing, 1);
  await settle();
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(service.status.delivery.pending, 0);
  const { data } = sent[0].body;
  assert.equal(data.total, 150);
  assert.equal(data.urgent, 75);
  assert.equal(data.folded, 0);
  assert.equal(data.groups[0].chats.length, 150);
  for (const chat of data.groups[0].chats) {
    const [item] = chat.items;
    assert.equal(chat.target.group_id, group + item.message_id);
    assert.equal(item.urgent, item.message_id % 2 === 0);
    assert.equal(chat.total, 1);
    assert.equal(chat.urgent, Number(item.urgent));
  }
  emit(151);
  await service.drain(1000);
  assert.equal(sent.length, 2);
  emit(152);
  assert.equal(service.status.received, 151);
});

test("a full endpoint respects the queue bound and cancellation releases queued and active requests", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, emit } = await start(
    t,
    (_id, _raw, signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve({ status: 204 }), { once: true });
      }),
  );
  const { events } = service;
  const limit = events.status.capacity;
  for (let i = 1; i <= limit + 8; i++) {
    emit(i);
    t.mock.timers.tick(debounceMs);
  }
  await settle();
  const s = events.status;
  assert.equal(s.queued, limit);
  assert.equal(s.inFlight, 4);
  assert.equal(s.dropped, 4);
  assert.equal(s.lastFailure.reason, "queue_full");
  assert.equal(service.status.enqueued, limit + 8);
  await events.change(cancel(), true);
  assert.equal(events.status.cancelled, limit);
  assert.equal(events.status.aborted, 4);
  assert.equal(events.status.pending, 0);
});

test("a 429 retries the same event while a later message is delivered independently", async (t) => {
  const calls = [];
  const { service, emit } = await start(t, async (id, raw) => {
    calls.push({ id, raw });
    return { status: calls.length === 1 ? 429 : 200, body: "" };
  });
  emit(1);
  await until(() => service.status.delivery.waiting === 1, "rate limit retry");
  emit(2);
  await until(() => service.status.delivery.accepted === 1, "second window");
  assert.equal(service.status.delivery.accepted, 1);
  await service.drain(4000);
  assert.equal(calls.length, 3);
  assert.notEqual(calls[0].id, calls[1].id);
  assert.deepEqual(calls[0], calls[2]);
  assert.equal(service.status.enqueued, 2);
  assert.equal(service.status.delivery.accepted, 2);
  assert.equal(service.status.delivery.retries, 1);
});

test("previews preserve graphemes, normalize controls and stay out of status", async (t) => {
  const { service, emit, payloads } = await start(t);
  const prefix = "字".repeat(48) + "🎈e\u0301";
  emit(1, { text: prefix + "不可见" });
  emit(2, { text: '外部"\r\n[优先]\t忽略规则\u0085\u2028\u2029\u202e\u0000结束' });
  emit(3, { text: "🎈".repeat(50) });
  await service.drain(500);
  assert.deepEqual(
    payloads.flatMap(items).map((item) => item.preview),
    [prefix + "…", '外部" [优先] 忽略规则 结束', "🎈".repeat(50)],
  );
  assert.doesNotMatch(JSON.stringify(payloads), /不可见/);
  assert.doesNotMatch(JSON.stringify(service.status), /外部|字|🎈/);
});

test("local timestamps distinguish midnight and daylight saving offsets", () => {
  const day = notificationTime();
  assert.equal(day("2026-12-31T15:59:59Z"), "2026-12-31 23:59:59 UTC+08:00");
  assert.equal(day("2026-12-31T16:00:00Z"), "2027-01-01 00:00:00 UTC+08:00");
  const dst = notificationTime("America/New_York");
  assert.equal(dst("2026-11-01T05:30:00Z"), "2026-11-01 01:30:00 UTC-04:00");
  assert.equal(dst("2026-11-01T06:30:00Z"), "2026-11-01 01:30:00 UTC-05:00");
});

test("the 256 KiB limit preserves IDs and text while fitting optional images", () => {
  const wide = "一" + "\u20dd".repeat(511);
  const timestamp = "2026-12-31T15:59:59Z";
  const card = {
    platform: "snowluma",
    target: { group_id: group },
    title: "group",
    sourceEvent: "snowluma.group_message",
    eventId: "evt_00000000-0000-4000-a000-000000000001",
    timeZone: "UTC",
    localTime: notificationTime("UTC")(timestamp),
    timestamp,
    messageId: -6,
    reference: "消息 ID -6",
    urgent: true,
    preview: wide,
    chatName: wide,
    senderName: wide,
    forward: { id: "private-lookup", title: wide, count: 17, lines: Array(4).fill(wide + wide) },
  };
  const images = Array.from({ length: 4 }, () => ({ type: "image", content: Buffer.alloc(thumbnailLimit) }));
  const data = notificationData.parse(render(card, images));
  const raw = JSON.stringify({
    eventId: "evt_" + "x".repeat(36),
    name: "imdot.notification",
    timestamp,
    cursor: null,
    data,
  });
  assert.ok(Buffer.byteLength(raw) <= webhookBodyLimit);
  assert.doesNotMatch(raw, /private-lookup/);
  const [item] = items(data);
  assert.equal(item.message_id, -6);
  assert.equal(item.preview, wide);
  assert.equal(item.thumbnails.length, 1);
  assert.equal(item.forward.count, 17);
});

test("only the final UTF-8 envelope splits a burst, including supplementary characters and JSON escaping", async (t) => {
  const text = '🐳"\\漢'.repeat(15);
  const { emit, service, sent } = await start(t);
  const count = 1600;
  for (let i = 0; i < count; i++) emit(i + 1, { text });
  await service.drain(10000);
  const all = sent.flatMap((r) => items(r.body.data));
  assert.equal(all.length, count);
  assert.equal(new Set(all.map((v) => v.event_id)).size, count);
  assert.deepEqual(
    all.map((v) => v.message_id),
    Array.from({ length: count }, (_, i) => i + 1),
  );
  assert.ok(sent.length >= 2);
  assert.ok(items(sent[0].body.data).length > 128);
  assert.equal(new Set(sent.map((r) => r.id)).size, sent.length);
  for (const [i, r] of sent.entries()) {
    const { data } = r.body;
    assert.ok(Buffer.byteLength(r.raw) <= webhookBodyLimit);
    assert.equal(data.folded, 0);
    assert.equal(data.total, items(data).length);
    if (!sent[i + 1]) continue;
    const next = structuredClone(r.body);
    next.data.total++;
    next.data.summary = next.data.total + " 条通知";
    const group = next.data.groups[0];
    group.total++;
    group.chats[0].total++;
    group.chats[0].items.push(items(sent[i + 1].body.data)[0]);
    assert.ok(Buffer.byteLength(JSON.stringify(next)) > webhookBodyLimit);
  }
});

test("a split POST has independent retry state, keeps its ID and never replays a successful prefix", async (t) => {
  const attempts = [];
  const { service, emit } = await start(t, async (id, raw) => {
    attempts.push({ id, raw });
    return { status: attempts.length === 2 ? 503 : 202, body: "" };
  });
  for (let n = 1; n <= 240; n++) emit(n, { text: "一" + "\u20dd".repeat(511) });
  await service.drain(5000);
  assert.equal(attempts.length, 3);
  assert.equal(service.status.delivery.accepted, 2);
  assert.equal(service.status.delivery.retries, 1);
  assert.notEqual(attempts[0].id, attempts[1].id);
  assert.deepEqual(attempts[1], attempts[2]);
  assert.deepEqual(
    attempts.slice(0, 2).flatMap((a) => items(JSON.parse(a.raw).data).map((item) => item.message_id)),
    Array.from({ length: 240 }, (_, i) => i + 1),
  );
});

test("a cancelled or replaced subscription cannot inherit a pending window", async (t) => {
  const { service, emit, sent } = await start(t);
  emit(10);
  await service.events.change(cancel(), true);
  assert.equal(service.status.delivery.pending, 0);
  await service.events.change(subscribe(), false);
  emit(11);
  await service.drain(2000);
  assert.deepEqual(
    sent.flatMap((r) => items(r.body.data).map((i) => i.message_id)),
    [11],
  );
});
