import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { commit, setting, updateEnv } from "../dist/credentials.js";
import { parseEnv } from "node:util";
import { join, dirname, resolve } from "node:path";
import { child, configFile, freePort, headers, post, until } from "./support.mjs";
import { snowFixture, self, env, group, peer, incoming, status } from "./snowluma.mjs";
import { localSmtp, password } from "./notifications.mjs";
import { localTls } from "./tls.mjs";

function newPath(t) {
  const dir = mkdtempSync(resolve(".test-init-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return join(dir, "settings.json");
}

test("远程接入向导按启动、CIMD 发现、授权的顺序给出可执行命令", async (t) => {
  const file = newPath(t);
  const origin = "https://dot.example.invalid";
  const answers = ["2", "3", origin, "8787", "n", ""];
  const out = await child(t, "init", file, [], {}, answers.join("\n")).done;
  assert.equal(out.code, 0, out.stderr);
  const start = out.stdout.indexOf("pnpm start -c '" + file + "'");
  const check = out.stdout.indexOf("pnpm run doctor -c '" + file + "' --remote --client-mode cimd");
  const pair = out.stdout.indexOf("pnpm run pair -c '" + file + "'");
  assert.ok(start >= 0 && start < check && check < pair);
  assert.ok(out.stdout.includes(origin + "/mcp"));
  assert.match(out.stdout, /基础授权范围填 imdot，默认长期有效，直到撤销/);
  assert.ok(!existsSync(join(dirname(file), ".imdot", "chatgpt-client.json")));
});

test("wizard creates an HTTP + SnowLuma + SMTP config, validates using only read actions and never overwrites", async (t) => {
  const file = newPath(t);
  const snow = await snowFixture(t);
  const { tls, client } = localTls(t);
  const mail = await localSmtp(t, tls);
  const port = await freePort();
  const answers = [
    "?",
    "1",
    "2",
    "70000",
    String(port),
    "",
    "ws://nonlocal.example.invalid",
    snow.config.url,
    String(self),
    "two words",
    env.IMDOT_SNOWLUMA_TOKEN,
    "2,3",
    "y",
    "callback.imdot.test",
    "y",
    "gmail",
    "/nonexistent-google-client.json",
    "smtp",
    mail.config.host,
    "1",
    String(mail.config.port),
    mail.config.owner,
    "",
    password,
    mail.config.dot,
    "1",
    "n",
    "2",
    String(group),
    "",
    "",
    "y",
    "1",
    String(peer),
    "important",
    "n",
    "y",
  ];
  const result = await child(
    t,
    "init",
    file,
    [],
    {
      IMDOT_MCP_TOKEN: undefined,
      NODE_OPTIONS: client,
    },
    answers.join("\n") + "\n",
  ).done;
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /正向 WebSocket/);
  assert.match(result.stdout, /格式不正确/);
  assert.match(result.stdout, /SMTP 连接、TLS 与登录/);
  assert.ok(result.stdout.includes("pnpm start -c '" + file + "'"));
  assert.ok(result.stdout.includes("http://127.0.0.1:" + port + "/mcp"));
  assert.doesNotMatch(result.stdout, /dist\/cli\.js (mcp|daemon)|pnpm run mcp/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const raw = readFileSync(file, "utf8");
  const parsed = JSON.parse(raw);
  assert.deepEqual(parsed.snowluma.writes, ["send_private_msg", "set_msg_emoji_like"]);
  assert.deepEqual(parsed.snowluma.callbackHosts, ["callback.imdot.test"]);
  assert.deepEqual(parsed.mandatory.rules, [
    { message_type: "group", group_id: group, at_self: true },
    { message_type: "private", user_id: peer, contains: "important" },
  ]);
  assert.equal(parsed.mcp.port, port);
  assert.equal(parsed.mandatory.email.provider, "smtp");
  assert.match(result.stderr, /Google.*桌面应用客户端 JSON/);
  const envFile = join(dirname(file), ".env");
  const stored = parseEnv(readFileSync(envFile, "utf8"));
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  assert.equal(stored.IMDOT_SNOWLUMA_TOKEN, env.IMDOT_SNOWLUMA_TOKEN);
  assert.equal(stored.IMDOT_SMTP_PASSWORD, password);
  assert.match(stored.IMDOT_MCP_TOKEN, /^[a-zA-Z0-9_-]{43}$/);
  assert.equal(mail.auth, 1);
  assert.deepEqual(
    snow.calls.map((c) => c.action),
    ["get_login_info", "get_status"],
  );
  assert.equal(mail.mails.length, 0);
  for (const s of Object.values(stored)) assert.ok(!(raw + result.stdout + result.stderr).includes(s));
  const again = await child(t, "init", file, [], {}, "2\n").done;
  assert.equal(again.code, 1);
  assert.match(again.stderr, /未覆盖/);
  assert.equal(raw, readFileSync(file, "utf8"));
  const offline = await child(t, "doctor", file, ["--offline"]).done;
  assert.equal(offline.code, 0);
  assert.match(offline.stdout, /未读取凭据/);
  assert.equal(mail.auth, 1);
  assert.equal(snow.opens, 1);
  const testMail = await child(t, "test-mail", file, [], { NODE_OPTIONS: client }).done;
  assert.equal(testMail.code, 0, testMail.stderr);
  assert.equal(mail.mails.length, 1);

  // Start from the saved config and .env, without credentials in the shell.
  const service = child(t, "start", file, [], { IMDOT_MCP_TOKEN: undefined, NODE_OPTIONS: client });
  await until(() => service.capture.stderr.includes("daemon 已启动"), "HTTP and daemon started");
  await until(async () => (await status(t, file)).snowluma.state === "ready", "QQ ready");
  assert.ok(!service.capture.stderr.includes(stored.IMDOT_MCP_TOKEN));
  const tools = await post(
    port,
    "tools/list",
    {},
    {
      headers: { ...headers, Authorization: "Bearer " + stored.IMDOT_MCP_TOKEN },
    },
  );
  assert.equal(tools.status, 200);
  snow.send(incoming(123, "important", true));
  await until(() => mail.mails.length === 2, "SMTP uses saved password");
  await service.stop();
});

test("wizard cancellation, empty stdio platform and file-based credential reference", async (t) => {
  const file = newPath(t);
  for (const input of [":q\n", "1\n2\n"]) {
    const cancel = await child(t, "init", file, [], {}, input).done;
    assert.equal(cancel.code, 1);
    assert.ok(!existsSync(file));
  }
  const empty = await child(t, "init", file, [], {}, "2\n\n\n").done;
  assert.equal(empty.code, 0);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).snowluma, undefined);
  const second = configFile(t, {
    version: 1,
    snowluma: { url: "ws://127.0.0.1:3001", selfId: 12345, tokenFile: "/does-not-exist/bearer" },
  });
  const missing = await child(t, "doctor", second).done;
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /tokenFile/);
  const wss = newPath(t);
  const secure = await child(
    t,
    "init",
    wss,
    [],
    {},
    "\n\nwss://qq.example.invalid/ws\n12345\nx-simple-token\n0\nn\nn\nn\n",
  ).done;
  assert.equal(secure.code, 0);
  assert.match(secure.stdout, /pnpm run doctor/);
  assert.match(secure.stdout, /pnpm start/);
  assert.match(secure.stdout, /node dist\/cli.js mcp/);
});

test("doctor distinguishes a reset before TLS completes from a certificate failure", async (t) => {
  const server = createServer((socket) => socket.once("data", () => socket.destroy())).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const file = configFile(t, {
    version: 1,
    snowluma: { url: "wss://127.0.0.1:" + server.address().port, selfId: self },
  });
  const result = await child(t, "doctor", file, [], env).done;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /连接被重置（ECONNRESET）。请先重试/);
  assert.doesNotMatch(result.stderr, /证书/);
});

test("doctor reports independent failures and does not relay server details", async (t) => {
  const snow = await snowFixture(t);
  const { tls, client } = localTls(t);
  const mail = await localSmtp(t, tls);
  const file = configFile(t, {
    version: 1,
    snowluma: snow.config,
    mandatory: { email: mail.config, rules: [{ message_type: "private" }] },
  });
  const bad = await child(t, "doctor", file, [], {
    NODE_OPTIONS: client,
    IMDOT_SMTP_PASSWORD: "unknown-fake-password",
  }).done;
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /IMDOT_SNOWLUMA_TOKEN/);
  assert.match(bad.stderr, /SMTP 身份验证失败/);
  assert.doesNotMatch(bad.stderr, /unknown-fake-password|Invalid user/);
  assert.equal(mail.mails.length, 0);
});

test("pasted credentials preserve punctuation, comments and unrelated .env values across setup and cancellation", async (t) => {
  const file = newPath(t);
  const envFile = join(dirname(file), ".env");
  const original = "# app\nOTHER='a=b'\nIMDOT_SNOWLUMA_TOKEN=old\n";
  writeFileSync(envFile, original);
  const value = "quoted'with#$&=+\\n";
  const input = ["qq", "stdio", "", "12345", value, "0", "n", "y", "microsoft", "back", "skip"];
  const cancel = await child(t, "init", file, [], {}, [...input, ":q", ""].join("\n")).done;
  assert.equal(cancel.code, 1);
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(envFile, "utf8"), original);
  const result = await child(t, "init", file, [], {}, [...input, "n", ""].join("\n")).done;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /打开本机浏览器登录.*使用设备码登录/);
  assert.doesNotMatch(result.stdout, /尚未配置 Microsoft 应用 ID|尚未预置 Microsoft 应用 ID/);
  assert.ok(!(result.stdout + result.stderr).includes(value));
  assert.ok(!JSON.parse(readFileSync(file, "utf8")).mandatory);
  const saved = readFileSync(envFile, "utf8");
  assert.ok(saved.startsWith("# app\nOTHER='a=b'\n"));
  assert.equal(parseEnv(saved).IMDOT_SNOWLUMA_TOKEN, value);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
});

test("credentials round-trip all quote delimiters and stay local to the config directory", (t) => {
  const file = newPath(t);
  const name = "IMDOT_FIXTURE_SPECIAL";
  const values = ["  spaces # and $&  ", "tab\tand=equals", "含有所有引号'\"`#\\n", "plain"];
  let before = "# preserved\r\nOTHER=value\r\n";
  writeFileSync(join(dirname(file), ".env"), before);
  for (const value of values) {
    const update = updateEnv(file, before, new Map([[name, value]]));
    commit([update]);
    assert.equal(setting(file, name), value);
    assert.ok(update.after.startsWith("# preserved\r\nOTHER=value\r\n"));
    assert.equal(process.env[name], undefined);
    before = update.after;
  }
  process.env[name] = "override";
  try {
    assert.equal(setting(file, name), "override");
  } finally {
    delete process.env[name];
  }
});

test("saving never clobbers another writer and restores earlier credential updates", (t) => {
  const file = newPath(t);
  const before = "OTHER=unchanged\n";
  const update = updateEnv(file, before, new Map([["IMDOT_SMTP_PASSWORD", "local-only"]]));
  writeFileSync(update.path, before);
  writeFileSync(file, "configured elsewhere");
  assert.throws(() => commit([update, { path: file, after: "new config" }]), /无法保存/);
  assert.equal(readFileSync(file, "utf8"), "configured elsewhere");
  assert.equal(readFileSync(update.path, "utf8"), before);
  assert.throws(() => updateEnv(file, "FOO=one\nFOO=two\n", new Map([["FOO", "changed"]])), /重复/);
});
