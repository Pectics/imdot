// Deliberately separate from the offline test suite. No message payload, account
// number or credential is written to this process's stdout, stderr or config.
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig, wsUrl } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";

const cli = resolve("dist/cli.js");
const children = [],
  clients = [];
const env = { IMDOT_MCP_TOKEN: randomBytes(32).toString("base64url") };

let stage = "配置",
  errorCode = "",
  dir;

function run(cmd, file, ...extra) {
  const proc = fork(cli, [cmd, "-c", file, ...extra], {
    env: cmd === "daemon" ? {} : env,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  children.push(proc);
  proc.stderr.on("data", (bytes) => {
    // Only render an allowlisted transport code. Never print raw errors, even on failure.
    const line = bytes.toString();
    const code = line.match(/（(HTTP \d{3}|[A-Z0-9_]{2,64})）/);
    if (code) errorCode = code[1];
    else if (line.includes("无法读取 snowluma.tokenFile")) errorCode = "TOKEN_FILE_UNREADABLE";
    else if (line.includes("令牌应为")) errorCode = "INVALID_TOKEN_FORMAT";
    else if (line.includes("超时")) errorCode = "TIMEOUT";
    else if (line.includes("SnowLuma 拒绝")) errorCode = "ACTION_REJECTED";
    else if (line.includes("QQ 状态异常")) errorCode = "OFFLINE";
    else if (line.includes("不匹配")) errorCode = "INVALID_LOGIN_RESPONSE";
    else if (line.includes("将自动重连")) errorCode = "CONNECTION_FAILED";
  });
  return proc;
}

async function waitFor(proc, probe) {
  const deadline = Date.now() + 13_000;
  while (Date.now() < deadline && proc.exitCode === null && !errorCode) {
    try {
      if (await probe()) return;
    } catch {
      /* Waiting for the local socket. */
    }
    await delay(25);
  }
  throw new Error();
}

async function main() {
  const url = wsUrl.parse(process.env.IMDOT_LIVE_URL);
  const tokenFile = process.env.IMDOT_LIVE_TOKEN_FILE;
  if (new URL(url).protocol !== "wss:" || !tokenFile || !isAbsolute(tokenFile)) throw new Error();
  dir = mkdtempSync(resolve(".test-live-"));
  const file = join(dir, "imdot.json");
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      mcp: { port },
      snowluma: { url, tokenFile, events: false, writes: [] },
    }),
    { mode: 0o600, flag: "wx" },
  );
  const ctx = loadConfig(file);
  if (ctx.config.mandatory || ctx.config.snowluma.events || ctx.config.snowluma.writes.length)
    throw new Error();
  stage = "WSS / get_login_info / get_status";
  const daemon = run("daemon", file);
  await waitFor(daemon, async () => (await rpc(ctx, "status")).snowluma.state === "ready");
  console.log("PASS  WSS · get_login_info · get_status");
  const endpoint = new URL("http://127.0.0.1:" + port + "/mcp");
  for (const transport of ["stdio", "http"]) {
    stage = "MCP " + transport;
    const client = new Client({ name: "imdot-readonly", version: "1" });
    clients.push(client);
    if (transport === "http") {
      const http = run("mcp", file, "--transport", "http");
      await waitFor(http, async () => (await fetch(endpoint)).status === 401);
    }
    const connection =
      transport === "stdio"
        ? new StdioClientTransport({
            command: process.execPath,
            args: [cli, "mcp", "-c", file],
            env: {},
            stderr: "ignore",
          })
        : new StreamableHTTPClientTransport(endpoint, {
            requestInit: { headers: { Authorization: "Bearer " + env.IMDOT_MCP_TOKEN } },
          });
    await client.connect(connection);
    const catalog = await client.listTools();
    if (
      client.getServerCapabilities().events ||
      !catalog.tools.every((tool) => tool.annotations?.readOnlyHint)
    )
      throw new Error();
    const result = await client.callTool({ name: "snowluma_get_status", arguments: {} });
    if (
      result.isError ||
      result.structuredContent?.data?.online !== true ||
      result.structuredContent?.data?.good !== true
    )
      throw new Error();
    console.log("PASS  MCP " + transport + " · tools/list · snowluma_get_status");
    await client.close();
  }
}

try {
  await main();
} catch {
  console.error("FAIL  " + stage + (errorCode ? " · " + errorCode : ""));
  process.exitCode = 1;
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  await Promise.allSettled(
    children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode) return;
      const stopped = once(child, "close");
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 2500);
      try {
        await stopped;
      } finally {
        clearTimeout(force);
      }
    }),
  );
  if (dir) rmSync(dir, { recursive: true, force: true });
}
