import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import test from "node:test";
import { loadConfig } from "../dist/config.js";
import { McpEvents } from "../dist/events/service.js";
import { clientId } from "../dist/oauth/server.js";
import { Grants } from "../dist/oauth/store.js";
import { openPrivateDb } from "../dist/private-db.js";
import { decodeMessage } from "../dist/snowluma/messages.js";
import { key } from "./notifications.mjs";
import { daemonReady, incoming, self, snowFixture } from "./snowluma.mjs";
import { child, configFile, freePort, headers, httpFrontend, post } from "./support.mjs";

const publicOrigin = "https://dot.example.invalid";
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");

function openGrants(t, file) {
  const grants = new Grants(loadConfig(file));
  t.after(() => grants.close());
  return grants;
}

function issue(grants, offline = true) {
  const code = grants.approve(grants.pair(), challenge, offline ? "rotate" : "short");
  const tokens = grants.exchange(code, verifier);
  const id = grants.authenticate("Bearer " + tokens.access_token);
  assert.ok(id);
  return { tokens, id };
}

test("授权统计区分访问令牌与长期授权，按权限和有效期隔离续期计数", (t) => {
  const config = { version: 1, mcp: { transport: "http", publicOrigin } };
  const file = configFile(t, config);
  const store = openGrants(t, file);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const expires = new Date(now + 3600_000).toISOString();
  const { tokens, id } = issue(store);
  const binding = "private-client-binding";
  const custom = store.exchange(store.approve(store.pair(), challenge, "rotate", binding), verifier, binding);
  const short = issue(store, false);
  assert.deepEqual(store.status, {
    sessions: 3,
    permanent: 0,
    renewable: 2,
    firstExpiry: expires,
    clients: { cimd: 2, provided: 1 },
    activeAccess: 3,
    nextAccessExpiry: expires,
    refreshes: 0,
    recent: { issuedTemporary: new Date(now).toISOString(), issuedRenewable: new Date(now).toISOString() },
  });
  now += 3600_000;
  assert.equal(store.active(short.id), false);
  assert.equal(store.status.sessions, 2);
  assert.equal(store.status.activeAccess, 0);
  assert.equal(store.status.nextAccessExpiry, undefined);
  const rotated = store.refresh(tokens.refresh_token);
  assert.ok(rotated);
  assert.deepEqual(store.status.clients, { cimd: 1, provided: 1 });
  assert.equal(store.status.activeAccess, 1);
  assert.equal(store.status.nextAccessExpiry, new Date(now + 3600_000).toISOString());
  assert.equal(store.status.refreshes, 1);
  for (const secret of [binding, id, tokens.refresh_token, rotated.access_token, custom.access_token])
    assert.ok(!JSON.stringify(store.status).includes(secret));
  writeFileSync(file, JSON.stringify({ ...config, snowluma: { url: "ws://127.0.0.1", selfId: self } }));
  const other = openGrants(t, file);
  assert.equal(other.status.sessions, 0);
  assert.equal(other.status.refreshes, 0);
  assert.equal(other.status.otherConfigSessions, 2);
  assert.equal(other.status.recent, undefined);
  assert.equal(store.status.recent.expiredTemporary, expires);
  store.revoke(rotated.access_token);
  assert.equal(store.status.recent.revokedByClient, new Date(now).toISOString());
  assert.deepEqual(store.status.clients, { cimd: 0, provided: 1 });
  assert.equal(store.status.refreshes, 0);
  now += 90 * 86400_000;
  assert.equal(store.status.sessions, 0);
  assert.equal(store.status.firstExpiry, undefined);
  assert.equal(store.status.recent, undefined);
});

test("默认授权跨过一小时、90 天和十年仍有效，权限隔离和本机撤销仍生效", (t) => {
  const config = { version: 1, mcp: { transport: "http", publicOrigin } };
  const file = configFile(t, config);
  const original = openGrants(t, file);
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const tokens = original.exchange(original.approve(original.pair(), challenge), verifier);
  const auth = "Bearer " + tokens.access_token;
  const id = original.authenticate(auth);
  assert.ok(id);
  assert.equal(original.expiresAt(id), true);
  const short = issue(original, false);
  const rotating = issue(original);
  assert.equal(original.status.firstExpiry, new Date(start + 3600_000).toISOString());
  for (const elapsed of [3600_000, 90 * 86400_000, 3653 * 86400_000]) {
    now = start + elapsed;
    const fresh = openGrants(t, file);
    assert.equal(fresh.authenticate(auth), id);
    assert.equal(fresh.status.permanent, 1);
    assert.equal(fresh.status.activeAccess, 1);
    assert.equal(fresh.status.nextAccessExpiry, undefined);
    assert.equal(fresh.active(short.id), false);
    assert.equal(fresh.active(rotating.id), elapsed < 90 * 86400_000);
  }
  assert.equal(original.status.firstExpiry, undefined);
  assert.equal(original.status.sessions, 1);
  writeFileSync(file, JSON.stringify({ ...config, snowluma: { url: "ws://127.0.0.1", selfId: self } }));
  const other = openGrants(t, file);
  assert.equal(other.authenticate(auth), undefined);
  assert.equal(other.status.otherConfigSessions, 1);
  assert.equal(other.active(id), false);
  Grants.revokeDirectory(loadConfig(file));
  assert.equal(original.authenticate(auth), undefined);
  assert.equal(original.active(id), false);
  assert.equal(other.status.otherConfigSessions, undefined);
});

test("升级时保留旧授权和待交换授权码的原期限", (t) => {
  const file = configFile(t, { version: 1, mcp: { transport: "http", publicOrigin } });
  const ctx = loadConfig(file);
  const old = new Grants(ctx);
  const temporary = issue(old, false);
  const rotating = issue(old);
  const code = old.approve(old.pair(), challenge, "short");
  old.close();
  openPrivateDb(
    ctx,
    "authorization.sqlite",
    `
    ALTER TABLE codes DROP COLUMN permanent;
    ALTER TABLE grants DROP COLUMN permanent;
    DROP TABLE grant_activity;`,
  ).close();
  const next = openGrants(t, file);
  assert.equal(next.status.permanent, 0);
  assert.equal(next.status.renewable, 1);
  assert.equal(next.authenticate("Bearer " + temporary.tokens.access_token), temporary.id);
  assert.equal(next.exchange(code, verifier).expires_in, 3600);
  assert.ok(next.refresh(rotating.tokens.refresh_token).refresh_token);
  assert.equal(next.status.permanent, 0);
  assert.equal(next.status.sessions, 3);
});

test("空闲后按工具范围刷新，跨进程轮换不延长 90 天上限", (t) => {
  const file = configFile(t, { version: 1, mcp: { transport: "http", publicOrigin } });
  const first = openGrants(t, file);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { id, tokens } = issue(first);
  const deadline = now + 90 * 86400_000;
  now += 12 * 3600_000;
  assert.equal(first.status.activeAccess, 0);
  assert.equal(first.status.renewable, 1);
  const next = openGrants(t, file);
  const scoped = next.refresh(tokens.refresh_token, "imdot");
  assert.equal(scoped.scope, "imdot");
  assert.equal(scoped.expires_in, 3600);
  assert.equal(first.authenticate("Bearer " + scoped.access_token), id);
  assert.equal(first.expiresAt(id), deadline);
  assert.equal(first.status.recent.refreshedImdotOnly, new Date(now).toISOString());
  now = deadline - 30_000;
  const final = first.refresh(scoped.refresh_token, "imdot offline_access");
  assert.equal(final.scope, "imdot offline_access");
  assert.equal(final.expires_in, 30);
  assert.equal(next.status.recent.refreshedWithOffline, new Date(now).toISOString());
  assert.equal(next.status.nextAccessExpiry, new Date(deadline).toISOString());
  now = deadline;
  assert.equal(next.authenticate("Bearer " + final.access_token), undefined);
  assert.equal(next.refresh(final.refresh_token), undefined);
  assert.equal(first.status.sessions, 0);
  const reopened = openGrants(t, file);
  assert.equal(reopened.status.recent.expiredRenewable, new Date(deadline).toISOString());
  assert.equal(reopened.status.recent.refreshedImdotOnly, undefined);
});

test("打开缺少 issuer 列的旧授权库后，仍可配对、轮换和撤销", (t) => {
  const file = configFile(t, { version: 1, mcp: { transport: "http", publicOrigin } });
  const ctx = loadConfig(file);
  const initial = new Grants(ctx);
  const old = issue(initial);
  initial.close();
  // 只在本用例的临时库中还原旧版七列结构，保留一条尚未到期的授权。
  openPrivateDb(ctx, "authorization.sqlite", "ALTER TABLE grants DROP COLUMN issuer").close();

  const grants = openGrants(t, file);
  const fresh = issue(grants);
  const rotated = grants.refresh(fresh.tokens.refresh_token);
  assert.ok(rotated);
  // 允许迁移时安全作废旧授权。若保留了它，必须仍可通过同一颁发者撤销。
  grants.revoke(old.tokens.refresh_token);
  assert.equal(grants.active(old.id), false);
  assert.equal(grants.active(fresh.id), true);
  grants.revoke(rotated.refresh_token);
  assert.equal(grants.active(fresh.id), false);
});

test("切回本机模式后，所有者仍能撤销本目录的授权、待交换授权码和配对码", async (t) => {
  const file = configFile(t, { version: 1, mcp: { transport: "http", publicOrigin } });
  const grants = openGrants(t, file);
  const { id } = issue(grants);
  const code = grants.approve(grants.pair(), challenge);
  const pair = grants.pair();

  writeFileSync(file, JSON.stringify({ version: 1 }));
  const result = await child(t, "revoke", file).done;
  assert.equal(grants.status.recent, undefined);
  assert.deepEqual(
    {
      exit: result.code,
      active: grants.active(id),
      canExchange: !!grants.exchange(code, verifier),
      canApprove: !!grants.approve(pair, challenge),
    },
    { exit: 0, active: false, canExchange: false, canApprove: false },
    result.stderr.trim() || undefined,
  );
});

for (const replay of [false, true]) {
  const action = replay ? "重用轮换前的刷新令牌" : "客户端撤销刷新令牌";
  test("同一域名收窄读取权限后，" + action + "应停用原会话和事件，保留新会话", async (t) => {
    const port = await freePort();
    const mcp = { transport: "http", publicOrigin, port };
    const snowluma = { url: "ws://127.0.0.1", selfId: self, reads: ["get_status"], events: true };
    const file = configFile(t, { version: 1, mcp, snowluma });
    const ctx = loadConfig(file);
    const original = openGrants(t, file);
    const { tokens, id } = issue(original);
    const events = new McpEvents(
      ctx.dir,
      ctx.config.snowluma,
      () => true,
      async (_row, _id, body) => ({ status: 200, body }),
      (grant) => original.active(grant),
    );
    t.after(() => events.close());
    const delivery = { mode: "webhook", url: "https://hook.example.invalid/", secret: key(1) };
    await events.change({ name: "snowluma.group_message", delivery }, false, id);
    const latest = replay ? original.refresh(tokens.refresh_token) : tokens;
    const authorization = "Bearer " + latest.access_token;
    assert.equal(original.authenticate(authorization), id);
    assert.equal(events.status.subscriptions, 1);

    // 保留原授权视图，模拟独立 daemon。新前端与它共用同一目录和 OAuth 颁发者。
    writeFileSync(file, JSON.stringify({ version: 1, mcp, snowluma: { ...snowluma, reads: [] } }));
    await httpFrontend(t, file);
    const current = openGrants(t, file);
    assert.equal(current.authenticate(authorization), undefined);
    const other = issue(current);
    const params = replay
      ? { grant_type: "refresh_token", refresh_token: tokens.refresh_token, resource: publicOrigin + "/mcp" }
      : { token: tokens.refresh_token };
    const endpoint = replay ? "token" : "revoke";
    const response = await fetch("http://127.0.0.1:" + port + "/oauth/" + endpoint, {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, ...params }),
      redirect: "manual",
    });
    assert.equal(response.status, replay ? 400 : 200);
    if (replay) assert.equal((await response.json()).error, "invalid_grant");
    assert.ok(original.status.recent[replay ? "revokedOnReuse" : "revokedByClient"]);
    assert.deepEqual(Object.keys(current.status.recent), ["issuedRenewable"]);
    assert.ok(current.active(other.id));
    events.dispatch(decodeMessage(incoming(-1, "撤销后"), self));
    await events.drain(1000);
    const { suspended, attempts } = events.status;
    assert.deepEqual(
      {
        active: original.active(id),
        suspended,
        attempts,
        canRefresh: !!original.refresh(latest.refresh_token),
      },
      { active: false, suspended: 1, attempts: 0, canRefresh: false },
    );
  });
}

test("只授予 imdot 即可调用的只读工具，发现时也应允许不申请 offline_access", async (t) => {
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", publicOrigin, port },
    snowluma: { ...snow.config, reads: ["get_status"], events: false },
  });
  const { tokens } = issue(openGrants(t, file), false);
  assert.equal(tokens.scope, "imdot");
  assert.equal(tokens.refresh_token, undefined);
  await daemonReady(t, file);
  await httpFrontend(t, file);
  const options = {
    headers: { ...headers, Authorization: "Bearer " + tokens.access_token },
    redirect: "manual",
  };
  const { tools } = (await post(port, "tools/list", {}, options)).body.result;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["snowluma_get_status"],
  );
  const call = await post(port, "tools/call", { name: tools[0].name, arguments: {} }, options);
  assert.equal(call.body.result.structuredContent.data.online, true);
  const scopes = tools[0]._meta.securitySchemes.filter((s) => s.type === "oauth2").map((s) => s.scopes);
  assert.ok(
    scopes.some((s) => s.length === 1 && s[0] === tokens.scope),
    "工具声明的作用域 " + JSON.stringify(scopes),
  );
});

test("授权库损坏时独立 daemon 继续投递所有者邮件，本机客户端可用而 OAuth 拒绝服务", async (t) => {
  const { mkdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { until } = await import("./support.mjs");
  const { localTls } = await import("./tls.mjs");
  const { localSmtp, password } = await import("./notifications.mjs");
  const { rpc } = await import("../dist/ipc.js");
  const snow = await snowFixture(t);
  const tls = localTls(t);
  const smtp = await localSmtp(t, tls.tls);
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", publicOrigin, port: await freePort() },
    snowluma: snow.config,
    mandatory: { email: smtp.config, rules: [{ message_type: "private" }] },
  });
  const ctx = loadConfig(file);
  mkdirSync(ctx.dir, { mode: 0o700 });
  const database = join(ctx.dir, "authorization.sqlite");
  writeFileSync(database, "UNREADABLE_TEST", { mode: 0o600 });
  await daemonReady(t, file, { NODE_OPTIONS: tls.client, IMDOT_SMTP_PASSWORD: password });
  const status = await rpc(ctx, "status");
  assert.equal(status.ready, false);
  assert.match(status.oauth.problem, /OAuth/);
  assert.equal(
    (await rpc(ctx, "tools/call", { name: "snowluma_get_status", arguments: {} })).data.online,
    true,
  );
  await assert.rejects(
    rpc(ctx, "tools/call", { name: "snowluma_get_status", arguments: {} }, "a".repeat(43)),
    /OAuth/,
  );
  const frontend = await child(t, "mcp", file).done;
  assert.equal(frontend.code, 1);
  assert.match(frontend.stderr, /OAuth/);
  assert.doesNotMatch(frontend.stderr, /UNREADABLE_TEST/);
  snow.send(incoming(-444, "synthetic-only", true));
  await until(() => smtp.mails.length === 1, "owner delivery");
  assert.equal(readFileSync(database, "utf8"), "UNREADABLE_TEST");
});
