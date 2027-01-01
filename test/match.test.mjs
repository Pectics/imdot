import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { child, configFile } from "./support.mjs";
import { incoming, peer, self } from "./snowluma.mjs";
import { loadConfig } from "../dist/config.js";

const sample = (file) => JSON.parse(readFileSync("examples/" + file + ".json", "utf8"));
const run = (t, file, input) => child(t, "match", file, [], {}, JSON.stringify(input)).done;

test("match directs notification center queries to the live conversation settings tool", async (t) => {
  const file = configFile(t, sample("dot-notifications"));
  const { event } = sample("qq-event");
  const result = await run(t, file, { event, subscription: { name: "imdot.notification", arguments: {} } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /imdot_get_notification_settings/);
  assert.doesNotMatch(result.stdout + result.stderr, /周三|10001/);
  assert.equal(existsSync(join(dirname(file), ".imdot")), false);
});

test("public examples are valid, match is local and the two paths can disagree", async (t) => {
  for (const name of readdirSync("examples").filter((f) => f.endsWith(".json") && !f.endsWith("-event.json")))
    assert.ok(loadConfig("examples/" + name));
  const file = configFile(t, sample("chatgpt"));
  const result = await run(t, file, [sample("qq-event"), sample("telegram-event")]);
  assert.equal(result.code, 0, result.stderr);
  const [qq, telegram] = JSON.parse(result.stdout);
  assert.deepEqual(qq.mandatory, { matchedRules: [1], wouldSend: true });
  assert.deepEqual(qq.events, { enabled: true, wouldMatch: false });
  assert.deepEqual(telegram.mandatory, { matchedRules: [3], wouldSend: true });
  assert.deepEqual(telegram.events, { enabled: true, wouldMatch: true });
  assert.equal(existsSync(join(dirname(file), ".imdot")), false);
  assert.doesNotMatch(result.stdout + result.stderr, /周三|dot@example|10001|7000123456|紧急/);
});

test("match uses ordered native inputs, accounts for overlapping rules and never echoes event secrets", async (t) => {
  const config = sample("notifications");
  config.snowluma = { ...config.snowluma, selfId: self, events: false };
  config.mandatory.rules = [
    { message_type: "private" },
    { message_type: "private", user_id: peer },
    { notice_type: "friend_recall" },
  ];
  const file = configFile(t, config);
  const msg = incoming(-21, "SECRET_SAMPLE", true);
  const recall = {
    event: {
      time: 1770000001,
      post_type: "notice",
      notice_type: "friend_recall",
      user_id: peer,
      self_id: self,
      message_id: -21,
    },
  };
  const result = await run(t, file, [recall, { event: msg }, recall, { event: { ...msg, user_id: self } }]);
  assert.equal(result.code, 0, result.stderr);
  const items = JSON.parse(result.stdout);
  assert.equal(items[0].ignored, true);
  assert.deepEqual(items[1].mandatory, { matchedRules: [1, 2], wouldSend: true });
  assert.equal(items[1].events.enabled, false);
  assert.equal(items[2].name, "snowluma.friend_recall");
  assert.deepEqual(items[2].mandatory.matchedRules, [3]);
  assert.equal(items[3].ignored, true);
  assert.doesNotMatch(result.stdout, /SECRET_SAMPLE/);
  for (const invalid of [
    [],
    { event: msg, subscription: { name: "unknown" } },
    { event: msg, subscription: { name: "snowluma.private_message", delivery: { secret: "SECRET" } } },
    { event: { ...msg, update_id: 1 } },
  ]) {
    const error = await run(t, file, invalid);
    assert.equal(error.code, 1);
    assert.doesNotMatch(error.stderr + error.stdout, /SECRET/);
  }
});
