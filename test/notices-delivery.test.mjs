import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { key, localSmtp, mailText, password, verifySigned, webhook } from "./notifications.mjs";
import { daemonReady, group, peer, self, snowFixture, status, token } from "./snowluma.mjs";
import { configFile, freePort, httpFrontend, post, until } from "./support.mjs";
import { localTls } from "./tls.mjs";

test("模拟 QQ 通知同时触发签名回调和脱敏邮件，取消订阅后邮件仍独立投递", async (t) => {
  const snow = await snowFixture(t);
  const cert = localTls(t);
  const hook = await webhook(t, cert.tls);
  const mail = await localSmtp(t, cert.tls);
  const port = await freePort();
  const poke = { notice_type: "notify", sub_type: "poke", group_id: group };
  const file = configFile(t, {
    version: 1,
    mcp: { port },
    snowluma: snow.config,
    mandatory: {
      email: { ...mail.config, includeText: true },
      rules: [
        { ...poke, target_self: true },
        { ...poke, target_id: self },
      ],
    },
  });
  const env = {
    IMDOT_SMTP_PASSWORD: password,
    NODE_OPTIONS: cert.client + " --import=" + new URL("./loopback-hook.mjs", import.meta.url).href,
  };
  const daemon = await daemonReady(t, file, env);
  const front = await httpFrontend(t, file);
  const params = {
    name: "snowluma.poke",
    arguments: { group_id: group, target_self: true },
    delivery: { mode: "webhook", url: hook.url },
  };
  const response = await post(port, "events/subscribe", {
    ...params,
    delivery: { ...params.delivery, secret: key(3) },
  });
  assert.ok(response.body.result, JSON.stringify(response.body.error));
  const { id } = response.body.result;
  await daemon.stop();
  const restarted = await daemonReady(t, file, env);
  assert.equal((await status(t, file)).events.subscriptions, 1);
  const data = { ...poke, self_id: self, user_id: peer, target_id: self };
  const packet = {
    ...data,
    post_type: "notice",
    time: 1770000000,
    flag: "PRIVATE_REQUEST",
    suffix: "PRIVATE_SUFFIX",
    action_img_url: "https://private.invalid/",
    access_token: token,
  };
  snow.send({ ...packet, self_id: self + 1 });
  snow.send({ ...packet, user_id: self });
  snow.send({ ...packet, post_type: "request", request_type: "group" });
  snow.send({ ...packet, target_id: peer });
  snow.send(packet);
  await until(() => hook.events.length === 1 && mail.mails.length === 1, "戳一戳同时投递");
  const callback = hook.events[0];
  verifySigned(callback, id, key(3));
  assert.equal(callback.body.name, params.name);
  assert.equal(callback.body.timestamp, new Date(packet.time * 1000).toISOString());
  assert.deepEqual(callback.body.data, data);
  const dir = join(dirname(file), ".imdot");
  const store = readdirSync(dir).find((name) => name.startsWith("subscriptions-"));
  const saved = readFileSync(join(dir, store), "utf8");
  assert.doesNotMatch(saved, /PRIVATE_|target_id|action_img_url|suffix/);
  assert.deepEqual((await post(port, "events/unsubscribe", params)).body.result, {});
  snow.send({ ...packet, time: packet.time + 1 });
  await until(() => mail.mails.length === 2, "取消订阅后的独立邮件");
  const counters = await status(t, file);
  assert.equal(counters.events.subscriptions, 0);
  assert.equal(counters.events.accepted, 1);
  assert.equal(counters.mandatory.attempts, 2);
  assert.equal(hook.events.length, 1);
  for (const item of mail.mails) {
    const text = mailText(item);
    assert.match(text, /戳了戳 本人/);
    assert.doesNotMatch(text, /10203|23456|34567|PRIVATE_|private\.invalid/);
  }
  const output = JSON.stringify([
    daemon.capture,
    restarted.capture,
    front.capture,
    counters,
    callback.body,
    mail.mails.map(mailText),
  ]);
  for (const secret of [key(3), password, token, "PRIVATE_", hook.url]) assert.ok(!output.includes(secret));
});
