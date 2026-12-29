#!/usr/bin/env node
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { log, PublicError, safeError } from "./errors.js";
import { rpc } from "./ipc.js";
import { startMcp } from "./mcp.js";
import { testMail } from "./email.js";
import { doctor } from "./doctor.js";
import { startDaemon } from "./daemon.js";

const help = `imdot · I'm Dot. Everywhere.

  imdot init    [--config imdot.json]  交互创建或修改配置
  imdot start                          按配置启动服务，HTTP 模式自动监听 MCP 端口
  imdot doctor  [--offline]             静态校验，默认另做只读连接测试
  imdot test-mail                       向配置的 Dot 地址发送一封测试邮件
  imdot daemon                          单独运行 QQ 连接与通知服务
  imdot status                          查看常驻进程的健康状态与计数器
  imdot mcp     [--transport stdio|http]  启动可独立重启的 MCP 前端

所有命令均接受 --config <路径>，默认读取当前目录的 imdot.json。
从源码运行时将 imdot 替换为 node dist/cli.js 。`;

function stopOnSignal(stop: () => Promise<void>) {
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void stop().catch(() => {
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      config: { type: "string", short: "c", default: "imdot.json" },
      transport: { type: "string" },
      offline: { type: "boolean" },
    },
  });
  const [command] = positionals;
  if (values.help || !command || command === "help") {
    console.log(help);
    return;
  }
  if (
    positionals.length !== 1 ||
    (values.transport && command !== "mcp") ||
    (values.offline && command !== "doctor")
  ) {
    throw new PublicError("参数组合无效，请使用 --help。");
  }
  if (command === "init") return (await import("./wizard.js")).wizard(values.config);
  const ctx = loadConfig(values.config);
  switch (command) {
    case "start": {
      const http = ctx.config.mcp.transport === "http";
      if (ctx.config.snowluma) {
        stopOnSignal(await startDaemon(ctx, { http }));
        if (!http) log("当前使用 stdio，MCP 前端由客户端启动。");
      } else if (http) {
        stopOnSignal(await startMcp(ctx));
      } else {
        log("空配置使用 stdio。请在 MCP 客户端中配置 imdot mcp 启动命令。");
      }
      break;
    }
    case "test-mail":
      return testMail(ctx);
    case "doctor":
      return doctor(ctx, values.offline === true);
    case "daemon":
      stopOnSignal(await startDaemon(ctx));
      break;
    case "status":
      console.log(JSON.stringify(await rpc(ctx, "status"), null, 2));
      break;
    case "mcp": {
      const mode = values.transport ?? ctx.config.mcp.transport;
      if (mode !== "stdio" && mode !== "http") throw new PublicError("传输方式应为 stdio 或 http。");
      stopOnSignal(await startMcp(ctx, mode));
      break;
    }
    default:
      throw new PublicError("命令无效，请使用 --help。");
  }
}

main().catch((error) => {
  const usage = String(error?.code).startsWith("ERR_PARSE_ARGS_");
  console.error("imdot · " + (usage ? "参数不正确，请运行 --help。" : safeError(error).message));
  process.exitCode = 1;
});
