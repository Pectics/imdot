import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { strToU8, zipSync } from "fflate";
import type { Config } from "./config.js";
import { PublicError } from "./errors.js";
import { version } from "./version.js";

const encode = (value: unknown) => strToU8(JSON.stringify(value, null, 2) + "\n");

// Generate only the two OpenAI compatibility manifests. Never walk the
// configuration directory, read secrets or pass the config object to JSON.
export function plugin(config: Config, filename = "imdot-plugin.zip", clientId?: string) {
  const origin = config.mcp.publicOrigin;
  if (!origin) throw new PublicError("导出插件需要配置 ChatGPT 远程 OAuth 的 mcp.publicOrigin。");
  if (!filename.endsWith(".zip")) throw new PublicError("请选择 .zip 输出路径。");
  const resource = origin + "/mcp";
  const client = clientId
    ? { mode: "provided", clientId, tokenEndpointAuthMethod: "client_secret_basic" }
    : { mode: "cimd" };
  const data = zipSync(
    {
      ".codex-plugin/plugin.json": encode({
        name: "imdot",
        version,
        description: "让已有的 Dot 使用所有者授权的即时通信工具与事件订阅。",
        mcpServers: "./.mcp.json",
        interface: {
          displayName: "imdot",
          shortDescription: "连接你的即时通信账号",
          longDescription: "通过你的私有 imdot 服务访问已接入的平台。读取、写入与订阅权限由所有者配置。",
          category: "Productivity",
          brandColor: "#086959",
        },
      }),
      ".mcp.json": encode({
        mcpServers: {
          imdot: {
            url: resource,
            extensions: {
              "com.openai": {
                auth: {
                  type: "oauth",
                  authorizationUrl: origin + "/oauth/authorize",
                  tokenUrl: origin + "/oauth/token",
                  client,
                  resource,
                  baseScopes: ["imdot", "offline_access"],
                },
              },
            },
          },
        },
      }),
    },
    { mtime: new Date(2026, 0, 1), level: 6 },
  );
  try {
    writeFileSync(resolve(filename), data, { flag: "wx", mode: 0o600, flush: true });
  } catch {
    throw new PublicError("插件导出失败，请检查输出目录权限，并用 --output 选择尚不存在的 .zip 文件。");
  }
  console.log("✓ 已生成私有插件 " + resolve(filename));
  console.log("  公开入口 " + resource);
  console.log("  OAuth 客户端 " + client.mode);
  console.log("  SHA-256  " + createHash("sha256").update(data).digest("hex"));
  console.log("  仅包含两个清单，未上传或发布。");
}
