import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as settle } from "node:timers/promises";
import { PublicError } from "../dist/errors.js";
import { SubscriptionDiagnostics } from "../dist/events/diagnostics.js";
import { McpEvents } from "../dist/events/service.js";
import { signedHeaders } from "../dist/events/webhook.js";
import { decodeUpdate } from "../dist/telegram/events.js";
import { key } from "./notifications.mjs";

const owner = 917223344;
const peer = 986554433;
const first = "a".repeat(43);
const second = "b".repeat(43);
const callback = { mode: "webhook", url: "https://hook.example.invalid/private-path" };
const cancel = { name: "snowluma.private_message", arguments: { user_id: peer }, delivery: callback };
const subscribe = (n = 1) => ({ ...cancel, delivery: { ...callback, secret: key(n) } });
const message = (id = 1, text = "PRIVATE_CHAT_TEXT") => ({
  timestamp: new Date().toISOString(),
  text,
  data: { self_id: owner, user_id: peer, message_id: id, auto_reply: false, text, truncated: false },
});
const ok = { status: 204, body: "" };
const echo = (item) => ({
  status: 200,
  body: JSON.stringify({ challenge: JSON.parse(item.body).challenge }),
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "imdot-webhook-"));
  const services = [];
  const logs = [];
  t.mock.method(process.stderr, "write", (line) => !!logs.push(line));
  t.after(() => {
    for (const service of services) service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const state = {
    dir,
    logs,
    online: true,
    challenges: [],
    events: [],
    verify: echo,
    send: () => ok,
    path: () =>
      join(
        dir,
        readdirSync(dir).find((name) => name.endsWith(".json")),
      ),
    rows: () => JSON.parse(readFileSync(state.path(), "utf8")),
    open(grantActive, extra = {}) {
      const service = new McpEvents(
        dir,
        { events: true, selfId: owner, ...extra },
        () => state.online,
        async (row, id, body, verify, signal) => {
          const item = { row, id, body, signal };
          if (verify) {
            state.challenges.push(item);
            return state.verify(item);
          }
          state.events.push(item);
          return state.send(item);
        },
        grantActive,
      );
      services.push(service);
      return service;
    },
  };
  return state;
}

function clock(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
}

function tracked(service) {
  const history = new SubscriptionDiagnostics();
  const change = (params, cancel = false, grant) =>
    history.track(cancel ? "events/unsubscribe" : "events/subscribe", undefined, (trace) =>
      service.change(params, cancel, grant, trace),
    );
  return { history, change };
}

test("订阅诊断只保留固定分类与有限历史，区分挑战 HTTP 状态、响应格式及传输错误", async (t) => {
  clock(t);
  const f = fixture(t);
  const { change, history } = tracked(f.open());
  const detail = "PRIVATE_CALLBACK_DETAIL";
  for (const [status, reason] of [
    [403, "http_status"],
    [200, "invalid_json"],
  ]) {
    f.verify = () => ({ status, body: detail });
    await assert.rejects(change(subscribe()), { code: -32015, reason: "challenge_failed" });
    const last = history.status.recent.at(-1);
    assert.equal(last.challenge.status, status);
    assert.equal(last.challenge.detail, reason);
    assert.equal(last.effect, "unchanged");
  }
  f.verify = () => {
    throw new PublicError(detail, -32015, detail);
  };
  await assert.rejects(change(subscribe()), { reason: "connection_failed" });
  const failed = history.status.recent.at(-1);
  assert.equal(failed.challenge.phase, "transport");
  assert.equal(failed.reason, "connection_failed");
  f.online = false;
  for (let i = 0; i < 20; i++) await assert.rejects(change(subscribe()), /尚未就绪/);
  const { recent, subscribe: counts } = history.status;
  assert.equal(recent.length, 16);
  assert.equal(recent.at(-1).reason, "platform_offline");
  assert.equal(recent.at(-1).challenge.outcome, "not_started");
  assert.deepEqual(counts, { pending: 0, succeeded: 0, failed: 23 });
  assert.equal(f.logs.length, 1);
  assert.doesNotMatch(
    JSON.stringify([history.status, failed, f.logs]),
    /PRIVATE_|private-path|whsec_|example.invalid/,
  );
});

test("退避释放并发，重试沿用同一事件并按最新密钥双签，顺利排空后不再接收新事件", async (t) => {
  const tick = clock(t);
  const f = fixture(t);
  const service = f.open();
  const { id } = await service.change(subscribe(), false);
  f.send = () => ({ status: 503, body: "" });
  for (let i = 1; i <= 12; i++) service.dispatch(message(i));
  await settle();
  assert.equal(service.status.waiting, 12);
  assert.equal(service.status.inFlight, 0);
  assert.equal(service.status.queued, 0);
  f.send = () => ok;
  service.dispatch(message(13));
  await settle();
  assert.equal(service.status.accepted, 1);
  assert.equal((await service.change(subscribe(2), false)).id, id);
  let drained = false;
  const done = service.drain(5000).then(() => (drained = true));
  service.dispatch(message(14));
  await assert.rejects(service.change(subscribe(), false), /正在停止/);
  await tick(999);
  assert.equal(drained, false);
  assert.equal(f.events.length, 13);
  await tick(1);
  await done;
  assert.equal(service.status.pending, 0);
  assert.equal(service.status.retries, 12);
  assert.equal(service.status.accepted, 13);
  assert.equal(f.events.length, 25);
  const originals = new Map(f.events.slice(0, 12).map((item) => [item.id, item.body]));
  for (const { row, id, body } of f.events.slice(13)) {
    assert.equal(originals.get(id), body);
    assert.equal(row.secret, key(2));
    assert.equal(row.previous.secret, key(1));
    assert.equal(signedHeaders(row, id, body)["webhook-signature"].split(" ").length, 2);
    originals.delete(id);
  }
  assert.equal(originals.size, 0);
  assert.ok(!readFileSync(f.path(), "utf8").includes("PRIVATE_CHAT_TEXT"));
});

test("验证中取消同时阻止已排队的刷新，共用挑战的其他订阅仍可完成", async (t) => {
  const f = fixture(t);
  const gate = Promise.withResolvers();
  f.verify = () => gate.promise;
  const service = f.open();
  const { history, change } = tracked(service);
  const stale = change(subscribe());
  const queued = change(subscribe(2));
  const other = change({ ...subscribe(), arguments: {} });
  assert.equal(history.status.subscribe.pending, 3);
  const cancelled = Promise.all([assert.rejects(stale), assert.rejects(queued)]);
  await change(cancel, true);
  await cancelled;
  assert.equal(f.challenges.length, 1);
  assert.equal(f.challenges[0].signal.aborted, false);
  assert.equal(service.status.subscriptions, 0);
  gate.resolve(echo(f.challenges[0]));
  await other;
  const entry = (seq) => history.status.recent.find((entry) => entry.seq === seq);
  assert.equal(entry(1).challenge.outcome, "cancelled");
  assert.equal(entry(1).challenge.status, undefined);
  assert.equal(entry(2).challenge.outcome, "not_started");
  assert.equal(entry(2).reason, "cancelled");
  assert.equal(entry(3).challenge.outcome, "shared");
  assert.equal(entry(4).effect, "cancelled_pending");
  assert.equal(history.status.subscribe.pending, 0);
  assert.equal(service.status.subscriptions, 1);
  assert.equal(f.rows()[0].rule.user_id, undefined);
  await service.change(subscribe(3), false);
  assert.equal(f.rows()[1].secret, key(3));
  assert.equal(f.rows()[1].previous, undefined);
});

test("同一订阅取消后立即重建，不复用未完成的旧挑战，迟到的旧响应不写盘", async (t) => {
  const f = fixture(t);
  const gate = Promise.withResolvers();
  f.verify = () => gate.promise;
  const service = f.open();
  const stale = assert.rejects(service.change(subscribe(), false));
  const removed = service.change(cancel, true);
  f.verify = echo;
  const next = service.change(subscribe(2), false);
  await settle();
  assert.equal(f.challenges.length, 2);
  assert.ok(f.challenges[0].signal.aborted);
  await Promise.all([stale, removed, next]);
  gate.resolve(echo(f.challenges[0]));
  await settle();
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].secret, key(2));
  assert.equal(f.rows()[0].previous, undefined);
});

test("刷新前后的 410 仅终止当次投递，保留订阅、积压和其他事件的重试", async (t) => {
  const tick = clock(t);
  const f = fixture(t);
  const service = f.open();
  await service.change(subscribe(), false);
  const old = Promise.withResolvers();
  f.send = () => old.promise;
  service.dispatch(message());
  await service.change(subscribe(2), false);
  const saved = f.rows();
  old.resolve({ status: 410 });
  await settle();
  assert.equal(service.status.failed, 1);
  assert.equal(service.status.subscriptions, 1);
  f.send = () => ({ status: 429 });
  service.dispatch(message(2));
  await settle();
  assert.equal(service.status.waiting, 1);
  const others = Promise.withResolvers();
  f.send = ({ body }) => (JSON.parse(body).data.message_id === 3 ? { status: 410 } : others.promise);
  for (let i = 3; i <= 12; i++) service.dispatch(message(i));
  assert.ok(service.status.queued > 0);
  await settle();
  assert.equal(service.status.failed, 2);
  assert.equal(service.status.lastFailure.status, 410);
  assert.equal(service.status.skipped, 0);
  assert.equal(service.status.waiting, 1);
  assert.equal(service.status.subscriptions, 1);
  assert.deepEqual(f.rows(), saved);
  others.resolve(ok);
  await settle();
  assert.equal(service.status.accepted, 9);
  await tick(3000);
  assert.equal(service.status.retries, 1);
  assert.equal(f.events.at(-1).id, f.events[1].id);
  assert.equal(service.status.accepted, 10);
  assert.equal(service.status.pending, 0);
});

test("首次投递遇到 425 时退避后重试同一事件，成功后停止重试", async (t) => {
  const tick = clock(t);
  const f = fixture(t);
  const service = f.open();
  await service.change(subscribe(), false);
  f.send = () => ({ status: 425 });
  service.dispatch(message());
  await settle();
  assert.equal(service.status.waiting, 1);
  f.send = () => ok;
  await tick(999);
  assert.equal(f.events.length, 1);
  await tick(1);
  assert.equal(f.events.length, 2);
  assert.equal(f.events[1].id, f.events[0].id);
  assert.equal(f.events[1].body, f.events[0].body);
  assert.equal(service.status.retries, 1);
  assert.equal(service.status.accepted, 1);
  assert.equal(service.status.failed, 0);
  assert.equal(service.status.pending, 0);
});

test("授权前后都校验，授权失效或读取异常时挂起，恢复后只投递新事件", async (t) => {
  const tick = clock(t);
  const f = fixture(t);
  const active = new Set();
  const service = f.open((grant) => active.has(grant));
  await assert.rejects(service.change(subscribe(), false, first), /OAuth/);
  active.add(first);
  active.add("invalid");
  await assert.rejects(service.change(subscribe(), false, "invalid"), /OAuth/);
  assert.equal(f.challenges.length, 0);
  const gate = Promise.withResolvers();
  f.verify = () => gate.promise;
  const pending = service.change(subscribe(), false, first);
  active.clear();
  gate.resolve(echo(f.challenges[0]));
  await assert.rejects(pending, /OAuth/);
  assert.deepEqual(readdirSync(f.dir), []);
  active.add(first);
  f.verify = echo;
  await service.change(subscribe(), false, first);
  assert.equal(f.rows()[0].grant, first);
  const deferred = Promise.withResolvers();
  f.send = () => deferred.promise;
  for (let i = 1; i <= 8; i++) service.dispatch(message(i));
  assert.equal(service.status.queued, 4);
  active.clear();
  deferred.resolve(ok);
  await settle();
  assert.equal(f.events.length, 4);
  assert.equal(service.status.skipped, 4);
  assert.equal(service.status.suspended, 1);
  assert.equal(service.status.subscriptions, 0);
  await assert.rejects(service.change(subscribe(2), false, first), /OAuth/);
  service.dispatch(message(9));
  assert.equal(f.events.length, 4);
  active.add(first);
  f.send = () => ({ status: 408 });
  service.dispatch(message(10));
  await settle();
  assert.equal(service.status.waiting, 1);
  active.clear();
  await tick(1000);
  assert.equal(service.status.pending, 0);
  assert.equal(service.status.skipped, 6);
  assert.equal(service.status.retries, 0);
  assert.equal(f.rows()[0].secret, key(1));
  service.close();

  for (const grantActive of [
    undefined,
    () => {
      throw new Error("PRIVATE_AUTH_ERROR");
    },
  ]) {
    const suspended = f.open(grantActive);
    assert.equal(suspended.status.suspended, 1);
    suspended.dispatch(message(11));
    assert.equal(suspended.status.attempts, 0);
    suspended.close();
  }
  active.add(first);
  const restored = f.open((grant) => active.has(grant));
  f.send = () => ok;
  restored.dispatch(message(12));
  await restored.drain(1000);
  assert.equal(restored.status.accepted, 1);
  assert.equal(f.events.length, 6);
  assert.equal(JSON.parse(f.events.at(-1).body).data.message_id, 12);
  assert.ok(f.events.every((e) => !("grant" in e.row) && !e.body.includes(first)));
  assert.ok(!JSON.stringify([restored.status, f.logs]).includes("PRIVATE_AUTH_ERROR"));
});

test("换授权保持订阅 ID，但中止旧请求、排队项与重试，不继承旧签名和验证缓存", async (t) => {
  const tick = clock(t);
  const f = fixture(t);
  const service = f.open((grant) => [first, second].includes(grant));
  const { history, change } = tracked(service);
  const { id } = await change(subscribe(), false, first);
  await change(subscribe(2), false, first);
  const renewal = history.status.recent.at(-1);
  assert.equal(renewal.challenge.outcome, "cached");
  assert.equal(renewal.effect, "renewed");
  assert.equal(renewal.previousSubscribe, 1);
  f.send = () => ({ status: 503 });
  service.dispatch(message());
  await settle();
  assert.equal(service.status.waiting, 1);
  const gate = Promise.withResolvers();
  f.send = () => gate.promise;
  for (let i = 2; i <= 8; i++) service.dispatch(message(i));
  assert.equal(service.status.pending, 8);
  const refresh = await change(subscribe(3), false, second);
  const replacement = history.status.recent.at(-1);
  assert.equal(replacement.challenge.outcome, "passed");
  assert.equal(replacement.previousSubscribe, undefined);
  assert.equal(replacement.effect, "created");
  for (const value of [first, second, id, callback.url, key(1), key(2), key(3)])
    assert.ok(!JSON.stringify([history.status, f.logs]).includes(value));
  assert.equal(refresh.id, id);
  assert.equal(f.challenges.length, 2);
  assert.equal(service.status.skipped, 8);
  assert.equal(service.status.pending, 0);
  assert.ok(f.events.slice(1).every((event) => event.signal.aborted));
  gate.resolve({ status: 410 });
  await tick(3000);
  assert.equal(service.status.subscriptions, 1);
  assert.equal(service.status.attempts, 5);
  assert.equal(f.rows()[0].grant, second);
  assert.equal(f.rows()[0].previous, undefined);
  f.send = () => ok;
  service.dispatch(message(9));
  await settle();
  assert.equal(f.events.at(-1).row.secret, key(3));
  assert.equal(f.events.at(-1).row.previous, undefined);
  assert.equal(service.status.accepted, 1);
  await service.change(subscribe(4), false);
  assert.equal(f.rows()[0].grant, undefined);
  assert.equal(f.rows()[0].previous, undefined);
});

test("验证和投递均有十秒总时限，忽略迟到响应，尝试三次后仅记录脱敏分类", async (t) => {
  const tick = clock(t);
  const f = fixture(t);
  const service = f.open();
  const gate = Promise.withResolvers();
  f.verify = () => gate.promise;
  const { history, change } = tracked(service);
  const challenge = assert.rejects(change(subscribe()), { code: -32015, reason: "timeout" });
  await tick(9999);
  assert.equal(f.challenges[0].signal.aborted, false);
  await tick(1);
  await challenge;
  const last = history.status.recent.at(-1);
  assert.equal(last.challenge.outcome, "timeout");
  assert.equal(last.reason, "timeout");
  assert.equal(last.effect, "unchanged");
  assert.equal(f.challenges[0].signal.aborted, true);
  assert.equal(service.status.subscriptions, 0);
  f.verify = echo;
  await service.change(subscribe(), false);
  assert.equal(f.challenges.length, 2);
  f.send = () => gate.promise;
  service.dispatch(message());
  for (let i = 0; i < 3; i++) {
    await tick(10_000);
    assert.ok(f.events[i].signal.aborted);
    assert.equal(service.status.inFlight, 0);
    if (i < 2) {
      assert.equal(service.status.waiting, 1);
      await tick(1000 * 2 ** i - 1);
      assert.equal(service.status.attempts, i + 1);
      await tick(1);
    }
  }
  assert.equal(service.status.timeouts, 3);
  assert.equal(service.status.exhausted, 1);
  assert.equal(service.status.failed, 1);
  assert.equal(service.status.pending, 0);
  assert.equal(service.status.lastFailure.reason, "timeout");
  gate.resolve({ status: 410 });
  await settle();
  assert.equal(service.status.subscriptions, 1);
  assert.equal(service.status.failed, 1);
});

test("截止时间到后 close 中止验证、请求和重试，唤醒所有等待者，不再处理迟到结果", async (t) => {
  const tick = clock(t);
  const f = fixture(t);
  const service = f.open();
  await service.change(subscribe(), false);
  f.send = () => ({ status: 500 });
  service.dispatch(message());
  await settle();
  const gate = Promise.withResolvers();
  f.send = f.verify = () => gate.promise;
  for (let i = 2; i <= 10; i++) service.dispatch(message(i));
  const other = { ...callback, secret: key(2), url: callback.url + "-2" };
  const changing = assert.rejects(service.change({ ...subscribe(), delivery: other }, false));
  const running = service.drain(10_000);
  const short = service.drain(50);
  await tick(50);
  await Promise.all([short, changing]);
  assert.equal(f.challenges[1].signal.aborted, true);
  assert.equal(service.status.state, "draining");
  assert.equal(service.status.pending, 10);
  service.close();
  service.close();
  await running;
  const stopped = service.status;
  assert.equal(stopped.state, "closed");
  assert.equal(stopped.pending, 0);
  assert.equal(stopped.cancelled, 6);
  assert.equal(stopped.aborted, 4);
  assert.equal(stopped.skipped, 10);
  assert.ok(f.events.slice(1).every((event) => event.signal.aborted));
  gate.resolve({ status: 410 });
  await tick(15_000);
  await service.drain(5000);
  assert.deepEqual(service.status, stopped);
  assert.equal(f.rows().length, 1);
});

test("回调故障只显示分类或有效 HTTP 状态，日志限频且不包含异常、授权、标识和正文", async (t) => {
  const tick = clock(t);
  const f = fixture(t);
  const service = f.open(() => true);
  const forbidden = [
    callback.url,
    "private-path",
    key(1),
    first,
    String(owner),
    String(peer),
    message().text,
  ];
  const detail = forbidden.join(" ");
  f.verify = () => {
    throw new PublicError(detail, -32015, detail);
  };
  await assert.rejects(service.change(subscribe(), false, first), (error) => {
    assert.equal(error.reason, "connection_failed");
    assert.ok(!error.message.includes(detail));
    return true;
  });
  f.verify = echo;
  await service.change(subscribe(), false, first);
  f.send = () => {
    throw new PublicError(detail, -32015, "redirect");
  };
  for (let i = 1; i <= 100; i++) service.dispatch(message(i));
  await settle();
  assert.equal(f.logs.length, 1);
  assert.equal(service.status.failed, 100);
  assert.equal(service.status.lastFailure.reason, "redirect");
  f.send = () => ({ status: 413, body: detail });
  await tick(5000);
  service.dispatch(message());
  await settle();
  assert.equal(f.logs.length, 2);
  assert.equal(service.status.lastFailure.status, 413);
  const failed = service.status;
  assert.equal(failed.pending, 0);
  assert.equal(failed.retries, 0);
  f.send = () => ok;
  service.dispatch(message());
  await settle();
  assert.equal(service.status.problem, undefined);
  assert.equal(service.status.lastFailure.status, 413);
  const output = JSON.stringify([f.logs, failed, service.status]);
  for (const value of forbidden) assert.ok(!output.includes(value));
});

test("重启时清理过期记录和过期轮换密钥，收紧域名策略暂停旧订阅，恢复策略后可投递", async (t) => {
  const tick = clock(t);
  const f = fixture(t);
  const service = f.open();
  await service.change(subscribe(), false);
  await service.change(subscribe(2), false);
  await service.change({ ...subscribe(), arguments: {}, ttlMs: 1 }, false);
  assert.equal(f.rows().length, 2);
  assert.ok(f.rows()[0].previous);
  service.close();
  await tick(300_000);
  const blocked = f.open(undefined, { callbackHosts: ["other.invalid"] });
  assert.equal(blocked.status.blocked, 1);
  assert.equal(blocked.status.subscriptions, 0);
  blocked.dispatch(message());
  assert.equal(blocked.status.skipped, 1);
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].previous, undefined);
  assert.equal(f.events.length, 0);
  blocked.close();
  const restored = f.open();
  restored.dispatch(message());
  await restored.drain(5000);
  assert.equal(restored.status.accepted, 1);
  assert.equal(f.events[0].row.secret, key(2));
});

test("恢复拒绝格式异常、授权 ID 非法、权限越界或有硬链接的文件，并保留原文件", async (t) => {
  const f = fixture(t);
  const service = f.open();
  await service.change(subscribe(), false);
  service.close();
  const path = f.path();
  const [row] = f.rows();
  for (const rows of [
    [row, row],
    [{ ...row, owner: owner + 1 }],
    [{ ...row, id: "sub_unauthorized" }],
    [{ ...row, grant: "invalid" }],
    [{ ...row, grant: null }],
    [{ ...row, event: message() }],
  ]) {
    const raw = JSON.stringify(rows);
    writeFileSync(path, raw);
    assert.throws(() => f.open(), /订阅文件/);
    assert.equal(readFileSync(path, "utf8"), raw);
  }
  writeFileSync(path, JSON.stringify([row]));
  chmodSync(path, 0o640);
  assert.throws(() => f.open(), /订阅文件/);
  chmodSync(path, 0o600);
  linkSync(path, join(f.dir, "duplicate"));
  assert.throws(() => f.open(), /订阅文件/);
  assert.deepEqual(f.rows(), [row]);
});

test("QQ 通知与相同数字账号的 Telegram 订阅分开恢复，账号不符或离线时不投递", async (t) => {
  const f = fixture(t);
  const qq = f.open();
  const bot = f.open(undefined, { botId: owner });
  const notice = { ...subscribe(), name: "snowluma.group_recall", arguments: {} };
  const telegram = { ...subscribe(), name: "telegram.message", arguments: {} };
  await qq.change(notice, false);
  await bot.change(telegram, false);
  await assert.rejects(qq.change(telegram, false), { code: -32602 });
  await assert.rejects(bot.change(notice, false), { code: -32602 });
  assert.equal(readdirSync(f.dir).length, 2);
  qq.close();
  bot.close();
  const restored = f.open();
  const other = f.open(undefined, { botId: owner });
  const data = {
    notice_type: "group_recall",
    self_id: owner,
    user_id: peer,
    operator_id: peer,
    group_id: 12345,
    message_id: -1,
  };
  const event = { timestamp: message().timestamp, data };
  const update = decodeUpdate(
    {
      update_id: 1,
      message: {
        message_id: 55,
        date: 1_800_000_000,
        from: { id: peer },
        chat: { id: peer, type: "private" },
        text: "TELEGRAM_SYNTHETIC_TEXT",
      },
    },
    owner,
  );
  assert.ok(update);
  restored.dispatch(update);
  restored.dispatch({ ...event, data: { ...data, self_id: owner + 1 } });
  other.dispatch(event);
  f.online = false;
  restored.dispatch(event);
  assert.equal(f.events.length, 0);
  f.online = true;
  restored.dispatch(event);
  await restored.drain(5000);
  assert.equal(f.events.length, 1);
  assert.deepEqual(JSON.parse(f.events[0].body).data, data);
  assert.equal(JSON.parse(f.events[0].body).name, notice.name);
  assert.equal(other.status.subscriptions, 1);
  other.dispatch(update);
  await other.drain(5000);
  assert.equal(f.events.length, 2);
  assert.equal(JSON.parse(f.events[1].body).name, telegram.name);
  assert.deepEqual(JSON.parse(f.events[1].body).data, update.data);
  for (const name of readdirSync(f.dir))
    assert.doesNotMatch(readFileSync(join(f.dir, name), "utf8"), /TELEGRAM_SYNTHETIC_TEXT|message_id/);
});
