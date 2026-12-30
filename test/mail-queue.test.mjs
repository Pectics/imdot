import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { MailQueue } from "../dist/mail-queue.js";
import { MailFailure, withMailTimeout } from "../dist/mail-transport.js";

const mail = (id) => ({
  from: "owner@example.invalid",
  to: "dot@example.invalid",
  subject: String(id),
  text: "private-content",
  headers: { "Auto-Submitted": "auto-generated" },
});

function check(status) {
  assert.equal(status.attempts, status.accepted + status.failed + status.pending);
  assert.equal(
    status.failed,
    status.rejected + status.unknown + status.exhausted + status.dropped + status.cancelled,
  );
  assert.equal(status.pending, status.queued + status.waiting + status.inFlight);
  assert.ok(status.pending <= status.capacity);
  assert.ok(status.waiting + status.inFlight <= status.concurrency);
}

test("a missing transport is unavailable and rejects matched mail without building a backlog", async (t) => {
  const log = t.mock.method(process.stderr, "write", () => true);
  const queue = new MailQueue();
  assert.equal(queue.status.available, false);
  for (let i = 0; i < 20; i++) assert.equal(queue.enqueue(mail(i)), false);
  assert.equal(queue.status.rejected, 20);
  assert.equal(queue.status.pending, 0);
  assert.equal(queue.status.highWatermark, 0);
  assert.equal(log.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(queue.status), /private-|example\.invalid/);
  check(queue.status);
  await queue.drain(1000);
  queue.close();
  assert.equal(queue.status.available, false);
});

test("only unfinished operations retain their deadline after success or rejection", async () => {
  const parent = new AbortController();
  const success = await withMailTimeout(parent.signal, 10, async (signal) => signal);
  let failed;
  await assert.rejects(
    withMailTimeout(parent.signal, 10, async (signal) => {
      failed = signal;
      throw new Error("fixture");
    }),
    /fixture/,
  );
  const pending = withMailTimeout(
    parent.signal,
    10,
    (signal) =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      ),
  );
  await Promise.all([assert.rejects(pending, { name: "TimeoutError" }), delay(30)]);
  assert.equal(success.aborted, false);
  assert.equal(failed.aborted, false);
  assert.equal(parent.signal.aborted, false);
});

test("burst stays bounded, drops only new arrivals and drains FIFO without per-event logs", async (t) => {
  const gate = Promise.withResolvers();
  const started = [];
  let active = 0;
  let peak = 0;
  const log = t.mock.method(process.stderr, "write", () => true);
  const queue = new MailQueue({
    async send(message, submitting) {
      submitting();
      started.push(message.subject);
      peak = Math.max(peak, ++active);
      await gate.promise;
      active--;
      return { copyFailed: false };
    },
    close() {},
  });
  t.after(() => queue.close());
  const { capacity, concurrency } = queue.status;
  assert.equal(queue.status.available, true);
  assert.equal(concurrency, 2);
  assert.ok(capacity >= 12 && capacity <= 1024);
  for (let i = 0; i < capacity + 5000; i++) {
    assert.equal(queue.enqueue(mail(i)), i < capacity);
    check(queue.status);
  }
  const full = queue.status;
  assert.equal(full.inFlight, 2);
  assert.equal(full.queued, capacity - 2);
  assert.equal(full.dropped, 5000);
  assert.equal(full.failed, full.dropped);
  assert.equal(full.highWatermark, capacity);
  assert.equal(log.mock.callCount(), 1);
  assert.match(full.problem, /队列已满/);
  assert.deepEqual(started, ["0", "1"]);
  const drains = [queue.drain(5000), queue.drain(5000)];
  assert.equal(queue.status.state, "draining");
  assert.equal(queue.status.available, false);
  assert.equal(queue.enqueue(mail("late")), false);
  gate.resolve();
  await Promise.all(drains);
  assert.equal(queue.status.accepted, capacity);
  assert.equal(queue.status.pending, 0);
  assert.deepEqual(
    started,
    Array.from({ length: capacity }, (_, i) => String(i)),
  );
  assert.equal(peak, concurrency);
  check(queue.status);
});

test("bounded exponential retry, permanent refusal and unknown failures count independently", async (t) => {
  const calls = new Map();
  const logs = [];
  t.mock.method(process.stderr, "write", (message) => !!logs.push(message));
  const queue = new MailQueue({
    async send({ subject }, submitting) {
      submitting();
      if (!calls.has(subject)) calls.set(subject, []);
      calls.get(subject).push(performance.now());
      if (subject === "temporary") throw new MailFailure("temporary", "SMTP 服务器返回 451。");
      if (subject === "permanent") throw new MailFailure("rejected", "SMTP 服务器返回 550。");
      if (subject === "ambiguous") throw new Error("private-provider-error owner@example.invalid");
      return { copyFailed: subject === "partial" };
    },
    close() {},
  });
  t.after(() => queue.close());
  for (const subject of ["temporary", "permanent", "ambiguous", "partial", "sent"])
    queue.enqueue(mail(subject));
  await tick();
  assert.equal(queue.status.waiting, 1);
  assert.equal(queue.status.accepted, 2);
  check(queue.status);
  await queue.drain(8000);
  const result = queue.status;
  check(result);
  assert.equal(result.pending, 0);
  assert.equal(result.attempts, 5);
  assert.equal(result.retries, 2);
  assert.equal(result.failed, 3);
  assert.equal(result.exhausted, 1);
  assert.equal(result.unknown, 1);
  assert.equal(result.copyFailures, 1);
  const times = calls.get("temporary");
  assert.equal(times.length, 3);
  assert.ok(times[1] - times[0] >= 950 && times[2] - times[1] >= 1950);
  for (const subject of ["permanent", "ambiguous", "partial", "sent"])
    assert.equal(calls.get(subject).length, 1);
  assert.doesNotMatch(JSON.stringify([result, logs]), /private-|example\.invalid/);
});

test("drain deadline and close settle running, sleeping and queued work once, even after late success", async () => {
  const gate = Promise.withResolvers();
  let sent = 0;
  let closed = 0;
  const queue = new MailQueue({
    async send({ subject }, submitting) {
      submitting();
      sent++;
      if (subject === "1") throw new MailFailure("temporary", "SMTP 服务器返回 450。");
      await gate.promise;
      return { copyFailed: false };
    },
    close() {
      closed++;
    },
  });
  for (let i = 0; i < 4; i++) queue.enqueue(mail(i));
  await tick();
  assert.equal(queue.status.waiting, 1);
  const draining = queue.drain(10000);
  await queue.drain(10);
  assert.equal(queue.status.pending, 4);
  queue.close();
  queue.close();
  await draining;
  const stopped = queue.status;
  assert.equal(stopped.state, "closed");
  assert.equal(stopped.available, false);
  assert.equal(stopped.pending, 0);
  assert.equal(stopped.failed, 4);
  assert.equal(stopped.cancelled, 3);
  assert.equal(stopped.unknown, 1);
  assert.equal(stopped.retries, 0);
  check(stopped);
  assert.equal(queue.enqueue(mail("late")), false);
  gate.resolve();
  await tick();
  await queue.drain(10000);
  assert.deepEqual(queue.status, stopped);
  assert.equal(closed, 1);
  assert.equal(sent, 2);
});

test("a blocked notification send cannot fill Mandatory slots; one mailbox closes only after both drain", async (t) => {
  const submitted = [],
    hold = Promise.withResolvers();
  let closed = 0;
  const owner = new MailQueue({
    async send(message, submit) {
      submit();
      submitted.push(message.subject);
      if (message.subject === "first") await hold.promise;
      return { copyFailed: false };
    },
    close() {
      closed++;
    },
  });
  const autonomous = owner.forNotifications();
  t.after(() => {
    hold.resolve();
    autonomous.close();
    owner.close();
  });
  assert.equal(autonomous.status.concurrency, 1);
  autonomous.enqueue(mail("first"));
  autonomous.enqueue(mail("second"));
  owner.enqueue(mail("urgent"));
  await tick();
  assert.deepEqual(submitted, ["first", "urgent"]);
  assert.equal(owner.status.accepted, 1);
  assert.equal(autonomous.status.pending, 2);
  assert.equal(owner.status.pending, 0);
  hold.resolve();
  await tick();
  assert.equal(autonomous.status.waiting, 1);
  assert.deepEqual(submitted, ["first", "urgent"]);
  await autonomous.drain(7000);
  assert.deepEqual(submitted, ["first", "urgent", "second"]);
  autonomous.close();
  assert.equal(autonomous.status.accepted, 2);
  assert.equal(closed, 0);
  owner.enqueue(mail("urgent-2"));
  await owner.drain(500);
  assert.equal(owner.status.accepted, 2);
  owner.close();
  assert.equal(closed, 1);
});

test("shared provider Retry-After is respected without sharing retry statistics", async (t) => {
  t.mock.method(process.stderr, "write", () => true);
  let calls = 0;
  const owner = new MailQueue({
    async send() {
      calls++;
      throw new MailFailure("temporary", "provider throttle", { retryAfterMs: 120000 });
    },
    close() {},
  });
  const autonomous = owner.forNotifications();
  t.after(() => {
    autonomous.close();
    owner.close();
  });
  autonomous.enqueue(mail("low"));
  await tick();
  assert.ok(owner.status.cooldownMs > 60000);
  assert.equal(owner.status.failed, 0);
  assert.equal(owner.enqueue(mail("high")), false);
  assert.equal(calls, 1);
  assert.equal(owner.status.exhausted, 1);
  assert.equal(autonomous.status.exhausted, 1);
});

test("deferred previews stay bounded to a worker, retain the envelope and are reused on retry", async () => {
  const prepared = [];
  const sent = [];
  const gate = Promise.withResolvers();
  const q = new MailQueue({
    async send(msg, submit) {
      submit();
      sent.push(msg);
      if (sent.length === 1) throw new MailFailure("temporary", "retry");
      return { copyFailed: false };
    },
    close() {},
  });
  q.enqueue(mail("first"), async () => {
    prepared.push("first");
    await gate.promise;
    return { text: "rendered", subject: "other", to: "other@example.invalid" };
  });
  q.enqueue(mail("second"), async () => {
    prepared.push("second");
    await gate.promise;
    throw new Error("data unavailable");
  });
  q.enqueue(mail("third"), async () => {
    prepared.push("third");
    return { text: "next" };
  });
  assert.deepEqual(prepared, ["first", "second"]);
  gate.resolve();
  await q.drain(5000);
  assert.equal(q.status.accepted, 3);
  assert.equal(q.status.retries, 1);
  assert.deepEqual(prepared, ["first", "second", "third"]);
  assert.equal(sent[0].subject, mail("first").subject);
  assert.equal(sent[0].to, mail("first").to);
  assert.equal(sent[0].text, "rendered");
  assert.equal(sent.at(-1), sent[0]);
  assert.equal(sent[1].text, mail("second").text);
  q.close();
});
