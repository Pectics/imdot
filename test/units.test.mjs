import test from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../dist/config.js";
import { matches, groupData, privateData } from "../dist/snowluma/filters.js";
import { decodeMessage } from "../dist/snowluma/messages.js";
import { callbackUrl, isPublicAddress, signedHeaders, CallbackVerifier } from "../dist/events/webhook.js";
import { signingSecret, subscriptionId, parseSubscription } from "../dist/events/protocol.js";
import { key } from "./notifications.mjs";
import { group, incoming, peer, self } from "./snowluma.mjs";

test("SnowLuma message scope, typed segments, CQ escaping and literal keyword rules", () => {
  const event = incoming(-100, "明天 Q.A");
  const parsed = decodeMessage(event, self);
  assert.ok(groupData.safeParse(parsed.data).success);
  assert.ok(
    matches(
      { message_type: "group", group_id: group, user_id: peer, at_self: true, contains: "Q.A" },
      parsed,
    ),
  );
  assert.ok(!matches({ message_type: "group", contains: "QXA" }, parsed));
  assert.ok(!matches({ message_type: "group", group_id: group + 1 }, parsed));
  assert.ok(!matches({ message_type: "private" }, parsed));
  const direct = decodeMessage({ ...incoming(-1, "test", true), auto_reply: true }, self);
  assert.ok(privateData.safeParse(direct.data).success);
  assert.ok(matches({ message_type: "private", auto_reply: true }, direct));
  assert.ok(!matches({ message_type: "private", user_id: peer + 1 }, direct));
  const cq = decodeMessage(
    { ...event, message: "[CQ:at,qq=" + self + ",name=X]Hello [CQ:face,id=1]&amp;" },
    self,
  );
  assert.equal(cq.data.at_self, true);
  assert.equal(cq.data.text, "Hello &");
  for (const raw of ["[CQ:at,qq=all]", "&#91;CQ:at,qq=" + self + "&#93;", "[CQ:at,qq=" + self + "9]"]) {
    assert.equal(decodeMessage({ ...event, message: raw }, self).data.at_self, false);
  }
  for (const invalid of [
    { post_type: "message_sent" },
    { self_id: 666 },
    { message_id: 0 },
    { group_id: undefined },
    { user_id: self },
    { message: [{ type: "text" }] },
    { time: 1e15 },
  ]) {
    assert.equal(decodeMessage({ ...event, ...invalid }, self), undefined);
  }
  const large = decodeMessage(incoming(-1, "a".repeat(5000) + "end"), self);
  assert.equal(large.data.text.length, 2048);
  assert.equal(large.data.truncated, true);
  assert.ok(matches({ message_type: "group", contains: "end" }, large));
});

test("strict per-platform config, no accidental auth collisions or active notification for unpinned accounts", () => {
  const valid = { url: "wss://snowluma.example.invalid/ws", selfId: self };
  const config = (qq) => parseConfig({ version: 1, snowluma: qq });
  assert.deepEqual(config(valid).snowluma.writes, []);
  for (const extras of [
    { tokenEnv: "IMDOT_MCP_TOKEN" },
    { tokenEnv: "IMDOT_QQ", tokenFile: "/example" },
    { url: "ws://remote.invalid" },
    { url: "wss://user:pass@remote.invalid" },
    { url: "wss://remote.invalid/?access_token=X" },
    { writes: ["get_credentials"] },
    { writes: ["send_group_msg"], events: false, selfId: undefined },
    { events: true, selfId: undefined },
    { tokenFile: "relative" },
    { unrecognized: true },
  ])
    assert.throws(() => config({ ...valid, ...extras }), /配置有误/);
  assert.doesNotThrow(() => config({ url: "ws://127.0.0.1:3001", events: false }));
  assert.throws(() => parseConfig({ version: 1, mcp: { port: 99999 } }), /mcp.port/);
});

test("callback destinations block credentials, private and reserved IPv4/IPv6, mapped and alternative encodings", () => {
  for (const addr of [
    "0.0.0.0",
    "10.0.0.2",
    "127.0.0.1",
    "100.64.0.3",
    "169.254.169.254",
    "172.16.8.1",
    "192.168.23.1",
    "192.0.2.1",
    "198.18.0.1",
    "203.0.113.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::123",
    "fe80::1",
    "::ffff:127.0.0.1",
    "64:ff9b::7f00:1",
    "2001:db8::1",
    "2002:7f00:1::",
    "3fff::1",
    "ff02::1",
  ]) {
    assert.equal(isPublicAddress(addr), false, addr);
  }
  for (const addr of ["93.184.216.34", "2606:4700:4700::1111"]) assert.equal(isPublicAddress(addr), true);
  for (const url of [
    "https://localhost/",
    "http://example.com/",
    "https://user:pass@example.com/",
    "https://example.com/#x",
    "https://127.1/",
    "https://2130706433/",
    "https://[::ffff:7f00:1]/",
    "https://meta.internal/",
  ])
    assert.throws(() => callbackUrl(url), { code: -32015 });
  assert.throws(() => callbackUrl("https://sub.allowed.invalid/", ["allowed.invalid"]), { code: -32015 });
  assert.equal(callbackUrl("https://allowed.invalid/", ["allowed.invalid"]).hostname, "allowed.invalid");
});

test("deterministic subscription IDs, TTL caps, strict signing secret, rotation and challenge cache", async () => {
  const url = "https://example.invalid/callback";
  const args = { message_type: "private", user_id: peer, contains: "one" };
  assert.equal(
    subscriptionId(self, url, args),
    subscriptionId(self, url, { contains: "one", user_id: peer, message_type: "private" }),
  );
  assert.notEqual(subscriptionId(self, url, args), subscriptionId(self + 1, url, args));
  for (const n of [1, 23, 24, 32, 64, 65]) {
    assert.equal(
      signingSecret.safeParse("whsec_" + Buffer.alloc(n, 1).toString("base64")).success,
      n >= 24 && n <= 64,
    );
  }
  const request = {
    name: "snowluma.private_message",
    arguments: {},
    delivery: { mode: "webhook", url, secret: key(2) },
  };
  assert.equal(parseSubscription({ ...request, ttlMs: null }).ttlMs, 86400000);
  assert.equal(parseSubscription({ ...request, ttlMs: 1_000_000_000 }).ttlMs, 7 * 86400000);
  assert.equal(parseSubscription({ ...request, maxAgeMs: 0, cursor: "no-log" }).truncated, true);
  assert.equal(parseSubscription({ ...request, maxAgeMs: 500 }).truncated, false);
  for (const maxAgeMs of [-1, 0.1, "1"]) {
    assert.throws(() => parseSubscription({ ...request, maxAgeMs }), { code: -32602 });
  }
  const cancel = { name: request.name, delivery: { url } };
  assert.deepEqual(
    parseSubscription(cancel, true),
    parseSubscription({ ...cancel, delivery: { url, mode: "webhook" } }, true),
  );
  assert.throws(() => parseSubscription(cancel), { code: -32602 });
  assert.throws(() => parseSubscription(request, true), { code: -32602 });
  assert.throws(() => parseSubscription({ ...cancel, delivery: { url, mode: "poll" } }, true), {
    code: -32602,
  });
  const row = { id: "sub", url, secret: key(1), previous: { secret: key(2), until: 3000 } };
  assert.equal(signedHeaders(row, "evt", "{}", 2000)["webhook-signature"].split(" ").length, 2);
  assert.equal(signedHeaders(row, "evt", "{}", 3000)["webhook-signature"].split(" ").length, 1);
  let verified = 0;
  const verifier = new CallbackVerifier(async (_, _id, payload) => {
    verified++;
    return { status: 200, body: JSON.stringify({ challenge: JSON.parse(payload).challenge }) };
  });
  await Promise.all([verifier.verify(self, row), verifier.verify(self, row), verifier.verify(self + 1, row)]);
  assert.equal(verified, 2);
  verifier.prune(Date.now() + 301_000);
  await verifier.verify(self, row);
  assert.equal(verified, 3);
});

test("malformed mentions are never coerced to identities, and Unicode previews remain intact", () => {
  const event = incoming(-900, "valid");
  for (const qq of [null, [self], { toString: "non-callable" }, { valueOf: null }, false]) {
    const value = decodeMessage({ ...event, message: [{ type: "at", data: { qq } }] }, self);
    assert.equal(value.data.at_self, false);
  }
  const numeric = decodeMessage({ ...event, message: [{ type: "at", data: { qq: self } }] }, self);
  assert.equal(numeric.data.at_self, true);
  const large = decodeMessage(incoming(-901, "x".repeat(2047) + "🌍"), self);
  assert.equal(large.data.text, "x".repeat(2047));
  assert.equal(large.data.truncated, true);
});
