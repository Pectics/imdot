import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const cli = resolve("dist/cli.js");
export const bearer = "imdot-only-for-local-fixtures-123456789";
export const headers = {
  Authorization: "Bearer " + bearer,
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

export function configFile(t, config) {
  const dir = mkdtempSync(resolve(".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "imdot.json");
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  return file;
}

// CLI fixtures need a concrete port in their config before spawning. Avoid
// common OS ephemeral ranges, where an unrelated outgoing socket or listen(0)
// could take it during startup. Give parallel test workers distinct sequences.
let portIndex = process.pid;
export async function freePort() {
  for (let i = 0; i < 32; i++) {
    portIndex = (portIndex + 4099) % 16384;
    const port = 14000 + portIndex;
    const net = createServer().listen(port, "127.0.0.1");
    try {
      await once(net, "listening");
    } catch (error) {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") continue;
      throw error;
    }
    await new Promise((resolve) => net.close(resolve));
    return port;
  }
  throw new Error("No available local fixture port");
}

export async function until(check, context, ms = 5000) {
  const deadline = Date.now() + ms;
  do {
    if (await check()) return;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail("Timed out waiting for " + context);
}

export function child(t, command, file, args = [], env = {}, input) {
  const proc = spawn(process.execPath, [cli, command, "--config", file, ...args], {
    env: { IMDOT_MCP_TOKEN: bearer, ...env },
    stdio: "pipe",
  });
  const capture = { stdout: "", stderr: "" };
  proc.stdout.setEncoding("utf8").on("data", (data) => {
    capture.stdout += data;
  });
  proc.stderr.setEncoding("utf8").on("data", (data) => {
    capture.stderr += data;
  });
  if (input !== undefined) proc.stdin.end(input);
  const done = once(proc, "close").then(([code, signal]) => ({ ...capture, code, signal }));
  async function stop() {
    if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGTERM");
    const kill = setTimeout(() => proc.kill("SIGKILL"), 4000);
    try {
      return await done;
    } finally {
      clearTimeout(kill);
    }
  }
  t.after(stop);
  return { proc, capture, done, stop };
}

export async function connect(t, file, port) {
  const url = new URL("http://127.0.0.1:" + (port || 1) + "/mcp");
  const client = new Client({ name: "imdot-fixture", version: "1" });
  const transport = port
    ? new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: headers.Authorization } },
      })
    : new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp", "-c", file, "--transport", "stdio"],
        env: {},
        stderr: "pipe",
      });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

export async function post(port, method, params = {}, options = {}) {
  const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
    ...options,
  });
  return { status: response.status, body: await response.json() };
}

export async function httpFrontend(t, file) {
  const server = child(t, "mcp", file, ["--transport", "http"]);
  await until(
    () => server.capture.stderr.includes("MCP 已启动") || server.proc.exitCode !== null,
    "HTTP ready",
  );
  assert.equal(server.proc.exitCode, null, server.capture.stderr);
  return server;
}
