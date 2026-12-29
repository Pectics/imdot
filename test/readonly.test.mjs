import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import assert from "node:assert/strict";
import test from "node:test";
import { localTls } from "./tls.mjs";

async function run(url, tokenFile, client) {
  const proc = spawn(process.execPath, [...(client ? [client] : []), "scripts/verify-readonly.mjs"], {
    env: {
      IMDOT_LIVE_URL: url,
      IMDOT_LIVE_TOKEN_FILE: tokenFile,
    },
  });
  let out = "";
  for (const stream of [proc.stdout, proc.stderr]) {
    stream.on("data", (data) => {
      out += data;
    });
  }
  const [code] = await once(proc, "close");
  assert.doesNotMatch(out, /private-QQ|9876543|FIXTURE_SECRET/);
  return { out, code };
}

test("opt-in regression uses only WSS and a Bearer header, without disclosing credentials or QQ data", async (t) => {
  const { dir, client, tls } = localTls(t);
  const token = "FIXTURE_SECRET_778899";
  const tokenFile = join(dir, "bearer");
  writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  const server = createServer(tls).listen(0, "127.0.0.1");
  await once(server, "listening");
  const ws = new WebSocketServer({ server });
  t.after(() => {
    ws.close();
    server.close();
  });
  const calls = [];
  let connections = 0;
  ws.on("connection", (client, req) => {
    connections++;
    assert.equal(req.url, "/ws");
    assert.equal(req.headers.authorization, "Bearer " + token);
    client.on("message", (raw) => {
      const { action, echo } = JSON.parse(raw);
      calls.push(action);
      const data =
        action === "get_login_info"
          ? { user_id: 9876543, nickname: "private-QQ" }
          : { online: true, good: true };
      client.send(JSON.stringify({ status: "ok", retcode: 0, data, echo }));
    });
  });
  const url = "wss://127.0.0.1:" + server.address().port + "/ws";
  const bad = await run(url, tokenFile);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /SELF_SIGNED/);
  assert.equal(connections, 0);
  const good = await run(url, tokenFile, client);
  assert.equal(good.code, 0, good.out);
  for (const transport of ["stdio", "http"])
    for (const version of ["2025-11-25", "2026-07-28"])
      assert.ok(good.out.includes("PASS  MCP " + transport + " · " + version));
  assert.equal(connections, 1);
  assert.deepEqual(calls, ["get_login_info", ...Array(5).fill("get_status")]);
});

test("live probe rejects plain WS, checks names before auth, and refuses to follow redirects", async (t) => {
  const otherName = localTls(t, "DNS:other.invalid");
  const matching = localTls(t);
  const tokenFile = join(matching.dir, "bearer");
  writeFileSync(tokenFile, "FIXTURE_SECRET_REDIRECT", { mode: 0o600 });
  const upgrades = [];
  for (const cert of [otherName, matching]) {
    const server = createServer(cert.tls).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.close();
    });
    const base = "wss://127.0.0.1:" + server.address().port;
    server.on("upgrade", (req, socket) => {
      upgrades.push(req.url);
      socket.end("HTTP/1.1 302 Found\r\nLocation: " + base + "/second\r\nContent-Length: 0\r\n\r\n");
    });
    const url = base + "/ws";
    const result = await run(url, tokenFile, cert.client);
    assert.equal(result.code, 1);
    if (cert === otherName) {
      assert.match(result.out, /ERR_TLS_CERT_ALTNAME_INVALID/);
      assert.deepEqual(upgrades, []);
      const plain = await run(url.replace("wss:", "ws:"), tokenFile, cert.client);
      assert.equal(plain.code, 1);
      assert.match(plain.out, /FAIL  配置/);
    } else {
      assert.match(result.out, /HTTP 302/);
      assert.deepEqual(upgrades, ["/ws"]);
    }
  }
});
