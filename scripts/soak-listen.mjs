// Synthetic WS, MCP, signed TLS and SQLite. Never reads a live configuration.
import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../test/notification-server.mjs";
import { post, until } from "../test/support.mjs";
import { items } from "../test/notification-fixture.mjs";
import { group, incoming } from "../test/snowluma.mjs";
import { verifySigned, key } from "../test/notifications.mjs";

test(
  "16 concurrent chats, ACK and resume or exit, forced restart with 168 unconfirmed items",
  { timeout: 90000 },
  async (t) => {
    const f = await fixture(t);
    const first = await f.start();
    const { hook, id } = await f.listen();
    const routes = Array.from({ length: 16 }, (_, i) => "snowluma:group:" + (group + i));
    const listen = async (args) => {
      const { body } = await post(f.port, "tools/call", { name: "imdot_listen", arguments: args });
      assert.ok(!body.result.isError);
      return body.result.structuredContent;
    };
    const callbackItems = () => hook.events.flatMap((e) => items(e.body.data));
    const native = [],
      recovered = [],
      acked = [];
    const outstanding = new Map();
    let serial = 0;
    for (let wave = 0; wave < 8; wave++) {
      const waits = routes.map((conversation_id) => listen({ conversation_id }));
      await until(async () => (await f.status()).notifications.listen.waiting === 16, "registered", 10000);
      const bursts = routes.map((_, i) => {
        const messages = [];
        const count = wave === 7 && i < 8 ? 21 : 3;
        for (let j = 0; j < count; j++) {
          const n = --serial;
          messages.push(n);
          f.snow.send({ ...incoming(n, "bulk" + n), group_id: group + i });
        }
        return messages;
      });
      const hits = await Promise.all(waits);
      await until(
        async () => (await f.status()).notifications.listen.buffered === bursts.flat().length - 16,
        "buffered",
        20000,
      );
      await Promise.all(
        hits.map(async (hit, i) => {
          const conversation_id = routes[i];
          assert.equal(hit.conversation_id, conversation_id);
          const [first, ...tail] = bursts[i];
          assert.deepEqual(
            hit.items.map((v) => v.message_id),
            [first],
          );
          if (wave === 7 && i < 8) {
            outstanding.set(first, hit.event_id);
            recovered.push(first, ...tail);
            return;
          }
          acked.push(first);
          if (i % 2 === 0) {
            const next = await listen({ conversation_id, ack: hit.receipt });
            assert.equal(next.acknowledged.event_id, hit.event_id);
            assert.deepEqual(
              next.items.map((v) => v.message_id),
              tail,
            );
            acked.push(...tail);
            hit = next;
          } else native.push(...tail);
          const result = await listen({ conversation_id, ack: hit.receipt, timeout_seconds: 0 });
          assert.equal(result.status, "acked");
          assert.equal(result.event_id, hit.event_id);
        }),
      );
    }
    await until(
      async () =>
        callbackItems().length === native.length && !(await f.status()).notifications.delivery.pending,
      "exit tails",
      10000,
    );
    const before = (await f.status()).notifications.listen;
    assert.equal(before.held, 8);
    assert.equal(before.buffered, 160);
    assert.equal(before.acked, acked.length);
    assert.deepEqual(new Set(callbackItems().map((v) => v.message_id)), new Set(native));
    // The fixture owns this child process and its temporary data directory.
    assert.ok(first.proc.kill("SIGKILL"));
    await first.done;
    const second = await f.start();
    await until(async () => !(await f.status()).notifications.listen.pending, "recover", 15000);
    const after = (await f.status()).notifications.listen;
    assert.equal(after.recovered, recovered.length);
    const restored = callbackItems().slice(native.length);
    assert.deepEqual(
      restored.map((v) => v.message_id),
      recovered,
    );
    for (const row of restored)
      if (outstanding.has(row.message_id)) assert.equal(row.event_id, outstanding.get(row.message_id));
    assert.equal(new Set(callbackItems().map((v) => v.event_id)).size, native.length + recovered.length);
    assert.equal(new Set([...acked, ...callbackItems().map((v) => v.message_id)]).size, -serial);
    for (const r of hook.events) verifySigned(r, id, key(7));
    assert.equal((await second.stop()).code, 0);
    t.diagnostic(JSON.stringify({ arrivals: -serial, before, after, webhooks: hook.events.length }));
  },
);
