import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { configFile, until } from "./support.mjs";
import { snowFixture, peer, daemonReady } from "./snowluma.mjs";
import { loadConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { WriteGuard } from "../dist/idempotency.js";

const message = "sensitive-message-not-on-disk";
const idempotency_key = "synthetic-same-intent";
const send = (ctx, key = idempotency_key) =>
  rpc(ctx, "tools/call", {
    name: "snowluma_send_private_msg",
    arguments: { user_id: peer, message, idempotency_key: key },
  });

test("a daemon killed after submission and before receipt cannot repeat a keyed write", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, {
    version: 1,
    snowluma: { ...snow.config, events: false, writes: ["send_private_msg"] },
  });
  const ctx = loadConfig(file);
  const first = await daemonReady(t, file);
  let attempts = 0;
  snow.respond = ({ action }, reply) => {
    assert.equal(action, "send_private_msg");
    if (++attempts > 1) reply({ message_id: -890 });
  };
  const attempt = assert.rejects(send(ctx), /未知/);
  await until(() => attempts === 1, "write reaches upstream");
  first.proc.kill("SIGKILL");
  await Promise.all([first.done, attempt]);
  const next = await daemonReady(t, file);
  await assert.rejects(send(ctx), /未重发/);
  assert.equal(attempts, 1);
  assert.equal((await send(ctx, "separate-key")).data.message_id, -890);
  await next.stop();
  assert.equal(attempts, 2);
  const dbFile = join(ctx.dir, "writes.sqlite");
  assert.equal(statSync(dbFile).mode & 0o777, 0o600);
  const bytes = readFileSync(dbFile);
  for (const field of [message, idempotency_key, "send_private_msg", "separate-key", "message_id", "user_id"])
    assert.equal(bytes.includes(field), false);
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const records = db.prepare("select * from intents").all();
  assert.equal(records.length, 2);
  assert.deepEqual(Object.keys(records[0]), ["id", "expires"]);
  db.close();
});

test("reservations expire, isolate owners and platforms and do not confuse receipt loss with rejection", (t) => {
  const file = configFile(t, { version: 1 });
  const ctx = loadConfig(file);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const guard = new WriteGuard(ctx);
  t.after(() => guard.close());
  const reserve = guard.forAccount("snowluma", peer);
  reserve(idempotency_key, now + 900000);
  guard.forAccount("telegram", peer)(idempotency_key, now + 900000);
  guard.forAccount("snowluma", peer + 1)(idempotency_key, now + 900000);
  now += 899999;
  assert.throws(() => reserve(idempotency_key, now + 900000), /未重发/);
  now++;
  reserve(idempotency_key, now + 900000);
});

test("if the private marker cannot be committed, the keyed operation never reaches the platform", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, { version: 1, snowluma: { ...snow.config, writes: ["send_private_msg"] } });
  const ctx = loadConfig(file);
  await daemonReady(t, file);
  const marker = join(ctx.dir, "writes.sqlite");
  writeFileSync(marker, "not-sqlite", { mode: 0o600 });
  await assert.rejects(send(ctx), /无法保存防重标记/);
  assert.equal(
    snow.calls.some((x) => x.action === "send_private_msg"),
    false,
  );
  assert.equal(readFileSync(marker, "utf8"), "not-sqlite");
});
