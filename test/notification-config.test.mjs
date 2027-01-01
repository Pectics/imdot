import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { configSchema, loadConfig, parseConfig } from "../dist/config.js";
import { z } from "zod";
import { Grants } from "../dist/oauth/store.js";
import { child, configFile } from "./support.mjs";

const email = {
  owner: "sender@example.com",
  dot: "dot@example.com",
  host: "smtp.example.com",
  port: 465,
  tls: "implicit",
};
const mandatory = { email, rules: [{ message_type: "private" }] };
const snowluma = { selfId: 42, url: "ws://127.0.0.1:9", events: false, reads: [] };
const telegram = { botId: 73, polling: true };
const base = { version: 1, snowluma, telegram };
const platforms = ["snowluma", "telegram"];

test("notification accounts need verified identity and inbound updates", async (t) => {
  assert.equal(parseConfig(base).notifications, undefined);
  const both = parseConfig({ ...base, mandatory, notifications: { platforms } });
  assert.deepEqual(both.notifications, { platforms });
  assert.equal(both.mandatory.email.dot, email.dot);
  assert.deepEqual(
    Object.keys(z.toJSONSchema(configSchema, { io: "input" }).properties.notifications.properties).sort(),
    ["includeMedia", "includeText", "platforms", "timeZone"],
  );
  for (const overrides of [
    { mandatory, notifications: { platforms, email } },
    { notifications: { platforms: [] } },
    { notifications: { platforms: ["snowluma", "snowluma"] } },
    { notifications: { platforms: ["elsewhere"] } },
    { notifications: { platforms }, snowluma: { ...snowluma, selfId: undefined } },
    { notifications: { platforms }, telegram: { botId: 73, polling: false } },
    { notifications: { platforms, email: { secret: "unknown" } } },
    { notifications: { platforms, interval: 2 } },
    { notifications: { platforms, timeZone: "not-a-zone" } },
    { notifications: { platforms, includeMedia: "true" } },
  ])
    assert.throws(() => parseConfig({ ...base, ...overrides }), /配置有误/);
  const file = configFile(t, { ...base, notifications: { platforms } });
  const r = await child(t, "doctor", file, ["--offline"]).done;
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /自主通知.*snowluma.*telegram.*MCP Events.*1 项/);
  assert.ok(!r.stdout.includes(email.dot));
  const mail = await child(t, "test-mail", file).done;
  assert.equal(mail.code, 1);
  assert.match(mail.stderr, /尚未启用强制邮件/);
});

test("v1 configuration upgrades retain explicit notification choices", () => {
  const legacy = { ...base, notifications: { platforms, email: { ...email, includeText: true } } };
  const config = parseConfig(legacy);
  assert.deepEqual(config.notifications, { platforms });
  assert.equal(config.mandatory, undefined);
  assert.ok(legacy.notifications.email);
  assert.deepEqual(
    parseConfig({ ...base, notifications: { platforms, email, includeText: true } }).notifications,
    { platforms, includeText: true },
  );
});

test("a tools-only grant cannot change notification settings after enabling the feature", (t) => {
  const c = { ...base, mandatory, mcp: { transport: "http", publicOrigin: "https://dot.example.com" } };
  const file = configFile(t, c);
  function context(config) {
    writeFileSync(file, JSON.stringify(config));
    const ctx = loadConfig(file);
    const grants = new Grants(ctx);
    t.after(() => grants.close());
    return { ctx, grants };
  }
  const previous = context(c);
  const verifier = "a".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const code = previous.grants.approve(previous.grants.pair(), challenge);
  const token = previous.grants.exchange(code, verifier);
  const header = "Bearer " + token.access_token;
  assert.ok(previous.grants.authenticate(header));
  const next = context({ ...c, notifications: { platforms } });
  assert.notEqual(previous.ctx.fingerprint, next.ctx.fingerprint);
  assert.equal(next.grants.authenticate(header), undefined);
  const other = context({ ...c, mandatory: { email, rules: [{ message_type: "group" }] } });
  assert.ok(other.grants.authenticate(header));
  const updated = next.grants.exchange(next.grants.approve(next.grants.pair(), challenge), verifier);
  const reordered = context({ ...c, notifications: { platforms: platforms.toReversed() } });
  assert.ok(reordered.grants.authenticate("Bearer " + updated.access_token));
  const preview = context({
    ...c,
    notifications: { platforms, includeText: true, includeMedia: true, timeZone: "UTC" },
  });
  assert.equal(preview.grants.authenticate("Bearer " + updated.access_token), undefined);
  assert.notEqual(preview.ctx.fingerprint, next.ctx.fingerprint);
  const zone = context({ ...c, notifications: { platforms, timeZone: "UTC" } });
  assert.ok(zone.grants.authenticate("Bearer " + updated.access_token));
  assert.equal(zone.ctx.fingerprint, next.ctx.fingerprint);
  const changed = context({
    ...c,
    notifications: { platforms },
    mandatory: { ...mandatory, email: { ...email, dot: "elsewhere@example.com" } },
  });
  assert.ok(changed.grants.authenticate("Bearer " + updated.access_token));
});
