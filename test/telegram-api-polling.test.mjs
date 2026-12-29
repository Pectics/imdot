import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { telegramSchema } from "../dist/telegram/config.js";
import { TelegramConnection } from "../dist/telegram/connection.js";
import { until } from "./support.mjs";
import { botId, context, fixture, ok, token } from "./telegram-fixture.mjs";

function setup(t) {
  const { ctx, config } = context(t);
  const state = fixture(t);
  const logs = [];
  t.mock.method(process.stderr, "write", (data) => {
    logs.push(String(data));
    return true;
  });
  const create = (onUpdate = assert.fail, id = botId) => {
    const cfg = telegramSchema.parse({ ...config, botId: id, polling: true });
    const connection = new TelegramConnection(cfg, onUpdate, ctx);
    t.after(() => connection.close());
    return connection;
  };
  const polls = () => state.calls.filter((c) => c.method === "getUpdates").map((c) => c.params);
  const file = join(ctx.dir, "telegram-offset-" + botId + ".json");
  const row = () => JSON.parse(readFileSync(file, "utf8"));
  return { state, logs, create, polls, file, row, dir: ctx.dir };
}

test("Telegram verify and start detect webhook conflicts without taking over or acknowledging pending updates", async (t) => {
  const { state, logs, create, dir } = setup(t);
  const connection = create();
  await connection.verify();
  assert.deepEqual(
    state.calls.map((c) => c.method),
    ["getMe", "getWebhookInfo"],
  );
  state.webhook = "https://private-detail.invalid/secret/" + token;
  await assert.rejects(connection.verify(), /webhook/);
  connection.start();
  await until(() => connection.status.problem, "webhook conflict");
  assert.equal(connection.online, false);
  assert.ok(state.calls.every((c) => ["getMe", "getWebhookInfo"].includes(c.method)));
  assert.equal(existsSync(dir), false);
  assert.match(logs.join(""), /webhook/);
  for (const detail of [token, "private-detail", "secret/"]) {
    assert.equal(logs.join("").includes(detail), false);
    assert.equal(JSON.stringify(connection.status).includes(detail), false);
  }
  connection.close();
  state.respond = (method) => (method === "getWebhookInfo" ? ok({}) : undefined);
  await assert.rejects(create().verify(), /webhook/);
  state.bot.id++;
  const mismatch = create();
  const before = state.calls.length;
  mismatch.start();
  await until(() => mismatch.status.problem, "bot mismatch");
  assert.match(mismatch.status.problem, /botId/);
  assert.deepEqual(
    state.calls.slice(before).map((c) => c.method),
    ["getMe"],
  );
});

test("Telegram preserves the native backlog, checkpoints privately after dispatch, and resumes per bot without replay", async (t) => {
  const { state, create, polls, dir, file, row } = setup(t);
  const seen = [];
  const first = { update_id: 76, message: { text: "not-a-local-archive" } };
  const other = { update_id: 78, callback_query: { data: "opaque", native: [1, 2] } };
  state.updates = [other, first, first];
  const connection = create((update) => seen.push(update));
  connection.start();
  connection.start();
  await until(() => polls().length >= 2, "checkpointed second poll");
  connection.close();
  assert.deepEqual(seen, [first, other]);
  assert.deepEqual(
    state.calls.slice(0, 3).map((c) => c.method),
    ["getMe", "getWebhookInfo", "getUpdates"],
  );
  assert.ok(polls()[0].timeout > 0);
  assert.equal(polls()[0].offset, undefined);
  assert.equal(polls()[1].offset, 79);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), [file.split("/").at(-1)]);
  assert.deepEqual(row(), { botId, offset: 79, savedAt: row().savedAt });
  assert.equal(readFileSync(file, "utf8").includes(token), false);
  state.calls.length = 0;
  state.updates.push({ update_id: 79, future_kind: { x: true } });
  const restarted = create((update) => seen.push(update));
  restarted.start();
  await until(() => polls().length >= 2, "resumed poll");
  restarted.close();
  assert.equal(polls()[0].offset, 79);
  assert.equal(polls()[1].offset, 80);
  assert.equal(row().offset, 80);
  assert.deepEqual(seen, [first, other, state.updates.at(-1)]);
  state.bot.id++;
  state.calls.length = 0;
  state.updates = [{ update_id: 10 }];
  const second = create((update) => seen.push(update), state.bot.id);
  second.start();
  await until(() => polls().length >= 2, "different bot");
  second.close();
  assert.equal(polls()[0].offset, undefined);
  assert.equal(polls()[1].offset, 11);
  assert.equal(row().offset, 80);
  assert.equal(readdirSync(dir).length, 2);
  assert.ok(
    state.calls.every(
      ({ method, params }) => method !== "deleteWebhook" && !("drop_pending_updates" in params),
    ),
  );
});

test("Telegram tolerates a lower update_id after a long inactive period", async (t) => {
  const { state, create, polls, dir, file, row } = setup(t);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(file, JSON.stringify({ botId, offset: 999, savedAt: Date.now() - 8 * 86_400_000 }), {
    mode: 0o600,
  });
  state.updates = [{ update_id: 6 }];
  const seen = [];
  const connection = create((u) => seen.push(u));
  connection.start();
  await until(() => polls().length >= 2, "new id epoch");
  assert.equal(polls()[0].offset, undefined);
  assert.equal(row().offset, 7);
  assert.deepEqual(seen, state.updates);
});

test("Telegram refuses invalid, public, symlinked or foreign checkpoints before consuming anything", async (t) => {
  const { create, polls, dir, file } = setup(t);
  mkdirSync(dir, { mode: 0o700 });
  const valid = JSON.stringify({ botId, offset: 12, savedAt: Date.now() });
  const check = async () => {
    const connection = create();
    connection.start();
    await until(() => connection.status.problem, "unsafe checkpoint");
    assert.match(connection.status.problem, /offset/);
    assert.equal(connection.online, false);
    connection.close();
  };
  for (const bad of ["{", valid.replace(String(botId), "1"), valid.replace('"offset":12', '"offset":-1')]) {
    writeFileSync(file, bad, { mode: 0o600 });
    await check();
    assert.equal(readFileSync(file, "utf8"), bad);
  }
  writeFileSync(file, valid);
  chmodSync(file, 0o644);
  await check();
  chmodSync(file, 0o600);
  chmodSync(dir, 0o755);
  await check();
  chmodSync(dir, 0o700);
  unlinkSync(file);
  const target = join(dir, "target");
  writeFileSync(target, valid, { mode: 0o600 });
  symlinkSync(target, file);
  await check();
  assert.equal(readFileSync(target, "utf8"), valid);
  assert.deepEqual(polls(), []);
});

test("Telegram never advances past a malformed batch or a failed dispatch", async (t) => {
  const { state, create, file, logs, row, polls } = setup(t);
  const seen = [];
  state.respond = (method) =>
    method === "getUpdates" ? ok([{ update_id: 8 }, { update_id: "9" }, { update_id: 10 }]) : undefined;
  const malformed = create((u) => seen.push(u));
  malformed.start();
  await until(() => malformed.status.problem, "malformed batch");
  assert.match(malformed.status.problem, /更新格式/);
  malformed.close();
  assert.deepEqual(seen, []);
  assert.equal(existsSync(file), false);
  state.respond = undefined;
  state.updates = [8, 9, 10].map((update_id) => ({ update_id }));
  const failing = create((u) => {
    if (u.update_id === 9) throw new Error(token);
    seen.push(u);
  });
  failing.start();
  await until(() => failing.status.problem, "failed dispatch");
  assert.match(failing.status.problem, /分发失败/);
  failing.close();
  assert.equal(row().offset, 9);
  assert.equal(logs.join("").includes(token), false);
  const resumed = create((u) => seen.push(u));
  resumed.start();
  await until(() => seen.length === 3, "unacknowledged updates");
  assert.equal(polls()[2].offset, 9);
  assert.deepEqual(seen, state.updates);
});

test("Telegram respects retry_after, backs off on 409 and 5xx, rechecks webhook and cancels further retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { state, create, logs, polls } = setup(t);
  const errors = [429, 409, 502, 503];
  state.respond = (method) => {
    if (method !== "getUpdates") return;
    const status = errors.shift();
    return Response.json(
      {
        ok: false,
        error_code: status,
        description: token,
        ...(status === 429 ? { parameters: { retry_after: 7 } } : {}),
      },
      { status },
    );
  };
  const connection = create();
  connection.start();
  await turn();
  for (const [i, wait] of [7000, 5000, 4000].entries()) {
    assert.equal(polls().length, i + 1);
    assert.equal(connection.status.state, "offline");
    t.mock.timers.tick(wait - 1);
    await turn();
    assert.equal(polls().length, i + 1);
    t.mock.timers.tick(1);
    await turn();
  }
  assert.deepEqual(
    state.calls.map((c) => c.method),
    Array(4).fill(["getMe", "getWebhookInfo", "getUpdates"]).flat(),
  );
  assert.ok(polls().every((p) => p.offset === undefined));
  assert.ok(!logs.join("").includes(token));
  connection.close();
  t.mock.timers.tick(60_000);
  await turn();
  assert.equal(polls().length, 4);
});

test("Telegram aborts long polling and ignores late responses; closing during dispatch confirms only the delivered item", async (t) => {
  const { state, create, polls, file, row } = setup(t);
  const seen = [];
  const blocked = Promise.withResolvers();
  let signal;
  state.respond = (method, _, current) => {
    if (method === "getUpdates") {
      signal = current;
      return blocked.promise;
    }
  };
  const connection = create((u) => seen.push(u));
  connection.start();
  await until(() => signal, "long poll");
  connection.close();
  assert.equal(signal.aborted, true);
  blocked.resolve(ok([{ update_id: 20 }]));
  await turn();
  assert.deepEqual(seen, []);
  assert.equal(existsSync(file), false);
  state.respond = undefined;
  state.updates = [{ update_id: 21 }, { update_id: 22 }];
  const stopping = create((u) => {
    seen.push(u);
    stopping.close();
  });
  stopping.start();
  await until(() => existsSync(file), "last offset on stop");
  assert.equal(row().offset, 22);
  assert.deepEqual(seen, [{ update_id: 21 }]);
  assert.equal(polls().length, 2);
  assert.equal(stopping.online, false);
});

test("Telegram retries only persistence when the checkpoint becomes unwritable after dispatch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { state, create, polls, dir, file, row } = setup(t);
  state.updates = [{ update_id: 50 }, { update_id: 51 }];
  const seen = [];
  const connection = create((u) => {
    seen.push(u);
    if (u.update_id === 50) chmodSync(dir, 0o755);
  });
  connection.start();
  await turn();
  assert.match(connection.status.problem, /保存.*offset/);
  assert.equal(existsSync(file), false);
  assert.equal(polls().length, 1);
  chmodSync(dir, 0o700);
  t.mock.timers.tick(1000);
  await turn();
  assert.equal(polls()[1].offset, 51);
  assert.deepEqual(seen, state.updates);
  assert.equal(row().offset, 52);
  connection.close();
});
