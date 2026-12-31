import { spawnSync } from "node:child_process";
import { loadConfig } from "../dist/config.js";
import { outbound } from "../dist/proxy.js";

const file = "/data/imdot.json";
const { mcp, snowluma, telegram } = loadConfig(file).config;

if (process.argv[2] === "--https") {
  // 每次启动公网实例都检查，包括 Docker 单独重启应用、Caddy 仍在运行时。
  const host = process.env.IMDOT_PUBLIC_HOST;
  if (
    !host ||
    host.includes(":") ||
    mcp.transport !== "http" ||
    mcp.port !== 8787 ||
    mcp.publicOrigin !== "https://" + host
  ) {
    console.error("HTTPS 模式需要 ChatGPT OAuth、端口 8787 和与 IMDOT_PUBLIC_HOST 一致的 mcp.publicOrigin。");
    process.exitCode = 1;
  }
} else {
  // 空 HTTP 服务没有 daemon。探测回环地址上的鉴权挑战，不读取令牌或访问公网。
  if (mcp.transport === "http") {
    outbound().install();
    const response = await fetch("http://127.0.0.1:" + mcp.port + "/mcp", {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    const challenge = response.headers.get("www-authenticate");
    const expected = mcp.publicOrigin
      ? 'Bearer resource_metadata="' + mcp.publicOrigin + '/.well-known/oauth-protected-resource/mcp"'
      : 'Bearer realm="imdot"';
    if (response.status !== 401 || !challenge?.startsWith(expected)) process.exitCode = 1;
  }
  if (snowluma || telegram) {
    const result = spawnSync(process.execPath, ["dist/cli.js", "status", "--check", "-c", file], {
      stdio: "ignore",
      timeout: 5000,
    });
    if (result.status !== 0) process.exitCode = 1;
  } else if (mcp.transport !== "http") process.exitCode = 1;
}
