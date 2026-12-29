import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateWebhookSecret, verifyWebhookRequest } from "@modelcontextprotocol/client/ext/events";
import { McpEvents } from "../dist/events/service.js";
import { signedHeaders } from "../dist/events/webhook.js";
import { verifySigned } from "./notifications.mjs";

const name = "snowluma.private_message";
const url = "https://callback.imdot.test/events";
const text = '离线验证 "webhook" 👋';
const data = {
  self_id: 10203,
  user_id: 34567,
  message_id: -42,
  segment_types: ["text"],
  auto_reply: false,
  text,
  truncated: false,
};

async function deliver(t, initial, current = initial) {
  const dir = mkdtempSync(join(tmpdir(), "imdot-modern-webhook-"));
  const received = [];
  const pending = new Set();
  const bound = new Map();
  const secrets = {
    pending: () => pending,
    forSubscription: (id) => bound.get(id),
  };

  // Replace the network hop only. Verify the original bytes before parsing the fixture's copy.
  async function post(row, id, raw) {
    const request = new Request(row.url, { method: "POST", headers: signedHeaders(row, id, raw), body: raw });
    const verified = await verifyWebhookRequest(request.clone(), secrets);
    const headers = Object.fromEntries(request.headers);
    received.push({ request, verified, raw, body: JSON.parse(raw), headers });
    if (verified.kind === "event") return { status: 204, body: "" };
    return { status: verified.response.status, body: await verified.response.text() };
  }

  const service = new McpEvents(dir, { events: true, selfId: data.self_id }, () => true, post);
  t.after(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function subscribe(secret) {
    pending.add(secret);
    const { id } = await service.change({ name, delivery: { mode: "webhook", url, secret } }, false);
    pending.delete(secret);
    bound.set(id, [secret]);
    return id;
  }
  const id = await subscribe(initial);
  if (current !== initial) assert.equal(await subscribe(current), id);

  const timestamp = new Date().toISOString();
  service.dispatch({ timestamp, text, data });
  await service.drain(5000);
  assert.equal(received.length, 2);
  const [challenge, delivery] = received;
  assert.equal(challenge.verified.kind, "verification");
  assert.equal(challenge.verified.subscriptionId, id);
  assert.equal(challenge.verified.secret, initial);
  assert.equal(challenge.body.type, "verification");
  assert.ok(challenge.body.challenge);
  verifySigned(challenge, id, initial);

  const eventId = delivery.headers["webhook-id"];
  assert.match(eventId, /^evt_/);
  assert.equal(delivery.headers["content-length"], String(Buffer.byteLength(delivery.raw)));
  assert.deepEqual(delivery.verified, {
    kind: "event",
    subscriptionId: id,
    webhookId: eventId,
    event: { eventId, name, timestamp, data, cursor: null },
  });
  assert.equal(service.status.accepted, 1);
  return { id, secrets, challenge, delivery };
}

function boundSecrets(id, ...keys) {
  return {
    pending: () => [],
    forSubscription: (subscriptionId) => (subscriptionId === id ? keys : undefined),
  };
}

async function rejected(request, keys, status) {
  const result = await verifyWebhookRequest(request, keys);
  assert.equal(result.kind, "rejected");
  assert.equal(result.response.status, status);
}

test("官方 Events 客户端验证 imdot 挑战和事件，拒绝错误密钥、未绑定订阅和篡改的正文", async (t) => {
  const secret = generateWebhookSecret();
  const { id, secrets, challenge, delivery } = await deliver(t, secret);
  verifySigned(delivery, id, secret);

  const pending = (key) => ({ pending: () => [key], forSubscription: () => undefined });
  await rejected(challenge.request, pending(generateWebhookSecret()), 401);
  await rejected(delivery.request.clone(), pending(secret), 503);
  const wrongSignature = delivery.request.clone();
  wrongSignature.headers.set("webhook-signature", challenge.headers["webhook-signature"]);
  await rejected(wrongSignature, secrets, 401);
  const tampered = new Request(delivery.request, { body: delivery.raw.replace("webhook", "WEBHOOK") });
  await rejected(tampered, secrets, 401);
});

test("轮换前已签发的在途事件仍需要接收端保留旧密钥", async (t) => {
  const previous = generateWebhookSecret();
  const current = generateWebhookSecret();
  const { id, delivery } = await deliver(t, previous);
  await rejected(delivery.request.clone(), boundSecrets(id, current), 401);
  const verified = await verifyWebhookRequest(delivery.request, boundSecrets(id, current, previous));
  assert.deepEqual(verified, delivery.verified);
});

test("密钥轮换期间官方 Events 客户端可分别用新旧密钥验证同一次投递", async (t) => {
  const previous = generateWebhookSecret();
  const current = generateWebhookSecret();
  const { id, delivery } = await deliver(t, previous, current);
  verifySigned(delivery, id, current, previous);
  const verified = await verifyWebhookRequest(delivery.request, boundSecrets(id, previous));
  assert.deepEqual(verified, delivery.verified);
});
