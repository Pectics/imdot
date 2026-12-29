import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:https";
import test from "node:test";
import { loadConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { key, verifySigned } from "./notifications.mjs";
import { daemonReady, incoming, snowFixture } from "./snowluma.mjs";
import { configFile, until } from "./support.mjs";
import { localTls } from "./tls.mjs";

test("SIGTERM 后仍等待已发出的 webhook，503 重试保持事件 ID 和原始正文", async (t) => {
  const snow = await snowFixture(t);
  const cert = localTls(t);
  const requests = [];
  let held;
  const server = createServer(cert.tls, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(raw);
    requests.push({ headers: req.headers, body, raw });
    if (body.type === "verification") res.end(JSON.stringify({ challenge: body.challenge }));
    else if (!held) held = res;
    else res.writeHead(204).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const file = configFile(t, { version: 1, snowluma: snow.config });
  const ctx = loadConfig(file);
  const daemon = await daemonReady(t, file, {
    NODE_OPTIONS: cert.client + " --import=" + new URL("./loopback-hook.mjs", import.meta.url).href,
  });
  const url = "https://callback.imdot.test:" + server.address().port + "/PRIVATE_CALLBACK";
  const { id } = await rpc(ctx, "events/subscribe", {
    name: "snowluma.private_message",
    delivery: { mode: "webhook", url, secret: key(1) },
  });
  snow.send(incoming(-123, "PRIVATE_DRAIN_MESSAGE", true));
  await until(() => !!held, "first event in flight");
  daemon.proc.kill("SIGTERM");
  await until(async () => {
    try {
      await rpc(ctx, "status");
      return false;
    } catch (error) {
      assert.match(error.message, /正在停止/);
      return true;
    }
  }, "daemon draining");
  assert.equal(held.destroyed, false);
  held.writeHead(503).end();
  const result = await daemon.done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests.length, 3);
  for (const item of requests) verifySigned(item, id, key(1));
  assert.equal(requests[1].raw, requests[2].raw);
  assert.notEqual(requests[1].headers["webhook-signature"], requests[2].headers["webhook-signature"]);
  assert.doesNotMatch(result.stderr, /PRIVATE_|callback\.imdot\.test|whsec_/);
});
