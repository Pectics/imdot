// Deliberately separate from the offline test suite. No message payload, account
// number or credential is printed. The temporary config may pin a numeric ID but never includes a token.
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernHTTP,
} from "@modelcontextprotocol/client";
import { StdioClientTransport as ModernStdio } from "@modelcontextprotocol/client/stdio";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseArgs } from "node:util";
import { loadConfig, snowToken, wsUrl } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { outbound } from "../dist/proxy.js";

const cli = resolve("dist/cli.js");
const children = [],
  clients = [];
const credentials = {};
const env = { IMDOT_MCP_TOKEN: randomBytes(32).toString("base64url") };

let stage = "配置",
  errorCode = "",
  dir;

function run(cmd, file, ...extra) {
  const proc = fork(cli, [cmd, "-c", file, ...extra], {
    env: cmd === "daemon" ? credentials : env,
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
  const network = outbound();
  network.install();
  Object.assign(credentials, network.environment());
  const { values } = parseArgs({ options: { config: { type: "string", short: "c" } } });
  let snowluma;
  if (values.config) {
    const source = loadConfig(values.config);
    const qq = source.config.snowluma;
    if (!qq?.selfId || new URL(qq.url).protocol !== "wss:") throw new Error();
    credentials.IMDOT_SNOWLUMA_TOKEN = snowToken(source.file, qq);
    snowluma = { url: qq.url, selfId: qq.selfId };
  } else {
    const url = wsUrl.parse(process.env.IMDOT_LIVE_URL);
    const tokenFile = process.env.IMDOT_LIVE_TOKEN_FILE;
    if (new URL(url).protocol !== "wss:" || !tokenFile || !isAbsolute(tokenFile)) throw new Error();
    snowluma = { url, tokenFile };
  }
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
      snowluma: { ...snowluma, events: false, writes: [] },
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
    if (transport === "http") {
      const http = run("mcp", file, "--transport", "http");
      await waitFor(http, async () => (await fetch(endpoint)).status === 401);
    }
    // Pin each era so a fallback cannot be reported as a successful modern call.
    const implementations = [
      { version: "2025-11-25", Client, Stdio: StdioClientTransport, HTTP: StreamableHTTPClientTransport },
      { version: "2026-07-28", Client: ModernClient, Stdio: ModernStdio, HTTP: ModernHTTP },
    ];
    for (const impl of implementations) {
      stage = "MCP " + transport + " · " + impl.version;
      const modern = impl.Client === ModernClient;
      const client = new impl.Client(
        { name: "imdot-readonly", version: "1" },
        modern ? { versionNegotiation: { mode: { pin: impl.version } } } : {},
      );
      clients.push(client);
      const connection =
        transport === "stdio"
          ? new impl.Stdio({
              command: process.execPath,
              args: [cli, "mcp", "-c", file],
              env: {},
              stderr: "ignore",
            })
          : new impl.HTTP(endpoint, {
              requestInit: { headers: { Authorization: "Bearer " + env.IMDOT_MCP_TOKEN }, redirect: "error" },
            });
      await client.connect(connection, { timeout: 8000 });
      if (modern && client.getNegotiatedProtocolVersion() !== impl.version) throw new Error();
      const catalog = await client.listTools();
      const capabilities = client.getServerCapabilities();
      if (
        capabilities.events ||
        capabilities.extensions?.["io.modelcontextprotocol/events"] ||
        !catalog.tools.some((tool) => tool.name === "snowluma_get_status") ||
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
      console.log("PASS  " + stage + " · tools/list · snowluma_get_status");
      await client.close();
    }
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
