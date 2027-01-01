import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { child, configFile, connect, freePort, httpFrontend, post, until } from "./support.mjs";
import { daemonReady, group, incoming, peer, self, snowFixture, status, token } from "./snowluma.mjs";
import { key, localSmtp, mailText, password, verifySigned, webhook } from "./notifications.mjs";
import { localTls } from "./tls.mjs";

async function fixture(t, options = {}) {
  const snow = await snowFixture(t);
  const cert = localTls(t);
  const hook = await webhook(t, cert.tls);
  const mail = await localSmtp(t, cert.tls, options.starttls);
  const port = await freePort();
  const config = {
    version: 1,
    mcp: { port },
    snowluma: { ...snow.config, ...options.qq },
    ...(!options.noEmail && {
      mandatory: {
        email: { ...mail.config, ...options.email },
        rules: [
          { message_type: "group", group_id: group, at_self: true },
          { message_type: "group", contains: "both" },
        ],
      },
    }),
  };
  const file = configFile(t, config);
  const env = {
    IMDOT_SMTP_PASSWORD: password,
    NODE_OPTIONS: cert.client + " --import=" + new URL("./loopback-hook.mjs", import.meta.url).href,
    ...options.env,
  };
  const params = {
    name: "snowluma.group_message",
    arguments: { contains: "event", user_id: peer, group_id: group },
    delivery: { mode: "webhook", url: hook.url, secret: key(1) },
    cursor: null,
  };
  const unsub = {
    name: params.name,
    arguments: params.arguments,
    delivery: { mode: "webhook", url: hook.url },
  };
  const daemon = await daemonReady(t, file, env);
  const front = await httpFrontend(t, file);
  const subscribe = async (payload = params) => (await post(port, "events/subscribe", payload)).body;
  return { snow, mail, hook, config, file, port, env, params, unsub, daemon, front, subscribe };
}

test("SMTP and signed MCP Events run independently through CLI, survive front end restarts and persist only filters", async (t) => {
  const { snow, mail, hook, file, port, env, params, unsub, daemon, front, subscribe } = await fixture(t, {
    email: { sentCopy: "bcc-owner" },
  });
  snow.send(incoming(-1, "email only"));
  await until(() => mail.mails.length === 1, "mandatory without subscriptions");
  assert.match(mail.mails[0].from, /owner@example.invalid/);
  assert.deepEqual(mail.mails[0].recipients, [
    "RCPT TO:<dot@example.invalid>",
    "RCPT TO:<owner@example.invalid>",
  ]);
  assert.match(mailText(mail.mails[0]), /email only/);
  assert.equal(hook.events.length, 0);
  const reply = await subscribe();
  assert.ok(reply.result, JSON.stringify(reply.error));
  const { id } = reply.result;
  assert.equal(reply.result.cursor, null);
  assert.equal(reply.result.truncated, false);
  assert.equal(hook.challenges.length, 1);
  verifySigned(hook.challenges[0], id, key(1));
  const refreshed = await subscribe({
    ...params,
    arguments: { group_id: group, user_id: peer, contains: "event" },
    delivery: { ...params.delivery, secret: key(2) },
    ttlMs: 600_000,
  });
  assert.equal(refreshed.result.id, id);
  assert.ok(Date.parse(refreshed.result.refreshBefore) - Date.now() <= 600_000);
  assert.equal(hook.challenges.length, 1);
  const eventOnly = incoming(-2, "event only");
  eventOnly.message.shift();
  snow.send(eventOnly);
  await until(() => hook.events.length === 1, "events without email");
  verifySigned(hook.events[0], id, key(2), key(1));
  assert.equal(hook.events[0].body.data.message_id, -2);
  assert.equal(hook.events[0].body.timestamp, new Date(eventOnly.time * 1000).toISOString());
  assert.equal(mail.mails.length, 1);

  await front.stop();
  snow.send(incoming(-3, "both event · 外部消息 😀 SECRET_NOT_ARCHIVED"));
  await until(() => mail.mails.length === 2 && hook.events.length === 2, "both paths while MCP is stopped");
  assert.equal(hook.events[1].body.data.at_self, true);
  assert.equal(hook.events[1].body.cursor, null);
  assert.equal(hook.events[1].body.name, params.name);
  verifySigned(hook.events[1], id, key(2), key(1));
  await httpFrontend(t, file);
  assert.equal(snow.opens, 1);
  const stdio = await connect(t, file);
  const list = await stdio.request({ method: "events/list", params: {} }, z.looseObject({}));
  assert.equal(list.events.length, 10);
  const dir = join(dirname(file), ".imdot");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "daemon.sock")).mode & 0o777, 0o600);
  const saved = readdirSync(dir).filter((s) => s !== "daemon.sock");
  assert.equal(saved.length, 1);
  const store = join(dir, saved[0]);
  assert.equal(statSync(store).mode & 0o777, 0o600);
  const content = readFileSync(store, "utf8");
  assert.equal(JSON.parse(content).length, 1);
  for (const forbidden of ["SECRET_NOT_ARCHIVED", "raw_message", "sender", "nickname", token, password])
    assert.ok(!content.includes(forbidden));
  const counters = await status(t, file);
  assert.equal(counters.mandatory.accepted, 2);
  assert.equal(counters.events.accepted, 2);
  assert.equal(counters.events.subscriptions, 1);
  for (const value of ["SECRET_NOT_ARCHIVED", hook.url, key(1), token, password]) {
    assert.ok(!JSON.stringify([daemon.capture, front.capture, counters]).includes(value));
  }

  await daemon.stop();
  await daemonReady(t, file, env);
  assert.equal((await status(t, file)).events.subscriptions, 1);
  snow.send(incoming(-4, "both event after restart"));
  await until(() => hook.events.length === 3 && mail.mails.length === 3, "restored subscription");
  verifySigned(hook.events[2], id, key(2), key(1));
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(
      await stdio.request({ method: "events/unsubscribe", params: unsub }, z.looseObject({})),
      {},
    );
  }
  assert.deepEqual(JSON.parse(readFileSync(store, "utf8")), []);
  const ignored = incoming(-5, "both event");
  snow.send({ ...ignored, user_id: self });
  snow.send({ ...ignored, post_type: "message_sent" });
  snow.send({ ...ignored, self_id: self + 1 });
  snow.send(incoming(-6, "both event after unsubscribe"));
  await until(() => mail.mails.length === 4, "mandatory after unsubscribe");
  assert.equal((await status(t, file)).incoming, 2);
  assert.equal(mail.mails.length, 4);
  assert.equal(hook.events.length, 3);
  assert.equal(snow.calls.filter((x) => x.action.startsWith("send_")).length, 0);
});

test("STARTTLS and webhook failures are isolated, ack, retry, redirect, 413 and 410 behavior", async (t) => {
  const { snow, mail, hook, file, subscribe } = await fixture(t, {
    starttls: true,
    email: { includeText: false },
  });
  const sub = await subscribe();
  assert.ok(sub.result, JSON.stringify(sub.error));
  mail.reject = true;
  snow.send(incoming(-10, "event"));
  await until(() => mail.failures === 1 && hook.events.length === 1, "SMTP error with webhook accepted");
  assert.equal((await status(t, file)).mandatory.failed, 1);
  mail.reject = false;
  hook.responses.push(503, 202);
  snow.send(incoming(-11, "event SECRET_MAIL_OMITTED"));
  await until(() => hook.events.length === 3 && mail.mails.length === 1, "retry with same id");
  assert.ok(!mailText(mail.mails[0]).includes("SECRET_MAIL_OMITTED"));
  assert.equal(hook.events[1].raw, hook.events[2].raw);
  assert.notEqual(hook.events[1].headers["webhook-signature"], hook.events[2].headers["webhook-signature"]);
  assert.ok(
    Number(hook.events[2].headers["webhook-timestamp"]) > Number(hook.events[1].headers["webhook-timestamp"]),
  );
  hook.responses.push(413, 302, 410);
  for (let i = 0; i < 3; i++) {
    snow.send(incoming(-12 - i, "event"));
    await until(() => hook.events.length === 4 + i, "permanent failures without retries");
  }
  await until(() => mail.mails.length === 4, "SMTP survives webhook errors");
  const s = await status(t, file);
  assert.equal(s.events.subscriptions, 1);
  assert.equal(s.events.accepted, 2);
  assert.equal(s.events.failed, 3);
  assert.equal(s.events.attempts, 6);
  assert.equal(s.events.retries, 1);
  assert.equal(s.events.pending, 0);
  assert.equal(s.events.lastFailure.status, 410);
  assert.equal(s.mandatory.accepted, 4);
  assert.equal(mail.auth > 0, true);
  assert.equal(hook.events.length, 6);
  snow.send(incoming(-15, "event after 410"));
  await until(() => hook.events.length === 7 && mail.mails.length === 5, "next event after 410");
  verifySigned(hook.events[6], sub.result.id, key(1));
  assert.equal(hook.events[6].body.data.message_id, -15);
  const next = (await status(t, file)).events;
  assert.equal(next.accepted, 3);
  assert.equal(next.attempts, 7);
  assert.equal(next.failed, 3);
  assert.equal(next.problem, undefined);
});

test("invalid subscription, callback verification failure, DNS restrictions and expiry never enable delivery", async (t) => {
  const { snow, mail, hook, file, params, subscribe } = await fixture(t);
  const cases = [
    [{ name: "unknown" }, -32602],
    [{ arguments: { arbitrary: true } }, -32602],
    [{ arguments: { user_id: "123" } }, -32602],
    [{ ttlMs: -1 }, -32602],
    [{ delivery: { ...params.delivery, secret: "whsec_dGlueQ==" } }, -32602],
    [{ delivery: { ...params.delivery, url: "http://127.0.0.1/" } }, -32015],
    [{ delivery: { ...params.delivery, url: "https://[::1]/" } }, -32015],
    [{ delivery: { ...params.delivery, url: hook.url.replace("callback.", "mixed.") } }, -32015],
  ];
  for (const [override, code] of cases) {
    const reply = await subscribe({ ...params, ...override });
    assert.equal(reply.error?.code, code, JSON.stringify(reply));
    assert.ok(!JSON.stringify(reply).includes(key(1)));
  }
  assert.equal(hook.challenges.length, 0);
  const diagnostics = (await status(t, file)).subscriptionChanges;
  assert.deepEqual(
    diagnostics.recent.map((change) => change.reason),
    [
      "invalid_name",
      "invalid_filter",
      "invalid_filter",
      "invalid_options",
      "invalid_secret",
      "invalid_url",
      "blocked_address",
      "blocked_address",
    ],
  );
  assert.ok(diagnostics.recent.slice(0, -1).every((change) => change.challenge.outcome === "not_started"));
  assert.equal(diagnostics.recent.at(-1).challenge.phase, "dns");
  assert.ok(diagnostics.recent.every((change) => !("httpSeq" in change)));
  hook.badChallenge = true;
  const failed = await subscribe();
  assert.equal(failed.error.code, -32015);
  assert.equal(failed.error.data.reason, "challenge_failed");
  assert.equal((await status(t, file)).events.subscriptions, 0);
  hook.badChallenge = false;
  const valid = await subscribe({ ...params, ttlMs: 150, cursor: "no-replay" });
  assert.equal(valid.result.truncated, true);
  assert.equal(hook.challenges.length, 2);
  assert.notEqual(hook.challenges[0].body.challenge, hook.challenges[1].body.challenge);
  await delay(200);
  snow.send(incoming(-25, "event"));
  await until(() => mail.mails.length === 1, "email still independent");
  assert.equal((await status(t, file)).events.subscriptions, 0);
  assert.equal(hook.events.length, 0);
});

test("流量仅经本地测试套接字，订阅诊断区分 DNS、TCP 连接与 TLS 证书失败", async (t) => {
  const { hook, file, params, subscribe } = await fixture(t, { noEmail: true });
  const untrusted = await webhook(t, localTls(t).tls);
  const closed = new URL(hook.url);
  closed.port = String(await freePort());
  for (const [url, phase] of [
    [hook.url.replace("callback.", "unresolved."), "dns"],
    [closed.href, "tcp"],
    [untrusted.url, "tls"],
  ]) {
    const response = await subscribe({ ...params, delivery: { ...params.delivery, url } });
    assert.equal(response.error.code, -32015);
    assert.equal(response.error.data.reason, "connection_failed");
    const failed = (await status(t, file)).subscriptionChanges.recent.at(-1);
    assert.equal(failed.reason, "connection_failed");
    assert.equal(failed.effect, "unchanged");
    assert.deepEqual(failed.challenge, {
      outcome: "failed",
      phase,
      ...(phase === "tls" && { route: "direct" }),
    });
    assert.doesNotMatch(JSON.stringify(failed), /imdot\.test|secret-url|whsec_|PRIVATE_|CERT_|ECONN/);
  }
  assert.equal(untrusted.challenges.length, 0);
});

test("an unreadable subscription store does not stop Mandatory Email", async (t) => {
  const { snow, mail, daemon, file, env, subscribe } = await fixture(t);
  assert.ok((await subscribe()).result);
  await daemon.stop();
  const dir = join(dirname(file), ".imdot");
  const store = join(
    dir,
    readdirSync(dir).find((name) => name.endsWith(".json")),
  );
  writeFileSync(store, "corrupt");
  await daemonReady(t, file, env);
  assert.match((await status(t, file)).events.problem, /订阅文件/);
  snow.send(incoming(-30, "event"));
  await until(() => mail.mails.length === 1, "mandatory email with corrupt subscriptions");
  assert.equal(readFileSync(store, "utf8"), "corrupt");
});

test("missing SMTP secret does not stop MCP Events or expose owner settings via MCP", async (t) => {
  const { snow, hook, file, port, subscribe } = await fixture(t, { env: { IMDOT_SMTP_PASSWORD: "" } });
  const sub = await subscribe();
  assert.ok(sub.result);
  snow.send(incoming(-31, "event"));
  await until(() => hook.events.length === 1, "MCP delivery with unavailable SMTP");
  const counters = await status(t, file);
  assert.equal(counters.mandatory.failed, 1);
  assert.equal(counters.events.accepted, 1);
  const tools = (await post(port, "tools/list")).body.result.tools;
  assert.ok(tools.every((t) => t.name.startsWith("snowluma_")));
  const read = await child(t, "status", file).done;
  assert.ok(!read.stdout.includes("owner@example.invalid"));
});

test("private message subscription, no email configured, cancellation stops scheduled retries", async (t) => {
  const { snow, hook, file, params, subscribe, port } = await fixture(t, { noEmail: true });
  const filters = { user_id: peer, auto_reply: false };
  const name = "snowluma.private_message";
  const sub = await subscribe({ ...params, arguments: filters, name });
  assert.ok(sub.result);
  hook.responses.push(503, 202);
  snow.send(incoming(-41, "wrong scope"));
  snow.send({ ...incoming(-42, "automatic", true), auto_reply: true });
  snow.send({ ...incoming(-43, "wrong user", true), user_id: peer + 1 });
  snow.send(incoming(-44, "private only", true));
  await until(() => hook.events.length >= 1, "private event");
  assert.equal(hook.events[0].body.data.message_id, -44);
  assert.equal(hook.events[0].body.data.auto_reply, false);
  assert.equal(hook.events[0].body.name, name);
  const cancel = await post(port, "events/unsubscribe", {
    name,
    arguments: filters,
    delivery: { mode: "webhook", url: hook.url },
  });
  assert.deepEqual(cancel.body.result, {});
  await until(async () => (await status(t, file)).events.pending === 0, "cancelled retry");
  const result = await status(t, file);
  assert.equal(result.events.attempts, 1);
  assert.equal(result.events.skipped, 1);
  assert.equal(result.mandatory, null);
  assert.equal(hook.events.length, 1);
});

test("recipient refused while Bcc succeeds counts as failed Mandatory delivery, not a Dot receipt", async (t) => {
  const { snow, mail, file, port } = await fixture(t, {
    qq: { events: false },
    email: { sentCopy: "bcc-owner" },
  });
  assert.equal((await post(port, "events/list")).body.error.code, -32601);
  mail.rejectRecipient = mail.config.dot;
  snow.send(incoming(-51, "Dot refused"));
  await until(() => mail.mails.length === 1, "Bcc-only acceptance");
  const counters = await status(t, file);
  assert.equal(counters.mandatory.failed, 1);
  assert.equal(counters.mandatory.accepted, 0);
  assert.equal(counters.events, null);
  mail.rejectRecipient = mail.config.owner;
  snow.send(incoming(-52, "Bcc refused"));
  await until(() => mail.mails.length === 2, "Dot-only acceptance");
  const second = await status(t, file);
  assert.equal(second.mandatory.accepted, 1);
  assert.equal(second.mandatory.copyFailures, 1);
});

test("a backed-up SMTP pool cannot delay webhooks and overlapping owner rules still send one email each", async (t) => {
  const { snow, mail, hook, file, subscribe } = await fixture(t);
  assert.ok((await subscribe()).result);
  mail.hold = true;
  for (let i = 1; i <= 12; i++) snow.send(incoming(-100 - i, "both event " + i));
  await until(() => hook.events.length === 12 && mail.mails.length >= 2, "webhook burst during slow SMTP");
  assert.equal(new Set(hook.events.map((e) => e.body.eventId)).size, 12);
  assert.equal(mail.mails.length, 2);
  const first = await status(t, file);
  assert.equal(first.mandatory.attempts, 12);
  assert.equal(first.mandatory.pending, 12);
  assert.equal(first.events.accepted, 12);
  mail.hold = false;
  for (const release of mail.release) release();
  await until(() => mail.mails.length === 12, "SMTP pool drains");
  const second = await status(t, file);
  assert.equal(second.mandatory.accepted, 12);
  assert.equal(second.mandatory.failed, 0);
  assert.equal(second.mandatory.pending, 0);
});

test("with storage unavailable, 410 keeps delivery active and unsubscribe silences until removal persists", async (t) => {
  const { mkdirSync, renameSync, rmdirSync } = await import("node:fs");
  const { snow, mail, hook, file, port, subscribe, unsub } = await fixture(t);
  const dir = join(dirname(file), ".imdot");
  for (const after410 of [false, true]) {
    assert.ok((await subscribe()).result);
    const store = join(
      dir,
      readdirSync(dir).find((f) => f.endsWith(".json")),
    );
    const original = store + ".fixture";
    // Deterministically fail the store's atomic replacement, also when running as root.
    renameSync(store, original);
    mkdirSync(store);
    assert.equal((await subscribe()).error.code, -32603);
    const attempted = await status(t, file);
    const refresh = attempted.subscriptionChanges.recent.at(-1);
    assert.equal(refresh.reason, "store_write_failed");
    assert.equal(refresh.challenge.outcome, "cached");
    assert.equal(refresh.effect, "unchanged");
    assert.equal(attempted.events.subscriptions, 1);
    if (after410) {
      hook.responses.push(410);
      snow.send(incoming(-301, "event"));
      await until(() => hook.events.length === 1 && mail.mails.length === 2, "410 reply");
      const active = (await status(t, file)).events;
      assert.equal(active.subscriptions, 1);
      assert.equal(active.pendingRemovals, 0);
      assert.equal(active.lastFailure.reason, "http");
      assert.equal(active.lastFailure.status, 410);
      snow.send(incoming(-303, "event with storage unavailable"));
      await until(() => hook.events.length === 2 && mail.mails.length === 3, "delivery with broken storage");
      assert.equal(hook.events[1].body.data.message_id, -303);
      assert.equal((await status(t, file)).events.accepted, 1);
    }
    const result = await post(port, "events/unsubscribe", unsub);
    assert.match(result.body.error.message, /写入订阅失败/);
    const muted = await status(t, file);
    const failure = muted.subscriptionChanges.recent.at(-1);
    assert.equal(failure.reason, "store_write_failed");
    assert.equal(failure.effect, "removal_pending");
    assert.equal(failure.previousSubscribe, attempted.subscriptionChanges.recent.at(-2).seq);
    assert.equal(muted.events.subscriptions, 0);
    assert.equal(muted.events.pendingRemovals, 1);
    assert.match(muted.events.problem, /写入订阅失败/);
    const expected = mail.mails.length + 1;
    snow.send(incoming(-302, "event muted"));
    await until(() => mail.mails.length === expected, "email despite pending removal");
    const final = await status(t, file);
    assert.equal(final.events.attempts, after410 ? 2 : 0);
    assert.equal(final.events.pending, 0);
    rmdirSync(store);
    renameSync(original, store);
    assert.deepEqual((await post(port, "events/unsubscribe", unsub)).body.result, {});
    const recovered = await status(t, file);
    assert.equal(recovered.subscriptionChanges.recent.at(-1).effect, "removed");
    assert.equal(recovered.events.pendingRemovals, 0);
    assert.equal(recovered.events.problem, undefined);
    assert.deepEqual(JSON.parse(readFileSync(store, "utf8")), []);
  }
});
