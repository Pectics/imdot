import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { localSmtp, mailText, password } from "./notifications.mjs";
import { daemonReady, incoming, snowFixture } from "./snowluma.mjs";
import { child, configFile, until } from "./support.mjs";
import { localTls } from "./tls.mjs";

test("status --check reflects an unavailable mail transport without disabling QQ", async (t) => {
  const snow = await snowFixture(t);
  const file = configFile(t, {
    version: 1,
    snowluma: { ...snow.config, events: false },
    mandatory: {
      email: {
        host: "127.0.0.1",
        port: 465,
        tls: "implicit",
        owner: "owner@example.invalid",
        dot: "dot@example.invalid",
      },
      rules: [{ message_type: "private" }],
    },
  });
  const daemon = await daemonReady(t, file, { IMDOT_SMTP_PASSWORD: "" });
  const checked = await child(t, "status", file, ["--check"]).done;
  assert.equal(checked.code, 1);
  const status = JSON.parse(checked.stdout);
  assert.equal(status.ready, false);
  assert.equal(status.snowluma.state, "ready");
  assert.equal(status.mandatory.available, false);
  assert.equal(status.mandatory.pending, 0);
  assert.doesNotMatch(JSON.stringify([daemon.capture, checked]), /example\.invalid|IMDOT_SMTP_PASSWORD/);
});

test("SIGTERM waits for both active and queued Mandatory mail before releasing the daemon", async (t) => {
  const snow = await snowFixture(t);
  const cert = localTls(t);
  const smtp = await localSmtp(t, cert.tls);
  smtp.hold = true;
  const file = configFile(t, {
    version: 1,
    snowluma: { ...snow.config, events: false },
    mandatory: {
      email: smtp.config,
      rules: [{ message_type: "private" }],
    },
  });
  const ctx = loadConfig(file);
  const daemon = await daemonReady(t, file, { IMDOT_SMTP_PASSWORD: password, NODE_OPTIONS: cert.client });
  assert.equal((await rpc(ctx, "status")).mandatory.available, true);
  for (let i = 1; i <= 5; i++) snow.send(incoming(-i, "private-payload-" + i, true));
  await until(
    async () => smtp.release.length === 2 && (await rpc(ctx, "status")).mandatory.queued === 3,
    "two active and three queued deliveries",
  );
  daemon.proc.kill("SIGTERM");
  // Wait for the signal handler to run before acknowledging the first two messages.
  await until(async () => {
    try {
      await rpc(ctx, "status");
      return false;
    } catch (error) {
      assert.match(error.message, /正在停止/);
      return true;
    }
  }, "daemon draining");
  assert.equal(daemon.proc.exitCode, null);
  smtp.hold = false;
  for (const release of smtp.release) release();
  const result = await daemon.done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(smtp.mails.length, 5);
  const delivered = smtp.mails.map((mail) => /private-payload-\d+/.exec(mailText(mail))?.[0]).sort();
  assert.deepEqual(
    delivered,
    Array.from({ length: 5 }, (_, index) => "private-payload-" + (index + 1)),
  );
  assert.doesNotMatch(result.stderr, /private-payload|fixture-password|停止投递|结果未知/);
});
