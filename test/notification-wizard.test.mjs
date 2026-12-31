import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import test from "node:test";
import { loadConfig } from "../dist/config.js";
import { envPath, localSettings } from "../dist/credentials.js";
import { readGrant } from "../dist/gmail/cache.js";
import { Questions } from "../dist/prompts.js";
import { Draft } from "../dist/wizard-draft.js";
import { wizard } from "../dist/wizard.js";
import { config as gmail } from "./gmail-fixture.mjs";
import { configFile } from "./support.mjs";

const snowluma = { url: "ws://127.0.0.1:3001/", selfId: 12345, events: false };
const telegram = { botId: 67890, polling: true, events: false };
const email = {
  provider: "smtp",
  host: "smtp.example.invalid",
  port: 465,
  tls: "implicit",
  owner: "owner@example.invalid",
  username: "owner@example.invalid",
  dot: "dot@example.invalid",
  passwordEnv: "IMDOT_SMTP_PASSWORD",
  includeText: true,
  sentCopy: "bcc-owner",
};
const mandatory = { email, rules: [{ message_type: "private", contains: "important" }] };
const both = ["snowluma", "telegram"];
const smtp = [
  "smtp",
  email.host,
  "implicit",
  "465",
  email.owner,
  null,
  "fixture-only",
  email.dot,
  "bcc-owner",
  true,
];

// Drive the interactive review only. All saves use the offline check and an isolated config directory.
function session(t, original) {
  const file = configFile(t, { version: 1, snowluma, telegram, ...original }) + (original ? "" : ".new");
  const output = [],
    menus = [],
    selections = [];
  t.mock.property(process, "env", {});
  t.mock.getter(process, "stdin", () => ({ isTTY: true }));
  t.mock.method(console, "log", (text) => output.push(text));
  let answers;
  function next(message, initial) {
    assert.ok(answers.length, "未预期的问题 " + message);
    return answers.shift() ?? initial;
  }
  function select(message, choices, initial) {
    const values = choices.filter((item) => !item.disabled).map((item) => item.value);
    if (message === "下一步") menus.push({ values, initial });
    if (message.includes("自主通知")) selections.push({ values, initial });
    const answer = next(message, initial);
    for (const value of [answer].flat()) assert.ok(values.includes(value), message + " · " + value);
    return answer;
  }
  t.mock.method(Questions.prototype, "choose", select);
  t.mock.method(Questions.prototype, "multi", select);
  t.mock.method(Questions.prototype, "yes", (message, initial = false) => {
    const answer = next(message, initial);
    assert.equal(typeof answer, "boolean", message);
    return answer;
  });
  t.mock.method(Questions.prototype, "ask", (message, schema, _, initial) =>
    schema.parse(next(message, initial)),
  );
  t.mock.method(Questions.prototype, "credential", (message, validate) => {
    const value = next(message);
    assert.equal(validate(value), true);
    return value;
  });
  async function save(...steps) {
    answers = [...(existsSync(file) ? [true] : []), ...steps, "save"];
    await wizard(file);
    assert.deepEqual(answers, []);
    return loadConfig(file).config;
  }
  return { file, save, menus, selections, output };
}

test("首次接入仅开启 QQ 通知中心并独立选择预览", async (t) => {
  const { file, save, menus, selections, output } = session(t);
  const initial = await save(
    "qq",
    "stdio",
    null,
    "12345",
    "local-only-token",
    "done",
    false,
    false,
    "notifications",
    ["snowluma"],
  );
  assert.equal(menus[0].initial, "save");
  assert.deepEqual(selections, [{ values: ["snowluma"], initial: [] }]);
  assert.deepEqual(initial.notifications, { platforms: ["snowluma"] });
  assert.equal(initial.mandatory, undefined);
  assert.equal(initial.snowluma.events, false);
  const path = envPath(file);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(localSettings(readFileSync(path, "utf8")).IMDOT_SMTP_PASSWORD, undefined);
  const log = output.join("\n");
  assert.match(log, /自主通知.*已开启.*QQ.*全部入站消息/);
  assert.match(log, /imdot\.notification/);
  assert.match(log, /正文预览.*关闭/);
  assert.doesNotMatch(log + readFileSync(file, "utf8"), /fixture-only|local-only-token/);

  const edited = await save("notificationPreview", "on");
  assert.deepEqual(edited.notifications, { platforms: ["snowluma"], includeText: true });
  assert.equal(edited.mandatory, undefined);
  assert.match(output.join("\n"), /正文预览.*已开启/);
});

test("沿用首次强制通知流程和默认保存选项，新增平台不会开启自主通知", async (t) => {
  const { save, menus, selections } = session(t);
  const qq = ["qq", "stdio", null, "12345", "local", "done", false];
  const first = await save(...qq, true, ...smtp, "private", "", "important", false);
  assert.deepEqual(first.mandatory, mandatory);
  assert.equal(first.notifications, undefined);
  assert.equal(menus[0].initial, "save");
  const added = await save("telegram", "67890:local", [], true, false);
  assert.deepEqual(added.mandatory, mandatory);
  assert.equal(added.notifications, undefined);
  assert.deepEqual(selections, []);
});

test("通知中心和强制规则可独立启用、关闭及重建", async (t) => {
  const { save, menus, selections } = session(t, { mandatory });
  const shared = await save("notifications", both);
  assert.deepEqual(menus[0], {
    initial: "mcp",
    values: [
      "check",
      "save",
      "mcp",
      "qq",
      "telegram",
      "reads",
      "botReads",
      "events",
      "email",
      "remove",
      "rules",
      "disable",
      "cancel",
      "notifications",
    ],
  });
  assert.equal(menus[1].initial, "save");
  assert.deepEqual(selections, [{ values: both, initial: [] }]);
  assert.deepEqual(shared.mandatory, mandatory);
  assert.deepEqual(shared.notifications, { platforms: both });
  assert.equal(shared.telegram.events, false);
  const autonomous = await save("disable");
  assert.equal(autonomous.mandatory, undefined);
  assert.deepEqual(autonomous.notifications, { platforms: both });
  const restored = await save("email", ...smtp, "qq", "private", "", "important", false);
  assert.deepEqual(restored, shared);
  const owner = await save("notifications", []);
  assert.deepEqual(selections.at(-1), { values: both, initial: both });
  assert.equal(owner.notifications, undefined);
  assert.deepEqual(owner.mandatory, mandatory);
  assert.equal((await save("disable")).mandatory, undefined);
});

test("通知中心只列出可接收入站消息的账号，清空平台时关闭", async (t) => {
  const { file, save, menus, selections } = session(t, {
    snowluma: { ...snowluma, selfId: undefined },
    telegram: { ...telegram, polling: false },
  });
  await save("telegram", "67890:local", [], true, false);
  assert.ok(!menus[0].values.includes("notifications"));
  assert.ok(!menus[0].values.includes("email"));
  const saved = await save("notifications", [], "notifications", ["telegram"], "notifications", []);
  assert.deepEqual(selections[0], { values: ["telegram"], initial: [] });
  assert.equal(saved.snowluma.selfId, undefined);
  assert.equal(saved.notifications, undefined);
  assert.equal(saved.mandatory, undefined);
  assert.equal(localSettings(readFileSync(envPath(file), "utf8")).IMDOT_SMTP_PASSWORD, undefined);
});

test("QQ 缺少登录号时只给 Telegram 添加规则，移除平台时同步清理规则", async (t) => {
  const { save } = session(t, {
    snowluma: { ...snowluma, selfId: undefined },
    notifications: { platforms: ["telegram"] },
  });
  const shared = await save("email", ...smtp, "message", "-100", "", "", false, false);
  assert.deepEqual(shared.mandatory, { email, rules: [{ telegram: "message", chat_id: -100 }] });
  assert.deepEqual(shared.notifications, { platforms: ["telegram"] });
  const removed = await save("remove", "telegram", true);
  assert.equal(removed.mandatory, undefined);
  assert.equal(removed.notifications, undefined);
});

test("Gmail 授权和服务商切换仅用于强制邮件", async (t) => {
  const { file, save } = session(t, { notifications: { platforms: both } });
  const { clientId, owner } = gmail;
  const grant = {
    clientId,
    owner,
    subject: "local",
    clientSecret: "local-secret",
    accessToken: "local-access",
    refreshToken: "local-refresh",
    expiresAt: 123456,
  };
  const draft = new Draft(file);
  draft.login = { provider: "gmail", clientId, owner, cache: JSON.stringify(grant) };
  draft.setMandatory({ email: gmail, rules: mandatory.rules });
  draft.save();
  assert.deepEqual(readGrant(loadConfig(file), gmail).data, grant);
  const kept = await save("email", "gmail", true, null, true, true);
  assert.deepEqual(kept.mandatory.email, { ...gmail, includeText: true });
  const switched = await save("email", ...smtp, true);
  assert.deepEqual(switched.notifications, { platforms: both });
  assert.deepEqual(switched.mandatory, mandatory);
  assert.doesNotMatch(readFileSync(file, "utf8"), /local-secret|local-access|local-refresh|fixture-only/);
});

test("移除最后一条强制规则后保留其他平台的通知中心范围", async (t) => {
  const { save, selections } = session(t, { mandatory, notifications: { platforms: both } });
  const single = await save("remove", "snowluma", true);
  assert.equal(single.snowluma, undefined);
  assert.equal(single.mandatory, undefined);
  assert.deepEqual(single.notifications, { platforms: ["telegram"] });
  const added = await save("qq", null, "12345", "local", "done", "notifications", null);
  assert.deepEqual(selections[0], { values: both, initial: ["telegram"] });
  assert.deepEqual(added.notifications, single.notifications);
  const removed = await save("remove", "telegram", true);
  assert.equal(removed.notifications, undefined);
  assert.equal(removed.mandatory, undefined);
});

test("换号仅取消对应自主通知，同一机器人的凭据更新保留长轮询且不打开事件", async (t) => {
  const { save } = session(t, { mandatory, notifications: { platforms: both } });
  const qq = await save("qq", null, "12346", "new-qq", "done");
  assert.deepEqual(qq.notifications, { platforms: ["telegram"] });
  assert.deepEqual(qq.mandatory, mandatory);
  const token = await save("telegram", "67890:new", [], false);
  assert.deepEqual(token, qq);
  assert.equal(token.telegram.polling, true);
  assert.equal(token.telegram.events, false);
  const bot = await save("telegram", "67891:other", [], false);
  assert.equal(bot.telegram.polling, false);
  assert.equal(bot.notifications, undefined);
  assert.deepEqual(bot.mandatory, mandatory);
});

test("通知预览和强制邮件预览由各自的设置控制", async (t) => {
  const original = { ...mandatory, email: { ...email, includeText: false } };
  const { save, output } = session(t, { mandatory: original, notifications: { platforms: both } });
  const enabled = await save("notificationPreview", "on");
  assert.deepEqual(enabled.mandatory, original);
  assert.deepEqual(enabled.notifications, { platforms: both, includeText: true });
  assert.match(output.join("\n"), /自主通知正文预览.*已开启.*50 字/);
  const edited = await save("notifications", ["snowluma"]);
  assert.deepEqual(edited.notifications, { platforms: ["snowluma"], includeText: true });
  const alone = await save("disable");
  assert.deepEqual(alone.notifications, {
    platforms: ["snowluma"],
    includeText: true,
  });
  const disabled = await save("notificationPreview", "off");
  assert.equal(disabled.notifications.includeText, false);
});

test("QQ 申请授权可按分类打开，默认读取和原有通知设置完整保留", async (t) => {
  const { save } = session(t, { mandatory, notifications: { platforms: both } });
  const initial = await save(
    "qq",
    null,
    "12345",
    "local",
    "好友与群申请",
    ["set_friend_add_request"],
    "done",
    "reads",
    "select",
    "好友与群申请",
    ["list_pending_requests"],
    "done",
  );
  assert.deepEqual(initial.snowluma.writes, ["set_friend_add_request"]);
  assert.equal(initial.snowluma.reads.length, 54);
  assert.ok(initial.snowluma.reads.includes("list_pending_requests"));
  assert.ok(initial.snowluma.reads.includes("get_msg"));
  assert.deepEqual(initial.mandatory, mandatory);
  assert.deepEqual(initial.notifications, { platforms: both });
  const next = await save("reads", "extended");
  assert.equal(next.snowluma.reads.length, 95);
  assert.deepEqual(next.snowluma.writes, initial.snowluma.writes);
  const restored = await save("reads", "all");
  assert.equal(restored.snowluma.reads, undefined);
  assert.deepEqual(restored.mandatory, mandatory);
});

test("缩略图单独开启，时区与预览设置在修改邮箱和重建强制规则时保留", async (t) => {
  const { save, output } = session(t, { mandatory, notifications: { platforms: both, includeText: false } });
  const initial = await save("notificationMedia", null);
  assert.equal(initial.notifications.includeMedia, false);
  const enabled = await save("notificationMedia", true, "notificationTimeZone", "Asia/Tokyo");
  assert.equal(enabled.notifications.includeMedia, true);
  assert.equal(enabled.notifications.timeZone, "Asia/Tokyo");
  assert.match(output.join("\n"), /缩略图可能含有文字.*保存副本/);
  assert.match(output.join("\n"), /缩略图.*已开启.*Asia\/Tokyo/);
  const alone = await save("disable", "notifications", ["snowluma"]);
  assert.deepEqual(alone.notifications, {
    platforms: ["snowluma"],
    includeText: false,
    includeMedia: true,
    timeZone: "Asia/Tokyo",
  });
  const disabled = await save(
    "email",
    ...smtp,
    "qq",
    "private",
    "",
    "important",
    false,
    "notificationMedia",
    false,
  );
  assert.deepEqual(disabled.mandatory, mandatory);
  assert.deepEqual(disabled.notifications, {
    platforms: ["snowluma"],
    includeText: false,
    includeMedia: false,
    timeZone: "Asia/Tokyo",
  });
});
