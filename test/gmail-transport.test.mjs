import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { parseConfig } from "../dist/config.js";
import { commit } from "../dist/credentials.js";
import { MandatoryEmail } from "../dist/email.js";
import { gmailCache, gmailKeyName, gmailTransport } from "../dist/gmail.js";
import { MailQueue } from "../dist/mail-queue.js";
import { channel, clientId, config, dot, failure, mail, owner } from "./gmail-fixture.mjs";
import { until } from "./support.mjs";

const rejected = failure("rejected", /重新运行 setup/);
const response = (status, retryAfter = "0", body = "private-upstream") =>
  new Response(body, { status, headers: { "Retry-After": retryAfter } });
const limit = (reason, retryAfter) =>
  response(403, retryAfter, JSON.stringify({ error: { errors: [{ reason }], message: "private-error" } }));

test("Gmail mandatory rules bind the Dot address, omit previews by default and deduplicate matches", async (t) => {
  const { ctx, sent } = await channel(t);
  const example = {
    version: 1,
    snowluma: { url: "ws://127.0.0.1:1234/", selfId: 12345 },
    mandatory: {
      email: config,
      rules: [{ message_type: "private" }, { message_type: "private", user_id: 55 }],
    },
  };
  assert.throws(() => parseConfig({ ...example, mcp: { bearerEnv: gmailKeyName } }), /凭据名称不能重复/);
  const { mandatory } = parseConfig(example);
  const delivery = new MandatoryEmail(ctx, mandatory);
  t.after(() => delivery.close());
  const text = "private-notification-text";
  const data = { self_id: 12345, message_id: 9876, user_id: 55, auto_reply: false, text };
  delivery.dispatch({ timestamp: "2026-01-01", text, data });
  await delivery.drain(3000);
  assert.equal(delivery.status.accepted, 1);
  assert.equal(sent.length, 1);
  const mime = Buffer.from(JSON.parse(sent[0].body).raw, "base64url").toString();
  const [headers, content] = mime.split("\r\n\r\n");
  const body = headers.includes("Content-Transfer-Encoding: base64")
    ? Buffer.from(content, "base64").toString()
    : content.replaceAll("=\r\n", "");
  assert.ok(headers.includes("To: " + dot + "\r\n"));
  assert.match(body, /9876/);
  assert.doesNotMatch(body, /private-notification-text/);
});

test("a concurrent cached send does not bypass the live identity check in verify", async (t) => {
  const state = await channel(t);
  const batch = Promise.all([state.transport.send(mail), state.transport.verify()]);
  await batch;
  assert.equal(state.identities.length, 2);
  assert.equal(state.sent.length, 1);
  state.account.sub = "private-reassigned-account";
  await assert.rejects(state.transport.verify(), rejected);
  assert.equal(state.sent.length, 1);
});

test("Gmail verifies a cached grant without sending, then emits only the configured UTF-8 MIME envelope", async (t) => {
  const state = await channel(t);
  const { transport, grants, identities, sent } = state;
  await transport.verify();
  assert.equal(grants.length, 1);
  assert.equal(identities.length, 2);
  assert.equal(sent.length, 0);
  const hostile = {
    ...mail,
    from: "other@example.invalid",
    to: "other@example.invalid",
    bcc: "other@example.invalid",
    headers: { Bcc: "other@example.invalid" },
    attachments: [{ path: state.path }],
  };
  let submitting = 0;
  const result = await transport.send(hostile, () => submitting++);
  assert.deepEqual(result, { copyFailed: false });
  assert.equal(submitting, 1);
  assert.equal(sent.length, 1);
  const [request] = sent;
  assert.equal(request.redirect, "error");
  assert.equal(request.credentials, "omit");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.Authorization, "Bearer private-access-1");
  assert.equal(request.headers["Content-Type"], "application/json");
  const payload = JSON.parse(request.body);
  assert.deepEqual(Object.keys(payload), ["raw"]);
  assert.match(payload.raw, /^[\w-]+$/);
  const mime = Buffer.from(payload.raw, "base64url").toString();
  assert.doesNotMatch(mime, /(?<!\r)\n|private-|other@|^(?:Bcc|Cc):|attachment/im);
  const [headers, text] = mime.split("\r\n\r\n");
  assert.ok(headers.includes("From: " + owner + "\r\n"));
  assert.ok(headers.includes("To: " + dot + "\r\n"));
  assert.match(headers, /^Auto-Submitted: auto-generated$/im);
  assert.match(headers, /^Subject: =\?UTF-8\?[QB]\?/im);
  assert.match(headers, /^MIME-Version: 1.0$/im);
  assert.match(headers, /^Content-Type: text\/plain; charset=utf-8$/im);
  assert.match(headers, /^Content-Transfer-Encoding: base64$/im);
  assert.equal(Buffer.from(text, "base64").toString().replaceAll("\r\n", "\n"), mail.text);
  for (const fields of [{ subject: "subject\r\nBcc: other@example.invalid" }, { text: { path: state.path } }])
    await assert.rejects(
      transport.send({ ...mail, ...fields }, () => submitting++),
      failure("rejected", /生成/),
    );
  assert.equal(submitting, 1);
  assert.equal(sent.length, 1);
});

test("concurrent sends share refresh, retain omitted tokens and persist a rotated token across restarts", async (t) => {
  const state = await channel(t, { expiring: true });
  const { ctx, transport, grants, identities, sent, update } = state;
  const logins = () => grants.slice(1).map((form) => form.get("refresh_token"));
  delete state.token.refresh_token;
  delete state.token.scope;
  state.token.expires_in = 1;
  await Promise.all([transport.send(mail), transport.send(mail)]);
  assert.deepEqual(logins(), ["private-refresh"]);
  assert.equal(identities.length, 2);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((request) => request.headers.Authorization === "Bearer private-access-2"));
  const refresh = Object.fromEntries(grants[1]);
  assert.deepEqual(refresh, {
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: state.installed.client_secret,
    refresh_token: "private-refresh",
  });
  assert.notEqual(readFileSync(update.path, "utf8"), update.after);
  assert.equal(statSync(update.path).mode & 0o777, 0o600);
  state.token.refresh_token = "private-rotated";
  await transport.verify();
  assert.deepEqual(logins(), ["private-refresh", "private-refresh"]);
  transport.close();
  const next = gmailTransport(ctx, config);
  t.after(() => next.close());
  state.token.expires_in = 3600;
  await next.send(mail);
  await next.send(mail);
  assert.deepEqual(logins(), ["private-refresh", "private-refresh", "private-rotated"]);
  assert.equal(sent.at(-1).headers.Authorization, "Bearer private-access-4");
  assert.doesNotMatch(readFileSync(update.path, "utf8"), /private-|example\.invalid/);
});

test("Gmail cache rejects wrong credentials, cross-account copies, tampering, symlinks and wrong bindings", async (t) => {
  const { login, ctx, key, update, transport, sent, requests } = await channel(t);
  assert.notEqual(gmailCache(ctx, config, login.cache, key).after, update.after);
  assert.throws(() => gmailCache(ctx, config, login.cache, "private-invalid-key"), /setup/);
  assert.throws(() => gmailCache(ctx, { ...config, owner: dot }, login.cache, key), /setup/);
  for (const fields of [
    { owner: "other@example.invalid" },
    { clientId: "other.apps.googleusercontent.com" },
  ]) {
    const other = { ...config, ...fields };
    const otherLogin = JSON.stringify({ ...JSON.parse(login.cache), ...fields });
    const target = gmailCache(ctx, other, otherLogin, key);
    assert.notEqual(target.path, update.path);
    writeFileSync(target.path, update.after, { mode: 0o600 });
    const different = gmailTransport(ctx, other);
    await assert.rejects(different.send(mail), rejected);
    different.close();
  }
  process.env[gmailKeyName] = randomBytes(32).toString("base64url");
  await assert.rejects(transport.verify(), rejected);
  delete process.env[gmailKeyName];
  const damaged = Buffer.from(update.after, "base64");
  damaged[damaged.length - 1] ^= 1;
  for (const value of ["", "private-broken", update.after + "!", damaged.toString("base64")]) {
    writeFileSync(update.path, value);
    await assert.rejects(transport.send(mail), rejected);
  }
  unlinkSync(update.path);
  await assert.rejects(transport.send(mail), rejected);
  symlinkSync(ctx.file, update.path);
  await assert.rejects(transport.send(mail), rejected);
  assert.equal(requests.length, 2);
  assert.equal(sent.length, 0);
});

test("identity changes, reduced scopes and revoked refresh credentials never reach Gmail or overwrite the cache", async (t) => {
  const state = await channel(t, { expiring: true });
  const { transport, update } = state;
  for (const fields of [
    { sub: "private-other" },
    { email: "other@example.invalid" },
    { email_verified: false },
  ]) {
    state.onIdentity = () => Response.json({ ...state.account, ...fields });
    await assert.rejects(transport.send(mail), failure("rejected", /授权/));
  }
  delete state.onIdentity;
  state.token.scope = "openid email";
  await assert.rejects(transport.send(mail), failure("rejected", /gmail\.send/));
  for (const [error, pattern] of [
    ["invalid_grant", /setup/],
    ["invalid_client", /客户端/],
  ]) {
    state.onToken = () => Response.json({ error, error_description: "private-revoked" }, { status: 400 });
    await assert.rejects(transport.send(mail), failure("rejected", pattern));
  }
  assert.equal(state.sent.length, 0);
  assert.equal(readFileSync(update.path, "utf8"), update.after);
});

test("a concurrent new authorization survives a stale in-flight refresh", async (t) => {
  const state = await channel(t, { expiring: true });
  const { transport, ctx, login, key } = state;
  const replacement = gmailCache(ctx, config, login.cache, key);
  state.onIdentity = () => {
    commit([replacement]);
    return Response.json(state.account);
  };
  await assert.rejects(transport.send(mail), rejected);
  assert.equal(readFileSync(replacement.path, "utf8"), replacement.after);
  assert.equal(state.sent.length, 0);
});

test("auth TLS, redirects and bad payloads stop before submission; transient auth failures carry backoff", async (t) => {
  const state = await channel(t, { expiring: true });
  let submitted = 0;
  const send = () => state.transport.send(mail, () => submitted++);
  const problem = (code) => () => {
    throw new TypeError("private-network-error", { cause: { code } });
  };
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  await assert.rejects(send(), failure("rejected", /TLS/));
  assert.equal(state.grants.length, 1);
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  state.onToken = problem("ERR_TLS_CERT_ALTNAME_INVALID");
  await assert.rejects(send(), failure("rejected", /TLS/));
  state.onToken = () => Response.redirect("https://untrusted.example.invalid/");
  await assert.rejects(send(), failure("rejected", /重定向/));
  state.onToken = () => new Response("private-invalid-json");
  await assert.rejects(send(), failure("rejected", /Google/));
  state.onToken = () =>
    new Response(" ".repeat(65536) + JSON.stringify({ ...state.token, access_token: "private-access" }));
  await assert.rejects(send(), rejected);
  for (const code of ["EAI_AGAIN", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]) {
    state.onToken = problem(code);
    await assert.rejects(send(), failure("temporary", /授权服务/));
  }
  for (const status of [408, 429, 500, 502, 503, 504]) {
    state.onToken = () => response(status, "7");
    await assert.rejects(send(), failure("temporary", /授权服务/, 7000));
  }
  delete state.onToken;
  state.onIdentity = () => response(503, "4");
  await assert.rejects(send(), failure("temporary", /授权服务/, 4000));
  assert.equal(submitted, 0);
  assert.equal(state.sent.length, 0);
});

test("after Gmail submission only explicit 403 rate limits and 429 allow retry; 200 survives failed cleanup", async (t) => {
  const state = await channel(t);
  const { transport, sent } = state;
  for (const reason of ["rateLimitExceeded", "userRateLimitExceeded"]) {
    state.onSend = () => limit(reason, "6");
    await assert.rejects(transport.send(mail), failure("temporary", /403/, 6000));
  }
  state.onSend = () => response(429, "5");
  await assert.rejects(transport.send(mail), failure("temporary", /429/, 5000));
  state.onSend = () => limit("domainPolicy", "6");
  await assert.rejects(transport.send(mail), failure("rejected", /403/));
  for (const status of [400, 401, 403, 404, 413, 408, 500, 502, 503, 504, 202, 302]) {
    state.onSend = () => response(status, "5");
    const kind = status >= 400 && status < 500 && status !== 408 ? "rejected" : "unknown";
    await assert.rejects(
      transport.send(mail),
      failure(kind, status === 401 ? /setup/ : new RegExp(String(status))),
    );
  }
  state.onSend = () => {
    throw new TypeError("private-lost-acknowledgment");
  };
  await assert.rejects(transport.send(mail), failure("unknown", /结果未知/));
  state.onSend = () =>
    new Response(
      new ReadableStream({
        cancel() {
          throw new Error("private-cleanup");
        },
      }),
    );
  assert.deepEqual(await transport.send(mail), { copyFailed: false });
  assert.equal(sent.length, 18);
});

function delivery(t, state) {
  const logs = [];
  t.mock.method(process.stderr, "write", (line) => !!logs.push(line));
  const queue = new MailQueue(state.transport);
  t.after(() => {
    queue.close();
    assert.doesNotMatch(
      JSON.stringify([queue.status, logs]),
      /private-|example\.invalid|\.enc|Bearer|外部消息/,
    );
  });
  return queue;
}

test("real mail queue shares a Gmail cooldown and resumes after Retry-After", async (t) => {
  const state = await channel(t);
  const queue = delivery(t, state);
  const times = [];
  state.onSend = () => {
    times.push(performance.now());
    if (times.length === 1) return limit("userRateLimitExceeded", "2");
    return Response.json({ id: "private-sent" });
  };
  queue.enqueue(mail);
  await until(() => queue.status.waiting === 1, "Gmail backoff");
  queue.enqueue(mail);
  assert.equal(queue.status.waiting, 2);
  await queue.drain(6000);
  assert.equal(queue.status.accepted, 2);
  assert.equal(queue.status.retries, 1);
  assert.equal(times.length, 3);
  assert.ok(times.slice(1).every((time) => time - times[0] >= 1950));
});

test("a long Gmail HTTP date cooldown stops the backlog before any early retry", async (t) => {
  const state = await channel(t);
  const queue = delivery(t, state);
  const gate = Promise.withResolvers();
  state.onSend = async () => {
    await gate.promise;
    return response(429, new Date(Date.now() + 120000).toUTCString());
  };
  for (let i = 0; i < 5; i++) queue.enqueue(mail);
  await until(() => state.sent.length === 2, "two Gmail sends");
  gate.resolve();
  await until(() => !queue.status.pending, "Gmail queue exhausted");
  assert.equal(queue.enqueue(mail), false);
  assert.ok(queue.status.cooldownMs > 60_000);
  assert.equal(queue.status.retries, 0);
  assert.equal(queue.status.exhausted, 6);
  assert.equal(state.sent.length, 2);
});

test("queue retries a transient refresh once but never resends an ambiguous or rejected message", async (t) => {
  const state = await channel(t, { expiring: true });
  const queue = delivery(t, state);
  state.onToken = () => {
    delete state.onToken;
    return response(503);
  };
  state.onSend = () => response([503, 401, 408, 403][state.sent.length - 1]);
  queue.enqueue(mail);
  await until(() => queue.status.unknown === 1, "retry failed before submission, then 503");
  for (let i = 0; i < 3; i++) queue.enqueue(mail);
  await queue.drain(5000);
  assert.equal(queue.status.retries, 1);
  assert.equal(queue.status.unknown, 2);
  assert.equal(queue.status.rejected, 2);
  assert.equal(state.sent.length, 4);
});

function hold({ signal }) {
  return new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );
}

test("deadlines include the token body and distinguish authorization from uncertain Gmail delivery", async (t) => {
  const state = await channel(t, { expiring: true });
  const original = globalThis.setTimeout;
  const deadlines = [];
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 30_000 || ms === 60_000) {
      deadlines.push(ms);
      return original(fn, 15, ...args);
    }
    return original(fn, ms, ...args);
  });
  let cancelled = false;
  state.onToken = () =>
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    );
  await Promise.all([
    assert.rejects(state.transport.send(mail), failure("temporary", /授权服务/)),
    delay(40),
  ]);
  assert.equal(cancelled, true);
  assert.equal(state.sent.length, 0);
  delete state.onToken;
  state.onSend = hold;
  await Promise.all([assert.rejects(state.transport.send(mail), failure("unknown", /结果未知/)), delay(80)]);
  assert.deepEqual(deadlines, [30_000, 30_000, 60_000]);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].signal.aborted, true);
});

for (const stage of ["onToken", "onIdentity", "onSend"]) {
  test("Gmail close aborts " + stage + " and records only submitted requests as unknown", async (t) => {
    const state = await channel(t, { expiring: true });
    const queue = delivery(t, state);
    const signals = [];
    state[stage] = (options) => {
      signals.push(options.signal);
      return hold(options);
    };
    const submitted = stage === "onSend" ? 2 : 0;
    for (let i = 0; i < 3; i++) queue.enqueue(mail);
    await until(() => signals.length === (submitted || 1), "requests in " + stage);
    await queue.drain(1);
    queue.close();
    queue.close();
    await tick();
    assert.ok(signals.every((signal) => signal.aborted));
    assert.equal(state.sent.length, submitted);
    assert.equal(queue.status.unknown, submitted);
    assert.equal(queue.status.cancelled, 3 - submitted);
    assert.equal(queue.status.failed, 3);
    assert.equal(queue.status.pending, 0);
    assert.equal(queue.status.retries, 0);
  });
}
