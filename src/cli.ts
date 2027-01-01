#!/usr/bin/env node
import { defaultTimeZone } from "./notifications/display.js";
import { parseArgs } from "node:util";
import { configSchema, loadConfig } from "./config.js";
import { log, PublicError, safeError } from "./errors.js";
import { version } from "./version.js";
import { rpc } from "./ipc.js";
import { outbound } from "./proxy.js";

const help = `imdot ${version} · I'm Dot. Everywhere.

  imdot init    [--config imdot.json]  交互创建或修改配置
  imdot start                          按配置启动服务，HTTP 模式自动监听 MCP 端口
  imdot doctor  [--offline | --remote]  默认做只读连接测试，可选离线检查或公网入口检查
  imdot doctor --events                检查本机事件目录，读取常驻进程的授权、订阅与投递诊断
                [--offline | --remote]  仅检查本机目录，或额外从本机探测公网 OAuth 入口
  imdot doctor --events --status-stdin  仅分析 stdin 中的 imdot status JSON
  imdot test-mail                       用 mandatory.email 发送一封测试邮件
  imdot schema                          输出本地配置的 JSON Schema
  imdot match                           从 stdin 读样例 JSON，离线试算通知规则
  imdot catalog                         离线查看本配置的工具和事件定义
  imdot catalog --snowluma              列出 QQ 全部可选工具、参数、授权和未接入项，不读取配置
  imdot plugin  [--output 文件.zip]     导出远程 OAuth 插件清单，不上传
  imdot oauth-client                    生成或查看 ChatGPT 自定义客户端信息
                                        [--redirect-uri 回调地址] [--rotate]
  imdot pair                            生成一次性 ChatGPT 授权配对码
  imdot revoke                          撤销本配置目录内的所有 OAuth 连接
  imdot daemon                          单独运行平台连接与通知服务
  imdot status  [--check]               查看常驻进程健康状态，检查模式下未就绪返回非零
  imdot mcp     [--transport stdio|http]  启动可独立重启的 MCP 前端

所有命令均接受 --config <路径>，默认读取当前目录的 imdot.json。
plugin 和 doctor 可用 --client-mode auto|cimd|provided 选择 OAuth 客户端。
auto（默认）优先使用匹配的自定义客户端，cimd 使用 ChatGPT 元数据，provided 要求已配置匹配的自定义客户端。
doctor --offline 不读取凭据，不能与 --client-mode provided 同用。
doctor --events 默认只读本地数据。与 --remote 同用时可指定 --client-mode。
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
      events: { type: "boolean" },
      "status-stdin": { type: "boolean" },
      snowluma: { type: "boolean" },
      remote: { type: "boolean" },
      "client-mode": { type: "string" },
      check: { type: "boolean" },
      rotate: { type: "boolean" },
      "redirect-uri": { type: "string" },
      version: { type: "boolean", short: "v" },
      output: { type: "string", short: "o" },
    },
  });
  const [command] = positionals;
  if (values.version) {
    console.log(version);
    return;
  }
  if (values.help || !command || command === "help") {
    console.log(help);
    return;
  }
  if (
    positionals.length !== 1 ||
    (values.transport && command !== "mcp") ||
    (values.snowluma && command !== "catalog") ||
    ((values.offline || values.remote || values.events) && command !== "doctor") ||
    (values["status-stdin"] && (!values.events || values.offline || values.remote)) ||
    (values.events && !values.remote && values["client-mode"] !== undefined) ||
    (values.offline && values.remote) ||
    (values["client-mode"] !== undefined && command !== "plugin" && command !== "doctor") ||
    (values.output !== undefined && command !== "plugin") ||
    ((values.rotate || values["redirect-uri"] !== undefined) && command !== "oauth-client") ||
    (values.check && command !== "status")
  ) {
    throw new PublicError("参数组合无效，请使用 --help。");
  }
  const clientMode = values["client-mode"] ?? "auto";
  if (clientMode !== "auto" && clientMode !== "cimd" && clientMode !== "provided")
    throw new PublicError("--client-mode 应为 auto、cimd 或 provided。");
  if (command === "schema") {
    const { z } = await import("zod");
    console.log(JSON.stringify(z.toJSONSchema(configSchema, { target: "draft-7", io: "input" }), null, 2));
    return;
  }
  if (command === "catalog" && values.snowluma) {
    const { snowLumaInventory } = await import("./snowluma/inventory.js");
    console.log(JSON.stringify(snowLumaInventory(), null, 2));
    return;
  }
  if (values["status-stdin"]) return (await import("./events/doctor.js")).doctorSnapshot();
  if (
    ["init", "start", "daemon", "mcp", "test-mail", "doctor"].includes(command) &&
    !values.offline &&
    !values.events
  )
    outbound().install();
  if (command === "init") return (await import("./wizard.js")).wizard(values.config);
  const ctx = loadConfig(values.config);
  switch (command) {
    case "start": {
      const http = ctx.config.mcp.transport === "http";
      if (ctx.config.snowluma || ctx.config.telegram) {
        stopOnSignal(await (await import("./daemon.js")).startDaemon(ctx, { http }));
        if (!http) log("当前使用 stdio，MCP 前端由客户端启动。");
      } else if (http) {
        stopOnSignal(await (await import("./mcp.js")).startMcp(ctx));
      } else {
        log("空配置使用 stdio。请在 MCP 客户端中配置 imdot mcp 启动命令。");
      }
      break;
    }
    case "match":
      return (await import("./match.js")).matchSamples(ctx.config);
    case "catalog":
      console.log(
        JSON.stringify(
          (await import("./catalog.js")).catalog(ctx.config, !!ctx.config.mcp.publicOrigin),
          null,
          2,
        ),
      );
      return;
    case "plugin":
      return (await import("./plugin.js")).plugin(
        ctx.config,
        values.output,
        (await import("./oauth/probe.js")).selectCustomClient(ctx, clientMode)?.client_id,
      );
    case "oauth-client":
      return (await import("./oauth/client.js")).provision(ctx, values["redirect-uri"], values.rotate);
    case "pair":
    case "revoke":
      return (await import("./oauth/store.js")).ownerCommand(ctx, command);
    case "test-mail":
      return (await import("./email.js")).testMail(ctx);
    case "doctor":
      if (values.events) {
        await (await import("./events/doctor.js")).doctorEvents(ctx, !!values.offline, !!values.remote);
        if (!values.remote) return;
        outbound().install();
      }
      if (values.remote) return (await import("./oauth/probe.js")).probePublic(ctx, clientMode);
      return (await import("./doctor.js")).doctor(ctx, values.offline === true, clientMode);
    case "daemon":
      stopOnSignal(await (await import("./daemon.js")).startDaemon(ctx));
      break;
    case "status": {
      const report = await rpc(ctx, "status");
      const live = report.notifications;
      if (ctx.config.notifications && live && typeof live === "object" && "delivery" in live) {
        const media = "includeMedia" in live && live.includeMedia === true;
        if (media && "mediaReady" in live && !live.mediaReady)
          console.error("自主通知缩略图不可用，请安装 FFmpeg 后重启常驻进程。");
        if (
          ("timeZone" in live ? live.timeZone : "UTC") !==
          (ctx.config.notifications.timeZone ?? defaultTimeZone)
        )
          console.error("自主通知显示时区尚未应用，请重启常驻进程。");
      }
      console.log(JSON.stringify(report, null, 2));
      if (values.check && report.ready !== true) process.exitCode = 1;
      break;
    }
    case "mcp": {
      const mode = values.transport ?? ctx.config.mcp.transport;
      if (mode !== "stdio" && mode !== "http") throw new PublicError("传输方式应为 stdio 或 http。");
      stopOnSignal(await (await import("./mcp.js")).startMcp(ctx, mode));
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
