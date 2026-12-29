import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { loadConfig, parseConfig } from "../dist/config.js";
import { commit } from "../dist/credentials.js";
import {
  authorizeMicrosoft,
  bundledClientId,
  cacheKeyName,
  encryptedCache,
  microsoftTransport,
} from "../dist/microsoft.js";
import { MandatoryEmail, verifyEmail } from "../dist/email.js";
import { child, configFile, until } from "./support.mjs";

import { clientId, owner, dot, tenant, user, fixture } from "./microsoft-fixture.mjs";

test("MSAL device login, encrypted persistence, refresh, read-only verification and Graph delivery", async (t) => {
  const state = fixture(t);
  const login = await authorizeMicrosoft(clientId, "device");
  assert.equal(login.owner, owner);
  assert.equal(login.accountId, user + "." + tenant);
  assert.equal(state.grants.length, 1);
  assert.equal(state.grants[0].get("client_id"), clientId);
  assert.match(state.grants[0].get("scope"), /Mail.Send/i);
  assert.doesNotMatch(state.grants[0].get("scope"), /Mail.Read/i);
  assert.match(state.grants[0].get("scope"), /offline_access/);
  assert.ok(!state.grants[0].has("client_secret"));
  const file = configFile(t, {
    version: 1,
    snowluma: { selfId: 1234, url: "ws://localhost:1234" },
    mandatory: {
      email: { provider: "microsoft", accountId: login.accountId, owner, dot, clientId },
      rules: [{ message_type: "private" }, { message_type: "private" }],
    },
  });
  const ctx = loadConfig(file);
  const { mandatory } = ctx.config;
  const key = randomBytes(32).toString("base64url");
  writeFileSync(join(dirname(file), ".env"), cacheKeyName + "=" + key);
  const update = encryptedCache(ctx, login, login.cache, key);
  commit([update]);
  assert.equal(statSync(update.path).mode & 0o777, 0o600);
  assert.doesNotMatch(
    readFileSync(update.path, "utf8") + readFileSync(file, "utf8"),
    /private-access|private-refresh/,
  );
  state.expired = false;
  await verifyEmail(ctx, mandatory.email);
  assert.equal(state.sent.length, 0);
  assert.equal(state.grants.length, 2);
  assert.equal(state.grants[1].get("grant_type"), "refresh_token");
  assert.equal(state.grants[1].get("refresh_token"), "private-refresh-1");
  assert.notEqual(readFileSync(update.path, "utf8"), update.after);
  const channel = new MandatoryEmail(ctx, mandatory);
  const event = {
    timestamp: "2026-01-01",
    text: "untrusted",
    data: { auto_reply: false, user_id: 11, message_id: 42, text: "untrusted" },
  };
  channel.dispatch(event);
  await until(() => !channel.status.pending, "Graph completion");
  assert.equal(channel.status.accepted, 1, channel.status.problem);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].method, "POST");
  assert.equal(state.sent[0].headers.Authorization, "Bearer private-access-2");
  assert.equal(state.sent[0].redirect, "error");
  const payload = JSON.parse(state.sent[0].body);
  assert.equal(payload.saveToSentItems, true);
  assert.equal(payload.message.toRecipients[0].emailAddress.address, dot);
  assert.doesNotMatch(payload.message.body.content, /untrusted/);
  assert.equal(state.grants.length, 2);
  state.status = 403;
  channel.dispatch(event);
  await until(() => !channel.status.pending, "Graph rejection");
  assert.equal(state.sent.length, 2);
  assert.equal(channel.status.failed, 1);
  assert.match(channel.status.problem, /403/);
  assert.doesNotMatch(JSON.stringify(channel.status), /private-|untrusted/);
  writeFileSync(update.path, "invalid");
  await assert.rejects(microsoftTransport(ctx, mandatory.email).verify(), /重新运行 setup/);
  channel.close();
});

test("a rejected app registration gives setup guidance without displaying a missing code or polling", async (t) => {
  const state = fixture(t);
  state.rejectClient = true;
  const output = t.mock.method(console, "log", () => {});
  await assert.rejects(authorizeMicrosoft(clientId, "device"), /未签发设备码.*客户端.*允许公共客户端流/);
  assert.equal(output.mock.callCount(), 0);
  assert.equal(state.grants.length, 0);
});

test("Microsoft login requires delegated Mail.Send and Gmail requires a desktop client ID", async (t) => {
  const state = fixture(t);
  state.scope = "openid email";
  await assert.rejects(authorizeMicrosoft(clientId, "device"), /未授予 Mail.Send/);
  assert.throws(
    () =>
      parseConfig({
        version: 1,
        snowluma: { url: "ws://localhost:3001", selfId: 123 },
        mandatory: { email: { provider: "gmail", owner, dot }, rules: [{ message_type: "private" }] },
      }),
    /配置有误/,
  );
});

async function checkCallbackPage(response, title) {
  assert.equal(response.status, 200);
  const type = response.headers.get("content-type");
  if (type) assert.match(type, /^text\/html\b/i);
  const html = new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
  // MSAL can omit Content-Type, so the leading bytes must identify HTML.
  assert.match(html, /^<!doctype html>\s*<html lang="zh-CN">\s*<head>\s*<meta charset="utf-8">/i);
  assert.ok(html.includes(`<h1>${title}</h1>`));
  assert.match(html, /返回终端/);
  assert.doesNotMatch(html, /授权成功|example-code|private-details|<script\b|\uFFFD/);
}

test("MSAL browser flow binds to loopback, checks state and exchanges code with PKCE", async (t) => {
  const local = globalThis.fetch;
  const state = fixture(t);
  let params;
  const result = await authorizeMicrosoft(clientId, "browser", async (url) => {
    params = new URL(url).searchParams;
    const callback = new URL(params.get("redirect_uri"));
    assert.equal(callback.hostname, "localhost");
    callback.hostname = "127.0.0.1";
    const post = (value) =>
      local(callback, {
        method: "POST",
        body: new URLSearchParams({ code: "example-code", state: value }),
      });
    const rejected = await post("not-our-state");
    assert.equal(rejected.status, 400);
    await checkCallbackPage(await post(params.get("state")), "可以关闭此标签页了");
  });
  assert.equal(result.owner, owner);
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.equal(state.grants.length, 1);
  const body = state.grants[0];
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("code"), "example-code");
  assert.equal(
    createHash("sha256").update(body.get("code_verifier")).digest("base64url"),
    params.get("code_challenge"),
  );
});

test("declining Microsoft login displays a UTF-8 page without echoing OAuth errors", async (t) => {
  const local = globalThis.fetch;
  const state = fixture(t);
  await assert.rejects(
    authorizeMicrosoft(clientId, "browser", async (url) => {
      const params = new URL(url).searchParams;
      const callback = new URL(params.get("redirect_uri"));
      callback.hostname = "127.0.0.1";
      const response = await local(callback, {
        method: "POST",
        body: new URLSearchParams({
          state: params.get("state"),
          error: "access_denied",
          error_description: "private-details",
        }),
      });
      await checkCallbackPage(response, "登录未完成");
    }),
    /授权被拒绝/,
  );
  assert.equal(state.grants.length, 0);
});

test("setup uses the bundled app without a user-supplied client ID and another process reuses the grant", async (t) => {
  const file = configFile(t, {});
  unlinkSync(file);
  const env = { NODE_OPTIONS: "--import=./test/microsoft-hook.mjs" };
  const answers = [
    "qq",
    "stdio",
    "",
    "12345",
    "fixture-only-qq",
    "0",
    "n",
    "y",
    "microsoft",
    "device",
    dot,
    "n",
    "private",
    "",
    "",
    "n",
    "n",
    "",
  ];
  const setup = await child(t, "init", file, [], env, answers.join("\n")).done;
  assert.equal(setup.code, 0, setup.stderr + setup.stdout);
  assert.match(setup.stdout, /FAKE-123/);
  assert.doesNotMatch(setup.stdout, /尚未预置|尚未配置|应用程序（客户端）ID/);
  const config = readFileSync(file, "utf8");
  const secrets = readFileSync(join(dirname(file), ".env"), "utf8");
  assert.match(secrets, /IMDOT_MICROSOFT_CACHE_KEY/);
  assert.doesNotMatch(
    secrets + config + setup.stdout + setup.stderr,
    /private-access|private-refresh|private-device-code/,
  );
  const email = JSON.parse(config).mandatory.email;
  assert.equal(email.provider, "microsoft");
  assert.equal(email.owner, owner);
  assert.equal(email.dot, dot);
  assert.match(bundledClientId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i);
  assert.equal(email.clientId, bundledClientId);
  assert.doesNotMatch(secrets, /IMDOT_MICROSOFT_CLIENT_ID/);
  const result = await child(t, "test-mail", file, [], { NODE_OPTIONS: env.NODE_OPTIONS }).done;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /已接受测试邮件/);
});

test("a deployment can override the public app or switch back to imdot before login", async (t) => {
  for (const useDefault of [false, true]) {
    const file = configFile(t, {});
    unlinkSync(file);
    const env = { IMDOT_MICROSOFT_CLIENT_ID: clientId, NODE_OPTIONS: "--import=./test/microsoft-hook.mjs" };
    const answers = [
      "qq",
      "stdio",
      "",
      "12345",
      "fixture-only-qq",
      "0",
      "n",
      "y",
      "microsoft",
      ...(useDefault ? ["default"] : []),
      "device",
      dot,
      "n",
      "private",
      "",
      "",
      "n",
      "n",
      "",
    ];
    const setup = await child(t, "init", file, [], env, answers.join("\n")).done;
    assert.equal(setup.code, 0, setup.stderr + setup.stdout);
    const { email } = JSON.parse(readFileSync(file, "utf8")).mandatory;
    assert.equal(email.clientId, useDefault ? bundledClientId : clientId);
  }
});

test("SIGINT during Microsoft login returns to the provider menu without discarding QQ", async (t) => {
  const file = configFile(t, {});
  unlinkSync(file);
  const env = {
    IMDOT_MICROSOFT_CLIENT_ID: clientId,
    NODE_OPTIONS: "--import=./test/microsoft-hook.mjs",
    IMDOT_TEST_HOLD_LOGIN: "1",
  };
  const wizard = child(t, "init", file, [], env);
  const answers = ["qq", "stdio", "", "12345", "fixture-only-qq", "0", "n", "y", "microsoft", "device", ""];
  wizard.proc.stdin.write(answers.join("\n"));
  await until(() => wizard.capture.stdout.includes("FAKE-123"), "device code prompt");
  wizard.proc.kill("SIGINT");
  await until(() => wizard.capture.stderr.includes("已取消本次登录"), "interrupt just OAuth");
  wizard.proc.stdin.end("back\nskip\nn\n");
  const result = await wizard.done;
  assert.equal(result.code, 0, result.stderr);
  const config = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(config.snowluma.selfId, 12345);
  assert.equal(config.mandatory, undefined);
  assert.doesNotMatch(readFileSync(join(dirname(file), ".env"), "utf8"), /MICROSOFT/);
});
