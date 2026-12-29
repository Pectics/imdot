import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { gmailKeyName } from "../dist/gmail.js";
import { clientId, config, dot } from "./gmail-fixture.mjs";
import { env, self, snowFixture } from "./snowluma.mjs";
import { child, until } from "./support.mjs";

async function wizard(t) {
  const root = mkdtempSync(join(tmpdir(), "gmail-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const snow = await snowFixture(t);
  const file = join(root, "imdot.json");
  const path = join(root, "private-client.json");
  const trace = join(root, "trace");
  const vars = {
    NODE_OPTIONS: "--import=./test/gmail-hook.mjs",
    PATH: root, // 即使拦截失效也找不到系统浏览器。
    IMDOT_TEST_GMAIL_TRACE: trace,
  };
  const installed = { client_id: clientId, client_secret: "private-cli-secret" };
  writeFileSync(path, JSON.stringify({ installed }), { mode: 0o600 });
  const answers = [
    "qq",
    "stdio",
    snow.config.url,
    String(self),
    env.IMDOT_SNOWLUMA_TOKEN,
    "0",
    "n",
    "y",
    "gmail",
    path,
  ];
  return { root, snow, file, path, vars, answers, trace };
}

test("Gmail CLI saves the desktop login, verifies it after restart and submits only the manual test", async (t) => {
  const { root, snow, file, path, vars, answers, trace } = await wizard(t);
  const stages = () => readFileSync(trace, "utf8").trim().split("\n");
  const input = [...answers, dot, "n", "private", "", "", "n", "n", ""].join("\n");
  const setup = await child(t, "init", file, [], vars, input).done;
  assert.equal(setup.code, 0, setup.stderr + setup.stdout);
  assert.match(setup.stdout, /已授权 owner@example\.invalid/);
  assert.deepEqual(stages(), ["browser", "code", "identity"]);
  assert.equal(snow.opens, 0);
  const raw = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(raw).mandatory, { email: config, rules: [{ message_type: "private" }] });
  const envFile = join(root, ".env");
  const saved = readFileSync(envFile, "utf8");
  const key = parseEnv(saved)[gmailKeyName];
  assert.match(key, /^[\w-]{43}$/);
  assert.deepEqual(Object.keys(parseEnv(saved)).sort(), [gmailKeyName, "IMDOT_SNOWLUMA_TOKEN"]);
  const dir = join(root, ".imdot");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const names = readdirSync(dir);
  assert.equal(names.length, 1);
  assert.match(names[0], /^gmail-[a-f0-9]{64}\.enc$/);
  const cache = join(dir, names[0]);
  for (const target of [cache, envFile, file]) assert.equal(statSync(target).mode & 0o777, 0o600);
  const before = readFileSync(cache, "utf8");
  unlinkSync(path);

  const offline = await child(t, "doctor", file, ["--offline"], { ...vars, [gmailKeyName]: "invalid" }).done;
  assert.equal(offline.code, 0, offline.stderr);
  assert.match(offline.stdout, /未读取凭据/);
  assert.deepEqual(stages(), ["browser", "code", "identity"]);
  const doctor = await child(t, "doctor", file, [], vars).done;
  assert.equal(doctor.code, 0, doctor.stderr + doctor.stdout);
  assert.match(doctor.stdout, /Gmail 发件授权/);
  assert.equal(snow.opens, 1);
  assert.deepEqual(stages(), ["browser", "code", "identity", "refresh", "identity"]);
  const after = readFileSync(cache, "utf8");
  assert.notEqual(before, after);

  const sent = await child(t, "test-mail", file, [], vars).done;
  assert.equal(sent.code, 0, sent.stderr + sent.stdout);
  assert.match(sent.stdout, /已接受测试邮件/);
  assert.deepEqual(stages(), ["browser", "code", "identity", "refresh", "identity", "send"]);
  assert.equal(readFileSync(file, "utf8"), raw);
  assert.equal(readFileSync(envFile, "utf8"), saved);
  const output = [setup, offline, doctor, sent].map((r) => r.stdout + r.stderr).join("");
  assert.doesNotMatch(output + raw + saved + before + after, /private-|code_verifier|accounts\.google\.com/);
  assert.ok(!(output + raw).includes(key));
});

test("Gmail CLI SIGINT releases the loopback login and preserves the platform without Gmail secrets", async (t) => {
  const { root, file, vars, answers, trace } = await wizard(t);
  const setup = child(t, "init", file, [], { ...vars, IMDOT_TEST_GMAIL_HOLD: "1" });
  setup.proc.stdin.write(answers.join("\n") + "\n");
  await until(() => existsSync(trace), "synthetic browser opened");
  setup.proc.kill("SIGINT");
  await until(() => setup.capture.stderr.includes("已取消本次 Google 登录"), "Gmail login cancelled");
  setup.proc.stdin.end("skip\nn\n");
  const result = await setup.done;
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.snowluma.selfId, self);
  assert.equal(saved.mandatory, undefined);
  assert.equal(readFileSync(trace, "utf8"), "browser\n");
  assert.equal(existsSync(join(root, ".imdot")), false);
  assert.doesNotMatch(readFileSync(join(root, ".env"), "utf8"), /GMAIL|private-/);
});
