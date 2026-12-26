import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { child, configFile, until } from "./support.mjs";
import { daemonReady, env, snowFixture, status } from "./snowluma.mjs";

test("daemon recovers a stale socket after an abrupt exit without replacing arbitrary files", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, { version: 1, snowluma: snow.config });
  const first = await daemonReady(t, file);
  const socket = join(dirname(file), ".imdot", "daemon.sock");
  first.proc.kill("SIGKILL");
  const result = await first.done;
  assert.equal(result.signal, "SIGKILL");
  await until(() => snow.opens === 1, "initial WS");
  const recovered = await daemonReady(t, file);
  assert.equal((await status(t, file)).snowluma.state, "ready");
  await recovered.stop();
  assert.ok(!existsSync(socket));
  writeFileSync(socket, "must remain unchanged");
  const conflict = await child(t, "daemon", file, [], env).done;
  assert.equal(conflict.code, 1);
  assert.equal(readFileSync(socket, "utf8"), "must remain unchanged");
  assert.equal(snow.opens, 2);
});

test("unsafe state directories block both local RPCs and daemon startup", async (t) => {
  const snow = await snowFixture(t);
  for (const link of [false, true]) {
    const file = configFile(t, { version: 1, snowluma: snow.config });
    const dir = join(dirname(file), ".imdot");
    if (link) symlinkSync(dirname(file), dir, "dir");
    else {
      mkdirSync(dir);
      chmodSync(dir, 0o755);
    }
    const failed = await child(t, "daemon", file, [], env).done;
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /0700/);
    const call = await child(t, "status", file).done;
    assert.equal(call.code, 1);
    assert.match(call.stderr, /非私有/);
    assert.equal(snow.opens, 0);
  }
});
