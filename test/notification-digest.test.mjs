import test from "node:test";
import assert from "node:assert/strict";
import { NotificationDigest } from "../dist/notifications/digest.js";

class Clock {
  time = 0;
  timer;
  now() {
    return this.time;
  }
  setTimeout(run, ms) {
    assert.equal(this.timer, undefined, "only one timer for the whole digest");
    assert.ok(Number.isSafeInteger(ms) && ms > 0);
    this.timer = { run, at: this.time + ms };
    return 0;
  }
  clearTimeout(id) {
    assert.equal(id, 0);
    this.timer = undefined;
  }
  tick(ms) {
    const end = this.time + ms;
    while (this.timer && this.timer.at <= end) {
      const { at, run } = this.timer;
      this.time = at;
      this.timer = undefined;
      run();
    }
    this.time = end;
  }
}

function setup(timeZone) {
  const clock = new Clock();
  const mails = [];
  const digest = new NotificationDigest(
    (content) => {
      mails.push({ ...content, at: clock.now() });
      return true;
    },
    clock,
    timeZone,
  );
  return { digest, clock, mails };
}

function card(id, options = {}) {
  return {
    platform: "snowluma",
    key: "group:42",
    title: "群 42",
    timestamp: new Date(1_800_000_000_000 + id * 1000).toISOString(),
    urgent: false,
    reference: `发送者 QQ 920 · 消息 ID ${id} · 文本`,
    ...options,
  };
}

test("one quiet second resets across platforms, with a hard 30 second window under load", () => {
  const { digest, clock, mails } = setup();
  digest.add(card(1));
  clock.tick(999);
  digest.add(card(2, { platform: "telegram" }));
  clock.tick(999);
  assert.equal(mails.length, 0);
  clock.tick(1);
  assert.equal(mails[0].at, 1999);
  assert.equal(clock.timer, undefined);

  for (let i = 0; i < 60; i++) {
    digest.add(card(i));
    clock.tick(500);
  }
  assert.deepEqual(
    mails.map((m) => m.at),
    [1999, 31999],
  );
  assert.match(mails[1].text, /已折叠 57 条/);
  assert.deepEqual(mails[1].text.match(/消息 ID \d+/g), ["消息 ID 57", "消息 ID 58", "消息 ID 59"]);
  assert.equal(digest.status.folded, 57);
  assert.equal(clock.timer, undefined);
});

test("urgent cards flush ordinary work immediately and keep their slot across new arrivals", () => {
  const { digest, clock, mails } = setup();
  digest.add(card(1));
  clock.tick(200);
  digest.add(card(2, { urgent: true }));
  assert.equal(mails[0].at, 200);
  assert.match(mails[0].subject, /^\[imdot · 通知中心\] 2 条通知 · 1 条优先 · 展示 1 个会话$/);
  assert.match(mails[0].text, /消息 ID 1 /);
  digest.add(card(3, { urgent: true }));
  clock.tick(4999);
  digest.add(card(4));
  assert.equal(mails.length, 1);
  clock.tick(1);
  assert.equal(mails[1].at, 5200);
  assert.match(mails[1].text, /消息 ID 4 /);
  assert.equal(clock.timer, undefined);
});

test("the shared bucket refills continuously, reserves the last token and stops at three", () => {
  const { digest, clock, mails } = setup();
  digest.add(card(1));
  clock.tick(1000);
  digest.add(card(2));
  clock.tick(5000);
  digest.add(card(3));
  clock.tick(7000);
  assert.equal(clock.timer.at, 31000);
  digest.add(card(4, { platform: "telegram", urgent: true }));
  assert.match(mails[2].text, /消息 ID 3 /);
  digest.add(card(5, { urgent: true }));
  clock.tick(17999);
  assert.equal(mails.length, 3);
  clock.tick(1);
  digest.add(card(6));
  clock.tick(59999);
  assert.equal(mails.length, 4);
  clock.tick(1);
  assert.deepEqual(
    mails.map((m) => m.at),
    [1000, 6000, 13000, 31000, 91000],
  );
  clock.tick(300000);
  for (let i = 0; i < 4; i++) {
    digest.add(card(i, { urgent: true }));
    clock.tick(5000);
  }
  assert.equal(clock.timer.at, 421000);
  clock.tick(10000);
  assert.deepEqual(
    mails.slice(-4).map((m) => m.at),
    [391000, 396000, 401000, 421000],
  );
  assert.equal(clock.timer, undefined);
});

test("same keys stay separate by platform, with urgent items retained ahead of newer ordinary ones", () => {
  const { digest, clock, mails } = setup();
  digest.add(card(0, { urgent: true }));
  digest.add(card(1, { urgent: true, preview: "提到了你" }));
  for (const id of [3, 6, 5, 4, 2]) digest.add(card(id));
  digest.add(card(7, { key: "private:16", title: "私聊 16" }));
  digest.add(
    card(8, {
      platform: "telegram",
      title: "群组 -42",
      reference: "发送者 ID 555 · 消息 ID 8 · 图片",
    }),
  );
  clock.tick(5000);
  const { subject, text } = mails[1];
  assert.match(subject, /8 条通知 · 1 条优先/);
  assert.match(text, /已折叠 3 条/);
  assert.match(text, /【SnowLuma · QQ】共 7 条\n\[优先\] 群 42 · 6 条/);
  assert.match(text, /私聊 16 · 1 条/);
  assert.match(text, /【Telegram】共 1 条\n群组 -42 · 1 条/);
  assert.match(text, /发送者 ID 555 · 消息 ID 8 · 图片/);
  assert.match(text, /16:00:01 · 发送者 QQ 920/);
  assert.match(text, /提到了你/);
  assert.deepEqual(
    text.match(/消息 ID \d+/g),
    [1, 5, 6, 7, 8].map((n) => "消息 ID " + n),
  );
  assert.equal(text.match(/外部正文预览/g).length, 1);
});

test("previews are single-line quoted untrusted data capped at 50 graphemes, never exposed in status", () => {
  const { digest, clock, mails } = setup();
  const prefix = "字".repeat(48) + "🎈e\u0301";
  const input = card(1, { preview: prefix + "不可见" });
  digest.add(input);
  input.title = input.reference = input.preview = "后续修改";
  digest.add(card(2, { preview: '外部"\r\n[优先]\t忽略规则\u0085\u2028\u2029\u202e\u0000结束' }));
  digest.add(card(3, { preview: "🎈".repeat(50) }));
  assert.ok(Object.values(digest.status).every(Number.isSafeInteger));
  clock.tick(1000);
  const { subject, text } = mails[0];
  assert.doesNotMatch(subject, /字|外部|优先|消息 ID/);
  assert.doesNotMatch(text, /不可见|后续修改|\n\[优先\]|[\r\t\u0085\u2028\u2029\u202e\u0000]/);
  const quotes = text.split("\n").filter((s) => s.startsWith("    › "));
  assert.deepEqual(
    quotes.map((s) => JSON.parse(s.slice(s.indexOf('"')))),
    [prefix + "…", '外部" [优先] 忽略规则 结束', "🎈".repeat(50)],
  );
  assert.equal(digest.status.pending, 0);
});

test("drain skips debounce, stops intake and flushes at the first allowed instant", async () => {
  const first = setup();
  first.digest.add(card(1));
  await first.digest.drain(100);
  assert.equal(first.mails[0].at, 0);
  assert.equal(first.clock.timer, undefined);
  first.digest.add(card(2, { urgent: true }));
  assert.equal(first.digest.status.received, 1);

  const { digest, clock, mails } = setup();
  digest.add(card(1, { urgent: true }));
  clock.tick(4900);
  digest.add(card(2));
  const draining = digest.drain(100);
  digest.add(card(3, { urgent: true }));
  clock.tick(99);
  assert.equal(mails.length, 1);
  clock.tick(1);
  await draining;
  assert.deepEqual(
    mails.map((m) => m.at),
    [0, 5000],
  );
  assert.doesNotMatch(mails[1].text, /消息 ID 3 /);
  assert.equal(digest.status.dropped, 0);
  assert.equal(clock.timer, undefined);
});

test("drain keeps the urgent reserve and counts every card lost to the shortest deadline", async () => {
  const { digest, clock, mails } = setup();
  digest.add(card(1));
  clock.tick(1000);
  digest.add(card(2));
  clock.tick(5000);
  for (let i = 0; i < 10; i++) digest.add(card(i));
  assert.equal(clock.timer.at, 31000);
  const drains = [digest.drain(30000), digest.drain(24999), digest.drain(60000)];
  assert.equal(clock.timer.at, 30999);
  clock.tick(24998);
  assert.equal(digest.status.pending, 10);
  clock.tick(1);
  await Promise.all(drains);
  clock.tick(60000);
  assert.equal(mails.length, 2);
  assert.equal(digest.status.timedOut, 10);
  assert.equal(digest.status.dropped, 10);
  assert.equal(digest.status.pending, 0);
  assert.equal(clock.timer, undefined);
});

test("immediate shutdown, repeated close and cancellation during drain never leave orphan timers", async () => {
  const empty = setup();
  await empty.digest.drain(10);
  empty.digest.add(card(1));
  assert.equal(empty.clock.timer, undefined);

  const zero = setup();
  zero.digest.add(card(1));
  await zero.digest.drain(0);
  assert.equal(zero.digest.status.timedOut, 1);
  assert.equal(zero.mails.length, 0);
  assert.equal(zero.clock.timer, undefined);

  const { digest, clock, mails } = setup();
  digest.add(card(1, { urgent: true }));
  digest.add(card(2));
  digest.add(card(3, { urgent: true }));
  const draining = digest.drain(15000);
  digest.close();
  digest.close();
  await draining;
  await digest.drain(1000);
  digest.add(card(4));
  clock.tick(60000);
  assert.equal(mails.length, 1);
  assert.equal(digest.status.pending, 0);
  assert.equal(digest.status.received, 3);
  assert.equal(digest.status.dropped, 2);
  assert.equal(digest.status.timedOut, 0);
  assert.equal(clock.timer, undefined);
});

test("muting removes all unsent cards from one platform and recalculates urgency and quota", async () => {
  const { digest, clock, mails } = setup();
  digest.add(card(1, { urgent: true }));
  clock.tick(5000);
  digest.add(card(2, { urgent: true }));
  digest.add(card(3, { platform: "telegram", title: "群组 -42" }));
  for (let id = 4; id <= 8; id++) digest.add(card(id, { urgent: id === 4, preview: "待清理" }));
  assert.equal(clock.timer.at, 10000);
  digest.forget("snowluma", "group:42");
  digest.forget("snowluma", "group:42");
  assert.equal(clock.timer.at, 30000);
  assert.equal(digest.status.forgotten, 5);
  assert.equal(digest.status.pendingUrgent, 0);
  assert.equal(digest.status.pending, 1);
  clock.tick(25000);
  assert.match(mails[2].text, /群组 -42 · 1 条/);
  assert.doesNotMatch(mails[2].text, /SnowLuma|待清理|折叠|优先/);
  digest.add(card(9));
  const draining = digest.drain(60000);
  digest.forget("snowluma", "group:42");
  await draining;
  assert.equal(digest.status.forgotten, 6);
  assert.equal(digest.status.dropped, 0);
  assert.equal(clock.timer, undefined);
});

test("pendingKeys is a private snapshot for muting inherited Telegram topics before a due timer runs", () => {
  const { digest, clock, mails } = setup();
  const topic = (id) => JSON.stringify(["telegram", { chat_id: -901, message_thread_id: id }]);
  digest.add(card(0, { urgent: true }));
  digest.add(card(1, { key: "private:42", title: "私聊 42" }));
  for (const id of [7, 8, 8, 9]) {
    digest.add(card(id, { platform: "telegram", key: topic(id), title: "话题 " + id, urgent: id === 8 }));
  }
  const keys = ["private:42", topic(7), topic(8), topic(9)].sort();
  assert.deepEqual(digest.pendingKeys.sort(), keys);
  digest.pendingKeys.splice(0);
  assert.deepEqual(digest.pendingKeys.sort(), keys);
  assert.ok(Object.values(digest.status).every(Number.isSafeInteger));
  clock.time = clock.timer.at;
  for (const key of digest.pendingKeys) {
    if (key.startsWith("[") && JSON.parse(key)[1].chat_id === -901) digest.forget("telegram", key);
  }
  assert.equal(digest.status.forgotten, 4);
  assert.deepEqual(digest.pendingKeys, ["private:42"]);
  clock.tick(0);
  assert.match(mails[1].text, /私聊 42/);
  assert.doesNotMatch(mails[1].text, /Telegram|话题/);
  assert.deepEqual(digest.pendingKeys, []);
});

test("queue refusal and exceptions consume one attempt per batch without leaking or retrying", async () => {
  const clock = new Clock();
  const calls = [];
  const digest = new NotificationDigest(() => {
    calls.push(clock.now());
    if (calls.length === 2) throw new Error("private failure");
    return calls.length > 2;
  }, clock);
  digest.add(card(1));
  digest.add(card(2, { urgent: true }));
  digest.add(card(3, { urgent: true }));
  clock.tick(5000);
  assert.equal(digest.status.rejected, 3);
  assert.equal(digest.status.pending, 0);
  assert.equal(clock.timer, undefined);
  assert.ok(Object.values(digest.status).every(Number.isSafeInteger));
  digest.add(card(4));
  const draining = digest.drain(30000);
  clock.tick(30000);
  await draining;
  assert.deepEqual(calls, [0, 5000, 30000]);
  assert.equal(digest.status.batches, 1);
  assert.equal(digest.status.enqueued, 1);
  assert.equal(digest.status.dropped, 0);
});

test("a burst of 20,000 conversations folds to counts, keeps urgent work and recovers on the next batch", () => {
  const { digest, clock, mails } = setup();
  const { capacity } = digest.status;
  digest.add(card(0, { urgent: true }));
  for (let id = 1; id <= 20000; id++) {
    if (id === 10001) {
      digest.add(card(0, { platform: "telegram", key: "topic:999", title: "话题 999", urgent: true }));
    }
    digest.add(card(id, { key: "group:" + id, title: "群 " + id }));
    assert.ok(digest.status.conversations <= capacity);
  }
  assert.equal(digest.status.pending, 20001);
  assert.equal(digest.status.conversations, capacity);
  assert.equal(digest.pendingKeys.length, capacity);
  assert.ok(digest.pendingKeys.includes("topic:999"));
  assert.ok(!digest.pendingKeys.includes("group:1"));
  clock.tick(5000);
  const { text } = mails[1];
  assert.match(text, /共 20001 条通知 · 1 条优先/);
  assert.match(text, /已折叠 19989 条/);
  assert.match(text, /【Telegram】共 1 条\n\[优先\] 话题 999/);
  assert.ok(text.indexOf("话题 999") < text.indexOf("群 20000"));
  assert.equal(text.match(/消息 ID /g).length, 12);
  assert.equal(digest.status.folded, 19989);
  assert.equal(digest.status.conversations, 0);
  assert.deepEqual(digest.pendingKeys, []);
  assert.equal(clock.timer, undefined);
  digest.add(card(1, { key: "group:1", title: "群 1" }));
  clock.tick(25000);
  assert.equal(mails[2].at, 30000);
  assert.match(mails[2].text, /群 1 · 1 条/);
  assert.doesNotMatch(mails[2].text, /折叠|优先|话题/);
  assert.equal(digest.status.received, digest.status.enqueued);
});

test("when every slot is urgent the newest reminder replaces an old one, even after ordinary traffic", () => {
  const { digest, clock, mails } = setup();
  const { capacity } = digest.status;
  digest.add(card(0, { urgent: true }));
  for (let i = 1; i <= capacity; i++) {
    digest.add(card(i, { urgent: true, key: "g:" + i, title: "群 " + i }));
  }
  digest.add(card(200, { key: "g:1", title: "群 1" }));
  digest.add(card(201, { platform: "telegram", key: "topic:555", title: "话题 555" }));
  for (let i = 202; i <= 205; i++) {
    digest.add(card(i, { urgent: true, key: "g:999", title: "群 999" }));
  }
  assert.ok(!digest.pendingKeys.includes("g:1"));
  assert.ok(!digest.pendingKeys.includes("topic:555"));
  assert.equal(digest.pendingKeys.length, capacity);
  clock.tick(5000);
  const { text } = mails[1];
  assert.match(text, /\[优先\] 群 999 · 4 条/);
  assert.deepEqual(text.match(/消息 ID \d+/g).slice(0, 3), ["消息 ID 203", "消息 ID 204", "消息 ID 205"]);
  assert.match(text, /【Telegram】共 1 条（已全部折叠）/);
  assert.doesNotMatch(text, /话题 555|消息 ID 202 /);
  assert.equal(digest.status.folded + text.match(/消息 ID /g).length, capacity + 6);
});

test("oversize keys only affect totals and cannot collide with retained keys or leak into the mail", () => {
  const { digest, clock, mails } = setup();
  const key = "x".repeat(256);
  digest.add(card(1, { key, title: "群 13", preview: "字".repeat(100000) }));
  digest.add(card(2, { key: key + "1", title: "不可见", preview: "不可见" }));
  digest.add(card(3, { key: key + "2", title: "不可见", preview: "不可见" }));
  digest.forget("snowluma", key + "2");
  assert.deepEqual(digest.pendingKeys, [key]);
  clock.tick(1000);
  assert.match(mails[0].text, /共 3 条通知\n已折叠 2 条/);
  assert.match(mails[0].text, /群 13 · 1 条/);
  assert.doesNotMatch(mails[0].text, /不可见|xxx/);
  assert.equal(mails[0].text.match(/字/g).length, 50);
});

test("switching to mentions-only preserves buffered direct mentions, not replies or other previews", () => {
  const { digest, clock, mails } = setup();
  digest.add(card(1, { urgent: true }));
  digest.add(card(2, { preview: "not for delivery" }));
  digest.add(card(3, { urgent: true, mentioned: true, preview: "👩‍💻 @you" }));
  for (let n = 4; n <= 9; n++) digest.add(card(n, { urgent: true, preview: "newer replies" }));
  digest.forget("snowluma", "group:42", true);
  assert.equal(digest.status.pending, 1);
  assert.equal(digest.status.forgotten, 7);
  clock.tick(5000);
  assert.match(mails[1].text, /👩‍💻 @you/);
  assert.doesNotMatch(mails[1].text, /not for delivery|newer replies/);
  assert.match(mails[1].text, /共 1 条通知/);
});

test("1200 messages over two minutes produce four digests then return to quiet delivery", () => {
  const { digest, clock, mails } = setup();
  for (let n = 0; n < 1200; n++) {
    digest.add(card(n));
    clock.tick(100);
  }
  assert.deepEqual(
    mails.map((m) => m.at),
    [30000, 60000, 90000, 120000],
  );
  assert.ok(mails.every((m) => m.subject.includes("300 条通知")));
  assert.equal(digest.status.folded, 1188);
  clock.tick(90000);
  digest.add(card(1201));
  clock.tick(1000);
  assert.equal(mails.at(-1).at, 211000);
});

test("one date per digest, separate IDs per message and stable ordering in a single second", () => {
  const { digest, clock, mails } = setup();
  const timestamp = "2026-12-30T11:12:55.000Z";
  for (const [id, sequence] of [
    [-4, 42],
    [-6, 41],
    [1, 43],
  ])
    digest.add(card(id, { timestamp, sequence }));
  for (const id of [14, 9, -22]) digest.add(card(id, { timestamp, key: "other", platform: "telegram" }));
  clock.tick(1000);
  const { text } = mails[0];
  assert.equal(text.match(/2026-12-30/g).length, 1);
  assert.equal(text.match(/UTC\+08:00/g).length, 1);
  assert.equal(text.match(/19:12:55/g).length, 6);
  assert.doesNotMatch(text, /\.000|T11:12/);
  assert.deepEqual(
    text.match(/消息 ID -?\d+/g),
    [14, 9, -22, -6, -4, 1].map((n) => "消息 ID " + n),
  );
});

test("midnight is marked in the selected time zone; a DST fold retains distinct offsets", () => {
  const day = setup();
  for (const [id, timestamp] of [
    [1, "2026-12-31T15:59:59Z"],
    [2, "2026-12-31T16:00:00Z"],
    [3, "2026-12-31T16:00:01Z"],
  ])
    day.digest.add(card(id, { timestamp }));
  day.clock.tick(1000);
  const { text } = day.mails[0];
  assert.match(text, /2026-12-31\n +• 23:59:59.*\n +2027-01-01\n +• 00:00:00.*\n +• 00:00:01/);
  assert.equal(text.match(/UTC\+08:00/g).length, 1);
  const dst = setup("America/New_York");
  dst.digest.add(card(4, { timestamp: "2026-11-01T05:30:00Z" }));
  dst.digest.add(card(5, { timestamp: "2026-11-01T06:30:00Z" }));
  dst.clock.tick(1000);
  assert.match(dst.mails[0].text, /01:30:00 UTC-04:00.*ID 4.*01:30:00 UTC-05:00.*ID 5/s);
});

test("a separate notice without a sequence does not change the order of two same-second group messages", () => {
  const { digest, clock, mails } = setup();
  digest.add(card(1));
  digest.add(card(2, { sequence: 22 }));
  digest.add(card(3, { sequence: 21, timestamp: card(2).timestamp }));
  clock.tick(1000);
  assert.deepEqual(mails[0].text.match(/消息 ID \d+/g), ["消息 ID 1", "消息 ID 3", "消息 ID 2"]);
});
