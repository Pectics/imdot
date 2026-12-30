import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { loadConfig, notificationEmail, parseConfig } from "../dist/config.js";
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

test("autonomous notifications require opt-in, one mailbox, identified owners and enabled updates", async (t) => {
  assert.equal(notificationEmail(parseConfig(base)), undefined);
  const both = parseConfig({ ...base, mandatory, notifications: { platforms } });
  assert.equal(notificationEmail(both), both.mandatory.email);
  assert.equal(
    parseConfig({ ...base, notifications: { platforms, email } }).notifications.email.includeText,
    false,
  );
  for (const overrides of [
    { notifications: { platforms } },
    { mandatory, notifications: { platforms, email } },
    { notifications: { platforms: [], email } },
    { notifications: { platforms: ["snowluma", "snowluma"], email } },
    { notifications: { platforms: ["elsewhere"], email } },
    { notifications: { platforms, email }, snowluma: { ...snowluma, selfId: undefined } },
    { notifications: { platforms, email }, telegram: { botId: 73, polling: false } },
    { notifications: { platforms, email: { ...email, owner: email.dot } } },
    { notifications: { platforms, email: { ...email, passwordEnv: "IMDOT_TELEGRAM_TOKEN" } } },
    { notifications: { platforms, email, interval: 2 } },
    { notifications: { platforms, email, timeZone: "not-a-zone" } },
    { notifications: { platforms, email, includeMedia: "true" } },
  ])
    assert.throws(() => parseConfig({ ...base, ...overrides }), /配置有误/);
  const file = configFile(t, { ...base, notifications: { platforms, email } });
  const r = await child(t, "doctor", file, ["--offline"]).done;
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /自主通知.*snowluma.*telegram/);
  assert.ok(!r.stdout.includes(email.dot));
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
  assert.ok(preview.grants.authenticate("Bearer " + updated.access_token));
  assert.equal(preview.ctx.fingerprint, next.ctx.fingerprint);
  const changed = context({
    ...c,
    notifications: { platforms },
    mandatory: { ...mandatory, email: { ...email, dot: "elsewhere@example.com" } },
  });
  assert.equal(changed.grants.authenticate("Bearer " + updated.access_token), undefined);
});
