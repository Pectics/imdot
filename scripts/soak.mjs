// A closed, synthetic workload. No endpoint, credentials or accounts can be
// supplied to this script. Keep it separate from the short regression suite.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { localTls } from "../test/tls.mjs";
import { configFile, freePort, headers, httpFrontend, post, until } from "../test/support.mjs";
import { daemonReady, group, incoming, snowFixture } from "../test/snowluma.mjs";
import { key, localSmtp, mailText, password, verifySigned, webhook } from "../test/notifications.mjs";

const rounds = Number(process.env.IMDOT_SOAK_ROUNDS ?? 10);
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 500, "IMDOT_SOAK_ROUNDS must be 1–500");
const batch = 100;
const parallel = 16;

test("CLI · simultaneous QQ events, SMTP, signed HTTPS, concurrent MCP reads and restarts", async (t) => {
  const snow = await snowFixture(t);
  const tls = localTls(t);
  const mail = await localSmtp(t, tls.tls);
  const callbacks = await webhook(t, tls.tls);
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", port },
    snowluma: { ...snow.config, timeoutMs: 10000 },
    mandatory: { email: mail.config, rules: [{ message_type: "group", group_id: group }] },
  });
  const ctx = loadConfig(file);
  const daemon = await daemonReady(t, file, {
    IMDOT_SMTP_PASSWORD: password,
    NODE_OPTIONS: tls.client + " --import=" + new URL("../test/loopback-hook.mjs", import.meta.url).href,
  });
  let front = await httpFrontend(t, file);
  // Keep one client live through every front-end restart. Split each wave
  // between per-request 2026 metadata and the older JSON request format.
  const modern = new Client(
    { name: "imdot-soak", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  t.after(() => modern.close());
  await modern.connect(
    new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + port + "/mcp"), {
      requestInit: { headers: { Authorization: headers.Authorization }, redirect: "error" },
    }),
  );
  assert.equal(modern.getProtocolEra(), "modern");
  let modernCalls = 0;
  const secret = key(7);
  const sub = await post(port, "events/subscribe", {
    name: "snowluma.group_message",
    arguments: { at_self: true },
    delivery: { mode: "webhook", url: callbacks.url, secret },
  });
  const id = sub.body.result.id;
  const state = () => rpc(ctx, "status");
  const latencies = [];
  snow.respond = ({ action, params }, reply) => {
    assert.equal(action, "get_msg");
    reply({ message_id: params.message_id });
  };
  const started = performance.now();
  const marker = "synthetic-load-";
  for (let round = 0; round < rounds; round++) {
    if (round && round % 10 === 0) {
      const before = snow.opens;
      await front.stop();
      front = await httpFrontend(t, file);
      assert.equal(snow.opens, before);
    }
    if (round && round % 8 === 0) {
      const before = snow.opens;
      snow.disconnect();
      await until(async () => snow.opens > before && (await state()).ready, "QQ reconnect", 10000);
    }
    const first = round * batch + 1;
    const expected = new Set();
    for (let i = 0; i < batch; i++) {
      expected.add(first + i);
      snow.send(incoming(-(first + i), marker + (first + i)));
    }
    await Promise.all(
      Array.from({ length: parallel }, async (_, i) => {
        const start = performance.now();
        const request = {
          name: "snowluma_get_msg",
          arguments: { message_id: -(first + i) },
        };
        const result =
          i % 2 ? await modern.callTool(request) : (await post(port, "tools/call", request)).body.result;
        latencies.push(performance.now() - start);
        assert.equal(result?.structuredContent?.data?.message_id, -(first + i));
        if (i % 2) modernCalls++;
      }),
    );
    let status;
    await until(
      async () => {
        status = await state();
        return status.incoming === (round + 1) * batch && !status.mandatory.pending && !status.events.pending;
      },
      "both queues to drain",
      30000,
    );
    assert.equal(status.events.accepted, status.incoming);
    assert.equal(status.mandatory.accepted, status.incoming);
    assert.equal(status.calls.succeeded, (round + 1) * parallel);
    assert.equal(status.calls.failed + status.events.failed + status.mandatory.failed, 0);
    assert.equal(callbacks.events.length, batch);
    assert.equal(mail.mails.length, batch);
    assert.deepEqual(
      new Set(
        callbacks.events.map((item) => {
          verifySigned(item, id, secret);
          return -item.body.data.message_id;
        }),
      ),
      expected,
    );
    assert.deepEqual(
      new Set(mail.mails.map((item) => Number(mailText(item).match(/synthetic-load-(\d+)/)?.[1]))),
      expected,
    );
    assert.ok(!JSON.stringify([daemon.capture, front.capture, status]).includes(marker));
    mail.mails.length = callbacks.events.length = snow.calls.length = 0;
    if ((round + 1) % 10 === 0) t.diagnostic("verified " + status.incoming + " events on both paths");
  }
  const durationMs = Math.round(performance.now() - started);
  latencies.sort((a, b) => a - b);
  const summary = await state();
  t.diagnostic(
    JSON.stringify({
      messages: summary.incoming,
      emails: summary.mandatory.accepted,
      webhooks: summary.events.accepted,
      calls: summary.calls.succeeded,
      modernCalls,
      legacyCalls: summary.calls.succeeded - modernCalls,
      readP95Ms: Math.ceil(latencies[Math.ceil(latencies.length * 0.95) - 1]),
      connections: summary.snowluma.connections,
      durationMs,
    }),
  );
  await front.stop();
  await daemon.stop();
  for (const name of readdirSync(ctx.dir)) assert.ok(!readFileSync(join(ctx.dir, name)).includes(marker));
});
