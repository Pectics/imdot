// Isolated CLI/HTTP exercise with synthetic IM, TLS and private SQLite files.
// No production address, account, subscription or config can be supplied.
import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../test/notification-server.mjs";
import { post, until } from "../test/support.mjs";
import { items } from "../test/notification-fixture.mjs";
import { group, incoming } from "../test/snowluma.mjs";
import { verifySigned, key } from "../test/notifications.mjs";

test(
  "16 concurrent HTTP listens per wave, mixed ACK, immediate bursts, forced restart",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const first = await f.start();
    const { hook, id } = await f.listen();
    const routes = Array.from({ length: 16 }, (_, index) => "snowluma:group:" + (group + index));
    const listen = async (args) => {
      const { body } = await post(f.port, "tools/call", { name: "imdot_listen", arguments: args });
      assert.ok(!body.result.isError);
      return body.result.structuredContent;
    };
    const all = new Set(),
      outstanding = new Map(),
      expectedNative = new Set();
    for (let wave = 0; wave < 8; wave++) {
      const waits = routes.map((conversation_id) => listen({ conversation_id }));
      await until(
        async () => (await f.status()).notifications.listen.waiting === 16,
        "all listeners registered",
        10000,
      );
      for (let i = 0; i < 16; i++) {
        const msg = -(wave * 32 + i * 2 + 1);
        const emit = (n) => f.snow.send({ ...incoming(n, "bulk" + n), group_id: group + i });
        emit(msg);
        emit(msg - 1);
        expectedNative.add(msg - 1);
      }
      const events = await Promise.all(waits);
      await Promise.all(
        events.map(async (hit, i) => {
          assert.equal(hit.conversation_id, routes[i]);
          assert.equal(hit.message_id, -(wave * 32 + i * 2 + 1));
          assert.ok(!all.has(hit.event_id));
          all.add(hit.event_id);
          if (i === wave) {
            outstanding.set(hit.event_id, hit.message_id);
            return;
          }
          const { conversation_id, receipt } = hit;
          const confirmation = await listen({ conversation_id, ack: receipt, timeout_seconds: 0 });
          assert.equal(confirmation.status, "acked");
          assert.equal(confirmation.event_id, hit.event_id);
        }),
      );
    }
    await until(
      async () => (await f.status()).notifications.delivery.accepted === 128,
      "unleased burst delivery",
      10000,
    );
    const status = (await f.status()).notifications.listen;
    assert.equal(status.held, 8);
    assert.equal(status.acked, 120);
    assert.deepEqual(new Set(hook.events.map((r) => items(r.body.data)[0].message_id)), expectedNative);
    // The fixture owns this child process and its private temporary directory.
    assert.ok(first.proc.kill("SIGKILL"));
    await first.done;
    const second = await f.start();
    await until(
      async () => (await f.status()).notifications.listen.pending === 0,
      "recover pending leases",
      10000,
    );
    const actual = new Map(
      hook.events.slice(128).map((r) => [r.body.eventId, items(r.body.data)[0].message_id]),
    );
    assert.deepEqual(actual, outstanding);
    assert.equal(hook.events.length, 136);
    for (const r of hook.events) verifySigned(r, id, key(7));
    t.diagnostic(
      JSON.stringify({
        before: status,
        after: (await f.status()).notifications.listen,
        webhooks: hook.events.length,
      }),
    );
    assert.equal((await second.stop()).code, 0);
  },
);
