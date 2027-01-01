import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Grants } from "../dist/oauth/store.js";
import { chatId } from "./telegram-fixture.mjs";
import { fixture } from "./notification-server.mjs";
import { items } from "./notification-fixture.mjs";
import { key, verifySigned, webhook } from "./notifications.mjs";
import { group, peer, incoming } from "./snowluma.mjs";
import { connect, headers, post, until } from "./support.mjs";

const groupId = "snowluma:group:" + group;
const dmId = "snowluma:dm:" + peer;
const listen = (conversation_id = groupId, args = {}) => ({
  name: "imdot_listen",
  arguments: { conversation_id, ...args },
});
const ack = ({ conversation_id, receipt }) => listen(conversation_id, { ack: receipt, timeout_seconds: 0 });
const pending = (f, count = 1) =>
  until(async () => (await f.status()).notifications.listen.waiting === count, "pending waits: " + count);
const call = async (client, params) => {
  const result = await client.callTool(params);
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent;
};

async function modern(t, f) {
  const client = new Client(
    { name: "conversation", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + f.port + "/mcp"), {
      requestInit: { headers },
    }),
  );
  assert.equal(client.getProtocolEra(), "modern");
  return client;
}

test("HTTP MCP: quiet listen ends normally without subscription changes or renewal", async (t) => {
  const f = await fixture(t);
  await f.start();
  await f.listen();
  const timeout_seconds = Number(process.env.IMDOT_TEST_WAIT_SECONDS ?? 1);
  const client = await modern(t, f);
  await client.listTools();
  const start = new Date().toISOString();
  const result = await client.callTool(listen(groupId, { timeout_seconds }), {
    timeout: (timeout_seconds + 10) * 1000,
  });
  const end = new Date().toISOString();
  const data = result.structuredContent;
  t.diagnostic(JSON.stringify({ start, end, data }));
  assert.equal(data.status, "timeout");
  assert.equal(data.conversation_id, groupId);
  assert.ok(data.elapsed_ms >= timeout_seconds * 1000 - 3);
  assert.ok(Date.parse(data.ended_at) >= Date.parse(data.started_at));
  assert.equal(data.receipt, undefined);
  const { notifications: n, calls } = await f.status();
  assert.equal(n.listen.waiting, 0);
  assert.equal(n.listen.pending, 0);
  assert.equal(n.delivery.subscriptions, 1);
  assert.equal(calls.pending, 0);
});

test("MCP: first native wake, independent live routes, buffered ACK and subsequent listen", async (t) => {
  const f = await fixture(t, { owner: true, events: true });
  const service = await f.start();
  const client = await modern(t, f);
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes("imdot_listen"));
  assert.ok(!names.includes("imdot_ack"));
  assert.ok(!names.includes("imdot_experiment_wait_qq"));
  assert.equal((await client.callTool(listen())).isError, true);
  const { hook, id } = await f.listen();
  const task = await webhook(t, f.cert.tls);
  const native = (
    await post(f.port, "events/subscribe", {
      name: "snowluma.group_message",
      arguments: { group_id: group },
      delivery: { mode: "webhook", url: task.url, secret: key(4) },
    })
  ).body.result;
  f.snow.send(incoming(-700, "first"));
  await until(() => hook.events.length === 1, "initial native wake");
  const chat = hook.events[0].body.data.groups[0].chats[0];
  assert.equal(chat.conversation_id, groupId);
  assert.equal(chat.subscription_id, id);
  assert.equal(chat.items[0].event_id, hook.events[0].body.eventId);
  const wait = call(client, listen(chat.conversation_id));
  await pending(f);
  assert.equal((await client.callTool(listen())).isError, true);
  const settings = await call(client, { name: "imdot_get_notification_settings", arguments: {} });
  assert.deepEqual(settings.overrides, []);
  f.snow.send(incoming(-701, "other chat", true));
  await until(() => hook.events.length === 2, "other conversation stays native");
  await pending(f);
  f.snow.send(incoming(-702, "continuation"));
  f.snow.send(incoming(-703, "burst part one"));
  f.snow.send(incoming(-704, "burst part two"));
  const hit = await wait;
  assert.equal(hit.status, "event");
  assert.equal(hit.message_id, -702);
  assert.equal(hit.preview, "continuation");
  assert.match(hit.receipt, /^rcpt_/);
  assert.notEqual(hit.event_id, chat.items[0].event_id);
  await until(async () => {
    const s = await f.status();
    return (
      s.mandatory.accepted === 4 &&
      s.events.accepted === 4 &&
      s.notifications.delivery.accepted === 2 &&
      s.notifications.listen.buffered === 2
    );
  }, "independent mail and native task");
  assert.equal(f.mail.mails.length, 4);
  assert.deepEqual(
    hook.events.map((e) => items(e.body.data)[0].message_id),
    [-700, -701],
  );
  verifySigned(
    task.events.find((e) => e.body.data.message_id === -702),
    native.id,
    key(4),
  );
  const stdio = await connect(t, f.file);
  const second = await call(stdio, listen(groupId, { ack: hit.receipt, ack_timeout_seconds: 12 }));
  assert.deepEqual(
    second.items.map((v) => v.message_id),
    [-703, -704],
  );
  assert.equal(second.has_more, false);
  assert.ok(Math.abs(Date.parse(second.ack_deadline) - Date.parse(second.ended_at) - 12000) < 500);
  assert.deepEqual(second.acknowledged, {
    status: "acked",
    event_id: hit.event_id,
    conversation_id: groupId,
  });
  assert.deepEqual(await call(client, ack(hit)), second.acknowledged);
  assert.equal((await client.callTool(ack({ ...second, conversation_id: dmId }))).isError, true);
  assert.equal((await client.callTool(listen(groupId, { timeout_seconds: 0 }))).isError, true);
  const done = await call(client, ack(second));
  assert.equal(done.event_id, second.event_id);
  assert.equal(done.status, "acked");
  assert.deepEqual(await call(stdio, ack(second)), done);
  const status = await f.status();
  assert.equal(status.notifications.listen.waiting, 0);
  assert.equal(status.notifications.listen.timeouts, 0);
  assert.equal(status.notifications.listen.pending, 0);
  assert.equal(status.notifications.listen.acked, 3);
  assert.doesNotMatch(JSON.stringify([status, service.capture]), /continuation|rcpt_|snowluma:group:/);
  assert.equal((await service.stop()).code, 0);
  assert.equal(hook.events.length, 2);
});

test("HTTP abort frees its slot; daemon shutdown interrupts a wait and drains a different unacked result", async (t) => {
  const f = await fixture(t);
  const service = await f.start();
  const { hook } = await f.listen();
  const abort = new AbortController();
  const waiting = post(f.port, "tools/call", listen(), { signal: abort.signal });
  await pending(f);
  abort.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  await pending(f, 0);
  const stdio = await connect(t, f.file);
  const cancellation = new AbortController();
  const request = stdio.callTool(listen(), undefined, { signal: cancellation.signal });
  await pending(f);
  cancellation.abort();
  await assert.rejects(request);
  await pending(f, 0);
  const other = post(f.port, "tools/call", listen(dmId));
  const again = post(f.port, "tools/call", listen());
  await pending(f, 2);
  f.snow.send(incoming(-705, "only this one"));
  const data = (await again).body.result.structuredContent;
  assert.equal(data.message_id, -705);
  await pending(f);
  const stop = service.stop();
  assert.equal((await other).body.result.isError, true);
  assert.equal((await stop).code, 0);
  assert.equal(hook.events.length, 1);
  assert.equal(hook.events[0].body.eventId, data.event_id);
  assert.equal(items(hook.events[0].body.data)[0].event_id, data.event_id);
});

test("OAuth MCP: separate grants, revocation, no preview leak, crash restores only unconfirmed events", async (t) => {
  const f = await fixture(t, { oauth: true, includeText: false });
  const grants = new Grants(f.ctx);
  t.after(() => grants.close());
  function issue() {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const token = grants.exchange(grants.approve(grants.pair(), challenge), verifier).access_token;
    return { headers: { ...headers, Authorization: "Bearer " + token } };
  }
  const left = issue(),
    right = issue();
  const first = await f.start();
  const a = await f.listen(left);
  const invoke = async (auth, params) => (await post(f.port, "tools/call", params, auth)).body.result;
  assert.equal((await invoke(right, listen())).isError, true);
  const b = await f.listen(right);
  async function receive(message_id) {
    const waiting = invoke(left, listen(dmId));
    await pending(f);
    f.snow.send(incoming(message_id, "forbidden-preview", true));
    const result = await waiting;
    assert.doesNotMatch(JSON.stringify(result), /forbidden-preview|local-only/);
    assert.equal(result.structuredContent.message_id, message_id);
    return result.structuredContent;
  }
  const one = await receive(-710);
  const waiting = invoke(left, listen(groupId));
  await pending(f);
  f.snow.send(incoming(-711, "forbidden-preview"));
  const two = (await waiting).structuredContent;
  f.snow.send(incoming(-713, "buffered", true));
  await until(
    () => b.hook.events.flatMap((e) => items(e.body.data)).length === 3,
    "other grant receives all",
  );
  assert.equal(a.hook.events.length, 0);
  assert.equal(items(b.hook.events[0].body.data)[0].event_id, one.event_id);
  assert.equal((await invoke(right, ack(one))).isError, true);
  assert.equal((await invoke(left, ack(two))).structuredContent.status, "acked");
  const path = join(f.ctx.dir, "listen.sqlite");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(path, "latin1"), /forbidden-preview|local-only|rcpt_|secret-url|whsec_/);
  assert.ok(first.proc.kill("SIGKILL"));
  await first.done;
  const restarted = await f.start();
  await until(() => a.hook.events.length === 1, "recover prior gap");
  assert.equal(items(a.hook.events[0].body.data)[0].event_id, one.event_id);
  assert.deepEqual(
    items(a.hook.events[0].body.data).map((i) => i.message_id),
    [-710, -713],
  );
  verifySigned(a.hook.events[0], a.id, key(7));
  assert.equal((await invoke(left, ack(one))).structuredContent.status, "expired");
  assert.equal((await invoke(left, ack(two))).structuredContent.status, "acked");
  const next = invoke(left, listen(dmId));
  await pending(f);
  grants.revoke(left.headers.Authorization.slice(7));
  f.snow.send(incoming(-712, "forbidden-preview", true));
  assert.equal((await next).isError, true);
  await until(
    () => b.hook.events.flatMap((e) => items(e.body.data)).length === 4,
    "independent grant after revocation",
  );
  assert.equal((await restarted.stop()).code, 0);
  assert.equal(a.hook.events.length, 1);
});

test("Telegram polling batch reaches the exact topic through MCP, preserving every unleased arrival", async (t) => {
  const f = await fixture(t, { bot: true });
  const queue = join(dirname(f.file), "updates.json");
  writeFileSync(queue, "[]");
  const service = await f.start({ IMDOT_TEST_TELEGRAM_QUEUE: queue });
  const { hook, id } = await f.listen();
  const client = await connect(t, f.file, f.port);
  const update = (uid, topic) => ({
    update_id: uid,
    message: {
      message_id: uid,
      chat: { type: "supergroup", id: chatId },
      message_thread_id: topic,
      date: 1770000000,
      from: { id: peer },
      text: "topic-" + uid,
    },
  });
  const send = (batch) => {
    writeFileSync(queue + ".tmp", JSON.stringify(batch));
    renameSync(queue + ".tmp", queue);
  };
  send([update(1, 11)]);
  await until(() => hook.events.length === 1, "first topic");
  const chat = hook.events[0].body.data.groups[0].chats[0];
  assert.equal(chat.conversation_id, "telegram:group:" + chatId + ":thread:11");
  const waiter = call(client, listen(chat.conversation_id, { ack_timeout_seconds: 3 }));
  await pending(f);
  send([update(1, 11), update(4, 11), update(2, 12), update(3, 11), update(3, 11)]);
  const result = await waiter;
  assert.equal(result.message_id, 3);
  assert.equal(result.preview, "topic-3");
  assert.equal(result.update_id, 3);
  const received = () => hook.events.flatMap((e) => items(e.body.data).map((i) => i.update_id)).sort();
  await until(() => received().length === 2, "other topic");
  assert.deepEqual(received(), [1, 2]);
  assert.equal((await f.status()).notifications.listen.buffered, 1);
  if (process.env.IMDOT_TEST_LEASE_EXPIRY === "1") {
    await until(() => received().length === 4, "ACK lease expires", 6000);
    const observed = new Date().toISOString();
    t.diagnostic(
      JSON.stringify({
        started_at: result.started_at,
        ended_at: result.ended_at,
        deadline: result.ack_deadline,
        observed,
      }),
    );
    assert.ok(Date.parse(observed) >= Date.parse(result.ack_deadline));
    assert.equal((await call(client, ack(result))).status, "expired");
  }
  assert.equal((await service.stop()).code, 0);
  assert.deepEqual(received(), [1, 2, 3, 4]);
  const fallback = hook.events.find((e) => items(e.body.data)[0].update_id === 3);
  verifySigned(fallback, id, key(7));
  assert.deepEqual(
    items(fallback.body.data).map((i) => i.update_id),
    [3, 4],
  );
  assert.equal(items(fallback.body.data)[0].event_id, result.event_id);
  assert.doesNotMatch(fallback.raw, /rcpt_/);
});
