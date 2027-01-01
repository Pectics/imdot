import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Draft } from "../dist/wizard-draft.js";
import { join } from "node:path";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { catalog } from "../dist/catalog.js";
import { loadConfig, parseConfig } from "../dist/config.js";
import { NotificationPreferences } from "../dist/notifications/preferences.js";
import { getSettings, setSettings, parseSettings } from "../dist/notifications/tools.js";
import { configFile } from "./support.mjs";

const email = {
  owner: "owner@example.com",
  dot: "dot@example.com",
  host: "smtp.example.com",
  port: 465,
  tls: "implicit",
};
const config = {
  version: 1,
  snowluma: { selfId: 99, url: "ws://127.0.0.1:9", reads: [], events: false },
  telegram: { botId: 72, polling: true, reads: [] },
  mandatory: {
    email,
    rules: [
      { message_type: "group", group_id: 77, user_id: 230, contains: "keep-this-private" },
      { message_type: "private", user_id: 77 },
      { notice_type: "notify", sub_type: "poke", scope: "group", group_id: 78, target_self: true },
      { telegram: "message", chat_id: -77, message_thread_id: 12, contains: "private-filter" },
      { telegram: "message", chat_id: 77 },
    ],
  },
  notifications: { platforms: ["snowluma", "telegram"] },
};
const qq = (target) => ({ platform: "snowluma", target });
const tg = (chat_id, message_thread_id) => ({
  platform: "telegram",
  target: { chat_id, ...(message_thread_id ? { message_thread_id } : {}) },
});
const group = qq({ group_id: 77 }),
  dm = qq({ user_id: 77 });
const set = (p, args, mode = "muted", duration) =>
  p.call({
    name: setSettings,
    arguments: { ...args, mode, ...(duration !== undefined ? { duration } : {}) },
  });
const get = (p, args = {}) => p.call({ name: getSettings, arguments: args });

test("settings tools are conditional, strict per adapter, and agree with the advertised object schemas", () => {
  const noTools = parseConfig({ ...config, notifications: undefined });
  assert.deepEqual(catalog(noTools).tools, []);
  for (const platforms of [["snowluma"], ["telegram"], ["snowluma", "telegram"]]) {
    const { tools, events } = catalog(parseConfig({ ...config, notifications: { platforms } }), true);
    assert.deepEqual(
      events.map(({ name }) => name),
      ["imdot.notification"],
    );
    assert.deepEqual(
      tools.map((t) => t.name),
      [getSettings, setSettings, "imdot_listen", "imdot_ack"],
    );
    for (const tool of tools.slice(0, 2)) {
      const read = tool.name === getSettings;
      const schema = tool.inputSchema;
      assert.equal(schema.type, "object");
      assert.deepEqual(schema.properties.platform.enum, platforms);
      if (platforms.length === 1)
        assert.doesNotMatch(
          JSON.stringify(tool),
          platforms[0] === "snowluma" ? /telegram|chat_id/i : /snowluma|group_id|user_id/i,
        );
      assert.equal(tool.annotations.readOnlyHint, read);
      assert.equal(tool.annotations.openWorldHint, false);
      assert.deepEqual(tool._meta.securitySchemes, [{ type: "oauth2", scopes: ["imdot"] }]);
      const validate = new AjvJsonSchemaValidator().getValidator(schema);
      const check = (args, expected) => {
        assert.equal(validate(args).valid, expected, JSON.stringify([tool.name, args]));
        const parse = () => parseSettings(platforms, { name: tool.name, arguments: args });
        if (expected) assert.doesNotThrow(parse);
        else assert.throws(parse, { code: -32602 });
      };
      check({}, read);
      check({ target: group.target }, false);
      for (const platform of ["snowluma", "telegram"])
        check({ platform }, read && platforms.includes(platform));
      for (const value of [dm, group, tg(77), tg(-77), tg(-77, 12)]) {
        const allowed = platforms.includes(value.platform);
        check(value, read && allowed);
        check({ ...value, mode: "muted", duration: null }, !read && allowed);
        check({ ...value, mode: "muted", duration: 120 }, !read && allowed);
        check({ ...value, mode: "normal" }, !read && allowed);
        check({ ...value, mode: "normal", duration: null }, false);
        check(
          { ...value, mode: "mentions_only" },
          !read && allowed && (value === group || value.target.chat_id < 0),
        );
        for (const duration of [0, -1, 0.5, 2 ** 31, "1", false])
          check({ ...value, mode: "muted", duration }, false);
        for (const extra of [
          { email: "private" },
          { mandatory: true },
          { contains: "x" },
          { note: "x" },
          { mode: "unknown" },
        ])
          check({ ...value, ...(!read ? { mode: "muted" } : {}), ...extra }, false);
      }
      for (const invalid of [
        qq({ group_id: 77, user_id: 77 }),
        qq({ group_id: 0 }),
        qq({ chat_id: 77 }),
        qq({}),
        tg(0),
        tg(-77, -1),
        tg(2 ** 52),
        { platform: "all", target: {} },
      ]) {
        check({ ...invalid, ...(!read ? { mode: "muted" } : {}) }, false);
      }
    }
  }
});

test("preferences disclose only owner coverage, preserve native IDs, and honor duration and topic inheritance", (t) => {
  const ctx = loadConfig(configFile(t, config));
  const p = new NotificationPreferences(ctx);
  t.after(() => p.close());
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  assert.deepEqual(get(p), { defaults: { snowluma: "normal", telegram: "normal" }, overrides: [] });
  assert.equal(get(p, group).mandatory, "conditional");
  assert.equal(get(p, dm).mandatory, "always");
  assert.equal(get(p, qq({ user_id: 78 })).mandatory, "none");
  assert.equal(get(p, qq({ group_id: 78 })).mandatory, "conditional");
  assert.equal(get(p, tg(-77, 12)).mandatory, "conditional");
  assert.equal(get(p, tg(-77, 13)).mandatory, "none");
  assert.equal(get(p, tg(-77)).mandatory, "conditional");
  assert.equal(get(p, tg(77)).mandatory, "always");
  assert.equal(set(p, group, "mentions_only").expires_at, new Date(now + 86400000).toISOString());
  assert.equal(get(p, dm).mode, "normal");
  assert.equal(set(p, dm, "muted", null).expires_at, null);
  set(p, tg(-77), "muted", null);
  const topic = tg(-77, 12);
  assert.deepEqual(get(p, topic).inherited_from, { chat_id: -77 });
  set(p, topic, "mentions_only", 2);
  assert.equal(p.mode(topic), "mentions_only");
  assert.equal(get(p, { platform: "telegram" }).overrides.length, 2);
  assert.deepEqual(
    get(p)
      .overrides.map((o) => o.conversation_id)
      .sort(),
    ["snowluma:dm:77", "snowluma:group:77", "telegram:group:-77", "telegram:group:-77:thread:12"],
  );
  assert.doesNotMatch(JSON.stringify(get(p)), /private|230|example|contains|owner@/);
  now += 2000;
  assert.equal(p.mode(topic), "muted");
  assert.equal(get(p, topic).expires_at, null);
  assert.equal(get(p, { platform: "telegram" }).overrides.length, 1);
  set(p, tg(-77), "normal");
  assert.equal(p.mode(topic), "normal");
  now += 86400000;
  assert.equal(get(p, group).mode, "normal");
  assert.equal(get(p).overrides.length, 1);
  assert.equal(get(p, dm).mode, "muted");
  set(p, dm, "normal");
  assert.deepEqual(get(p).overrides, []);
});

test("restarts isolate preferences by platform account and reject untrusted databases", (t) => {
  const file = configFile(t, config);
  function open(data = config) {
    writeFileSync(file, JSON.stringify(data));
    return new NotificationPreferences(loadConfig(file));
  }
  const p = open();
  set(p, dm, "muted", null);
  set(p, tg(77));
  p.close();
  const restored = open();
  assert.equal(restored.mode(dm), "muted");
  assert.equal(restored.mode(tg(77)), "muted");
  restored.close();
  const other = open({ ...config, snowluma: { ...config.snowluma, selfId: 100 } });
  assert.equal(other.mode(dm), "normal");
  assert.equal(other.mode(tg(77)), "muted");
  other.close();
  const otherDot = open({
    ...config,
    mandatory: { ...config.mandatory, email: { ...email, dot: "other@example.com" } },
  });
  assert.equal(get(otherDot).overrides.length, 2);
  otherDot.close();
  const db = join(loadConfig(file).dir, "notifications.sqlite");
  assert.equal(statSync(db).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(db, "latin1"), /private-filter|keep-this-private|example.com/);
  chmodSync(db, 0o644);
  assert.throws(() => open(), /自主通知偏好/);
  chmodSync(db, 0o600);
  writeFileSync(db, "not sqlite");
  assert.throws(() => open(), /自主通知偏好/);
  assert.equal(readFileSync(db, "utf8"), "not sqlite");
});

test("configuration edits that preserve the recipient leave the preference store to the daemon", (t) => {
  const file = configFile(t, config);
  const ctx = loadConfig(file);
  new NotificationPreferences(ctx).close();
  const db = join(ctx.dir, "notifications.sqlite");
  chmodSync(db, 0o644);
  const draft = new Draft(file);
  draft.config.notifications.timeZone = "UTC";
  draft.save();
  assert.equal(loadConfig(file).config.notifications.timeZone, "UTC");
  assert.throws(() => new NotificationPreferences(ctx), /自主通知偏好/);
});

for (const via of ["daemon", "setup", "mandatory", "setup changing the recipient"]) {
  test("v1 overrides migrate once per account through " + via, (t) => {
    const old =
      via === "mandatory" || via === "setup changing the recipient"
        ? config
        : {
            ...config,
            mandatory: undefined,
            notifications: { ...config.notifications, email },
          };
    const file = configFile(t, old);
    const ctx = loadConfig(file);
    const original = readFileSync(file, "utf8");
    const seed = new NotificationPreferences(ctx);
    seed.close();
    const db = new DatabaseSync(join(ctx.dir, "notifications.sqlite"));
    db.exec("DROP TABLE account_preferences");
    const previous = createHash("sha256")
      .update(JSON.stringify(["snowluma", 99, email.dot.toLowerCase()]))
      .digest("hex");
    db.prepare("INSERT INTO preferences(owner,target,mode,expires) VALUES(?,?,?,?)").run(
      previous,
      JSON.stringify(dm.target),
      "muted",
      null,
    );
    db.close();
    if (via.startsWith("setup")) {
      const draft = new Draft(file);
      if (draft.config.mandatory) draft.config.mandatory.email.dot = "different@example.invalid";
      draft.save();
      if (via === "setup") assert.doesNotMatch(readFileSync(file, "utf8"), /example.com|smtp/);
    }
    const p = new NotificationPreferences(loadConfig(file));
    assert.equal(p.mode(dm), "muted");
    assert.equal(p.mode(tg(77)), "normal");
    set(p, dm, "normal");
    p.close();
    if (!via.startsWith("setup")) assert.equal(readFileSync(file, "utf8"), original);
    writeFileSync(file, original);
    const again = new NotificationPreferences(loadConfig(file));
    assert.equal(again.mode(dm), "normal");
    again.close();
  });
}
