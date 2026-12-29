import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { loadConfig } from "../dist/config.js";
import { commit } from "../dist/credentials.js";
import { MandatoryEmail, outgoingMail } from "../dist/email.js";
import { authorizeMicrosoft, cacheKeyName, encryptedCache } from "../dist/microsoft.js";
import { noticeMail } from "../dist/snowluma/notices.js";
import { clientId, dot, fixture, owner } from "./microsoft-fixture.mjs";
import { configFile, until } from "./support.mjs";

async function graph(t, { refresh = false, rules = [] } = {}) {
  t.mock.method(console, "log", () => {});
  const logs = [];
  t.mock.method(process.stderr, "write", (line) => !!logs.push(line));
  const server = fixture(t);
  server.expired = refresh;
  const login = await authorizeMicrosoft(clientId, "device");
  server.expired = false;
  const file = configFile(t, {
    version: 1,
    snowluma: { url: "ws://localhost:1234", selfId: 12345 },
    mandatory: {
      email: { provider: "microsoft", accountId: login.accountId, clientId, owner, dot },
      rules: [{ message_type: "private" }],
    },
  });
  const ctx = loadConfig(file);
  const key = randomBytes(32).toString("base64url");
  writeFileSync(join(dirname(file), ".env"), cacheKeyName + "=" + key);
  commit([encryptedCache(ctx, login, login.cache, key)]);
  const { mandatory } = ctx.config;
  const channel = new MandatoryEmail(ctx, rules.length ? { ...mandatory, rules } : mandatory);
  t.after(() => channel.close());
  const requests = [];
  const auth = globalThis.fetch;
  const handlers = {};
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (new URL(url).hostname === "graph.microsoft.com") {
      const { message } = JSON.parse(options.body);
      requests.push({ message, signal: options.signal, at: performance.now() });
      return handlers.post ? handlers.post(message, options.signal) : new Response(null, { status: 202 });
    }
    if (new URL(url).pathname.endsWith("/token") && handlers.token) return handlers.token(options.signal);
    return auth(url, options);
  });
  const send = (subject) => channel.enqueue(outgoingMail(mandatory.email, { subject, text: "private-body" }));
  return { channel, send, logs, requests, handlers, server };
}

test("Graph shares two slots across matching SnowLuma messages, notices and another platform", async (t) => {
  const { channel, handlers, requests, send, server } = await graph(t, {
    refresh: true,
    rules: [
      { telegram: "message", chat_id: 1 },
      { message_type: "private", user_id: 55 },
      { message_type: "private", contains: "private-text" },
      { notice_type: "group_recall" },
      { notice_type: "group_recall", group_id: 223456 },
    ],
  });
  const gate = Promise.withResolvers();
  handlers.post = async () => {
    await gate.promise;
    return new Response(null, { status: 202 });
  };
  const timestamp = "2026-01-02T03:04:05Z";
  const data = { self_id: 12345, message_id: -1, user_id: 55, auto_reply: false, text: "private-text" };
  channel.dispatch({ timestamp, text: "ignored", data: { ...data, user_id: 66 } });
  assert.equal(channel.status.attempts, 0, "a Telegram rule must never match a QQ message");
  channel.dispatch({ timestamp, text: "private-text", data });
  const notice = {
    timestamp,
    data: {
      notice_type: "group_recall",
      self_id: 12345,
      group_id: 223456,
      user_id: 55,
      operator_id: 77,
      message_id: -12345678,
    },
  };
  channel.dispatch(notice);
  const other = { subject: "Telegram", text: "before", to: "other@example.invalid" };
  assert.equal(channel.enqueue(other), true);
  other.text = "after";
  for (let i = 0; i < 10; i++) send("other-" + i);
  await until(() => requests.length === 2, "two Graph requests");
  assert.equal(server.grants.length, 2, "two sends share one refresh");
  assert.equal(channel.status.pending, 13);
  assert.equal(channel.status.queued, 11);
  assert.equal(channel.status.inFlight, 2);
  gate.resolve();
  await channel.drain(5000);
  assert.equal(channel.status.accepted, 13);
  assert.equal(channel.status.pending, 0);
  assert.equal(requests.length, 13);
  const first = requests.map((item) => item.message);
  assert.doesNotMatch(first[0].body.content, /private-text/);
  assert.equal(first[1].subject, noticeMail(notice).subject);
  assert.equal(first[1].body.content, noticeMail(notice).text);
  assert.equal(first[2].body.content, "before");
  assert.ok(first.every((m) => m.toRecipients[0].emailAddress.address === dot));
});

test("Graph 429 respects Retry-After and 202 stays accepted even if body cleanup fails", async (t) => {
  const { channel, handlers, requests, send } = await graph(t);
  handlers.post = () => {
    if (requests.length === 1)
      return new Response("private-throttle", { status: 429, headers: { "Retry-After": "2" } });
    const stream = new ReadableStream({
      cancel() {
        throw new Error("private-cleanup");
      },
    });
    return new Response(stream, { status: 202 });
  };
  send("rate-limited");
  await until(() => channel.status.waiting === 1, "Graph backoff");
  send("after-throttle");
  assert.equal(channel.status.waiting, 2);
  await channel.drain(6000);
  assert.equal(requests.length, 3);
  assert.ok(requests.slice(1).every((request) => request.at - requests[0].at >= 1950));
  assert.equal(channel.status.retries, 1);
  assert.equal(channel.status.accepted, 2);
  assert.equal(channel.status.failed, 0);
});

test("Graph never repeats lost acknowledgments, ambiguous statuses or permanent failures", async (t) => {
  const { channel, handlers, requests, logs, send } = await graph(t);
  handlers.post = ({ subject }) => {
    if (subject === "lost") throw new Error("private-provider-error");
    return new Response("private-provider-error", {
      status: Number(subject),
      headers: { "Retry-After": "86400" },
    });
  };
  const subjects = ["lost", "408", "500", "502", "503", "504", "200", "401", "403", "429"];
  for (const subject of subjects) send(subject);
  await channel.drain(3000);
  assert.deepEqual(requests.map(({ message }) => message.subject).sort(), subjects.sort());
  assert.equal(channel.status.unknown, 7);
  assert.equal(channel.status.exhausted, 1);
  assert.equal(channel.status.failed, 10);
  assert.equal(channel.status.pending, 0);
  assert.equal(channel.status.retries, 0);
  assert.doesNotMatch(JSON.stringify([logs, channel.status]), /private-|example\.invalid|Bearer|\.enc/);
});

test("a transient token failure before Graph submission is safe to retry", async (t) => {
  const { channel, handlers, requests, send } = await graph(t, { refresh: true });
  handlers.token = () => {
    delete handlers.token;
    return new Response("private-auth-error", { status: 503 });
  };
  send("refresh");
  await channel.drain(5000);
  assert.equal(channel.status.accepted, 1, JSON.stringify(channel.status));
  assert.equal(channel.status.retries, 1);
  assert.equal(requests.length, 1);
});

test("permanent authorization transport errors never send, retry or leak provider details", async (t) => {
  const { channel, handlers, requests, send, logs } = await graph(t, { refresh: true });
  let tokens = 0;
  handlers.token = () => {
    tokens++;
    throw new TypeError("private-auth-transport", { cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } });
  };
  send("never");
  await channel.drain(3000);
  assert.equal(tokens, 1);
  assert.equal(requests.length, 0);
  assert.equal(channel.status.retries, 0);
  assert.equal(channel.status.rejected, 1);
  assert.equal(channel.status.unknown, 0);
  assert.match(channel.status.problem, /TLS/);
  assert.doesNotMatch(JSON.stringify([logs, channel.status]), /private-|example\.invalid|Bearer|\.enc/);
});

test("a long Graph throttle stops queued and new submissions without shortening Retry-After", async (t) => {
  const { channel, handlers, requests, send } = await graph(t);
  const gate = Promise.withResolvers();
  handlers.post = async () => {
    await gate.promise;
    return new Response(null, {
      status: 429,
      headers: { "Retry-After": new Date(Date.now() + 120_000).toUTCString() },
    });
  };
  for (let i = 0; i < 6; i++) send(String(i));
  await until(() => requests.length === 2, "two in-flight requests");
  gate.resolve();
  await until(() => !channel.status.pending, "long throttle");
  assert.equal(send("late"), false);
  assert.equal(requests.length, 2);
  assert.ok(channel.status.cooldownMs > 60_000);
  assert.equal(channel.status.retries, 0);
  assert.equal(channel.status.failed, 7);
  assert.equal(channel.status.exhausted, 7);
  assert.equal(channel.status.unknown, 0);
});

for (const phase of ["token", "post"]) {
  test("Graph close aborts " + phase + " without submitting additional mail", async (t) => {
    const { channel, handlers, requests, send } = await graph(t, { refresh: true });
    let signal;
    const hold = (value) =>
      new Promise((_, reject) => {
        signal = value;
        value.addEventListener("abort", () => reject(new Error("private-aborted")), { once: true });
      });
    if (phase === "token") handlers.token = hold;
    else handlers.post = (_, value) => hold(value);
    send("one");
    send("two");
    send("queued");
    await until(() => (phase === "token" ? !!signal : requests.length === 2), phase);
    await channel.drain(1);
    channel.close();
    channel.close();
    await tick();
    assert.equal(signal.aborted, true);
    assert.ok(requests.every((request) => request.signal.aborted));
    assert.equal(requests.length, phase === "token" ? 0 : 2);
    assert.equal(channel.status.unknown, phase === "token" ? 0 : 2);
    assert.equal(channel.status.cancelled, phase === "token" ? 3 : 1);
    assert.equal(channel.status.failed, 3);
    assert.equal(channel.status.pending, 0);
    assert.equal(channel.status.retries, 0);
  });
}
