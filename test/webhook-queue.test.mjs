import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { WebhookQueue } from "../dist/events/queue.js";

function fixture(t) {
  const failures = [];
  const queue = new WebhookQueue((reason) => failures.push(reason));
  t.after(() => queue.close());
  return { queue, failures };
}

function check(status) {
  assert.equal(status.pending, status.inFlight + status.queued + status.waiting);
  assert.ok(status.queued + status.waiting <= 1024);
  assert.ok(status.inFlight <= 8);
  assert.ok(status.highWatermark <= 1032);
}

test("单个回调积压至上限时，新订阅仍可投递，多个筛选条件共用端点并发上限", async (t) => {
  const { queue, failures } = fixture(t);
  const hot = Symbol();
  const gate = Promise.withResolvers();
  const active = [];
  const send = async (signal) => {
    active.push(signal);
    await gate.promise;
  };
  for (let i = 0; i < 1200; i++) {
    queue.enqueue(hot, "slow", send);
    check(queue.status);
  }
  assert.equal(queue.status.queued, 1024);
  assert.equal(queue.status.inFlight, 4);
  assert.equal(failures.length, 1200 - 1028);
  queue.enqueue(Symbol(), "slow", send);
  assert.equal(active.length, 4);
  let fresh = 0;
  queue.enqueue(Symbol(), "fast", async () => {
    fresh++;
  });
  await settle();
  assert.equal(fresh, 1);
  assert.equal(failures.length, 1200 - 1028 + 2);
  assert.ok(failures.every((r) => r === "queue_full"));
  queue.cancel(hot);
  assert.equal(queue.status.aborted, 4);
  assert.equal(queue.status.cancelled, 1022);
  assert.equal(active.length, 5);
  assert.ok(active.slice(0, 4).every((signal) => signal.aborted));
  gate.resolve();
  await queue.drain(1000);
  assert.equal(queue.status.pending, 0);
  check(queue.status);
});

test("多订阅轮转，慢请求陆续释放并发位后新订阅能在旧队列清空前投递", async (t) => {
  const { queue, failures } = fixture(t);
  const starts = [];
  const gates = [];
  const add = (key, name) =>
    queue.enqueue(key, name, async () => {
      starts.push(name);
      const gate = Promise.withResolvers();
      gates.push(gate);
      await gate.promise;
    });
  for (const name of ["A", "B"]) {
    const key = Symbol();
    for (let i = 0; i < 20; i++) add(key, name);
  }
  add(Symbol(), "C");
  assert.equal(starts.length, 8);
  for (let i = 0; i < 3; i++) {
    gates[i].resolve();
    await settle();
    check(queue.status);
  }
  assert.ok(starts.includes("C"));
  assert.equal(queue.status.inFlight, 8);
  assert.deepEqual(failures, []);
  queue.close();
  for (const gate of gates) gate.resolve();
  await settle();
  assert.equal(queue.status.pending, 0);
  assert.equal(queue.status.aborted + queue.status.cancelled, 41 - 3);
});

test("退避任务计入上限且不占并发，满载时仍可接收其他订阅，关闭后无残留定时器投递", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { queue, failures } = fixture(t);
  const hot = Symbol();
  let attempts = 0;
  for (let i = 0; i < 1024; i++) {
    queue.enqueue(hot, "busy", async () => {
      attempts++;
      return 1000;
    });
  }
  await settle();
  assert.equal(attempts, 1024);
  assert.equal(queue.status.waiting, 1024);
  assert.equal(queue.status.inFlight, 0);
  assert.deepEqual(failures, []);
  queue.enqueue(Symbol(), "available", async () => {
    attempts++;
  });
  await settle();
  assert.equal(attempts, 1025);
  assert.equal(queue.status.waiting, 1023);
  assert.deepEqual(failures, ["queue_full"]);
  const waiting = queue.drain(5000);
  queue.close();
  await waiting;
  t.mock.timers.tick(6000);
  await settle();
  assert.equal(queue.status.pending, 0);
  assert.equal(queue.status.cancelled, 1023);
  assert.equal(attempts, 1025);
  check(queue.status);
});
