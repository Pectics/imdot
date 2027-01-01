import { isDeepStrictEqual } from "node:util";
import {
  EVENTS_EXTENSION_ID,
  ListEventsResultSchema,
  type EventDescriptor,
} from "@modelcontextprotocol/core/ext/events";
import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";
import { notificationCallbackHosts, type Context } from "../config.js";
import { PublicError } from "../errors.js";
import { configMismatch, readJson, rpc } from "../ipc.js";
import { localEventDiscovery } from "../mcp.js";
import { diagnoseStatus } from "./doctor-status.js";

export type Report = (mark: "✓" | "·" | "✗", message: string) => void;

const report: Report = (mark, message) => {
  console.log(mark + " " + message);
  if (mark === "✗") process.exitCode = 1;
};

const capabilities = z.object({
  capabilities: z.object({ events: z.object({}), extensions: z.record(z.string(), z.unknown()).optional() }),
});

// Compile only the server's own event definitions. No network schema loader,
// client-supplied schemas, tools, filters or sample messages are involved.
function checkSchemas(events: EventDescriptor[]) {
  const ajv = new Ajv2020({ logger: false });
  const unsupported: string[] = [];
  const invalid: string[] = [];
  for (const [index, event] of events.entries()) {
    for (const key of ["inputSchema", "payloadSchema"] as const) {
      const schema = event[key];
      const field = "events[" + index + "]." + key;
      try {
        if (schema.type !== "object") throw new Error();
        ajv.compile(schema);
      } catch {
        const dialect = schema.$schema;
        if (
          typeof dialect === "string" &&
          dialect.replace(/#$/, "") !== "https://json-schema.org/draft/2020-12/schema"
        )
          unsupported.push(field);
        else invalid.push(field);
      }
    }
  }
  if (unsupported.length)
    report(
      "✗",
      "JSON Schema · " +
        unsupported.length +
        " 项根 $schema 与 2020-12 不兼容（如 " +
        unsupported[0] +
        "）。Draft-07 等方言需额外支持。请升级前端，按 MCP 默认方言生成并重新扫描插件。",
    );
  if (invalid.length)
    report(
      "✗",
      "JSON Schema · " +
        invalid.length +
        " 项无法按 2020-12 编译为对象（如 " +
        invalid[0] +
        "）。用 imdot catalog 核对类型、约束与本地引用，更新前端并重新扫描。",
    );
  if (!unsupported.length && !invalid.length)
    report("✓", "JSON Schema 2020-12 · inputSchema 和 payloadSchema 共 " + events.length * 2 + " 项编译通过");
}

async function checkDiscovery(ctx: Context) {
  const { snowluma, telegram, notifications, mcp } = ctx.config;
  const transport = mcp.publicOrigin
    ? "HTTP · 远程 OAuth"
    : mcp.transport === "http"
      ? "HTTP · 本机 Bearer"
      : "stdio";
  console.log("MCP Events · 本机版本与配置（" + transport + "）");
  if (!snowluma?.events && !telegram?.events && !notifications) {
    report(
      "✗",
      "事件目录为空。请在 imdot init 中为已接入的平台开启 MCP Events 或通知中心，再刷新插件。Telegram 原生事件需要独占 polling。",
    );
    return false;
  }
  let previous: EventDescriptor[] | undefined;
  for (const era of ["legacy", "modern"] as const) {
    const method = era === "legacy" ? "initialize" : "server/discover";
    try {
      const { discovery, list } = await localEventDiscovery(ctx, era);
      const parsed = capabilities.safeParse(discovery);
      if (
        !parsed.success ||
        (era === "modern" && !parsed.data.capabilities.extensions?.[EVENTS_EXTENSION_ID])
      )
        report("✗", method + " 缺少 capabilities.events 或新版 Events 扩展。请核对 MCP 前端与 SDK 版本。");
      else
        report(
          "✓",
          method + " · capabilities.events" + (era === "modern" ? " · " + EVENTS_EXTENSION_ID : ""),
        );
      const { events } = ListEventsResultSchema.parse(list);
      if (
        !events.length ||
        new Set(events.map((event) => event.name)).size !== events.length ||
        events.some((event) => !event.name.trim() || !event.delivery.includes("webhook"))
      )
        throw new Error();
      if (previous && !isDeepStrictEqual(previous, events))
        report("✗", "两代 events/list 目录不一致。请核对前端的事件注册与版本。");
      previous = events;
    } catch {
      report(
        "✗",
        method +
          " / events/list 本机发现失败。用 imdot catalog 核对事件名、webhook、inputSchema 与 payloadSchema，检查部署版本。",
      );
    }
  }
  if (previous) {
    const count = (prefix: string) => previous.filter((event) => event.name.startsWith(prefix)).length;
    const qq = count("snowluma."),
      bot = count("telegram."),
      center = count("imdot.");
    const counts = "QQ " + qq + "、Telegram " + bot + "、imdot.notification " + center;
    if (!!qq !== !!snowluma?.events || !!bot !== !!telegram?.events || !!center !== !!notifications)
      report("✗", "events/list 与已配置的平台不符（" + counts + "）。核对事件开关与前端版本。");
    else report("✓", "events/list · webhook " + previous.length + " 项（" + counts + "）");
    checkSchemas(previous);
  }
  if (notificationCallbackHosts(ctx.config)?.length === 0)
    report(
      "✗",
      "imdot.notification · 所选平台的 callbackHosts 没有交集。请逐一核实接收端，确保所有来源均允许同一可信主机。",
    );
  if (!mcp.publicOrigin)
    report("·", "远程 OAuth 未配置。如需公网连接 ChatGPT，请设置 HTTP 和 mcp.publicOrigin。");
  return true;
}

export async function doctorEvents(ctx: Context, offline: boolean, remote: boolean) {
  const enabled = await checkDiscovery(ctx);
  if (offline) {
    report("·", "离线检查仅覆盖本机目录。在线前端、授权、回调和客户端状态待确认。");
    return;
  }
  if (enabled) {
    let status: unknown;
    try {
      status = await rpc(ctx, "status");
    } catch (error) {
      if (error instanceof PublicError && error.message === configMismatch)
        report(
          "✗",
          "常驻进程和 MCP 配置不一致。请核对 -c 路径、运行版本与权限变更。可用匹配版本的 imdot status 通过管道交给 imdot doctor --events --status-stdin。",
        );
      else
        report(
          "✗",
          "无法读取常驻进程状态。请用相同用户、相同配置运行 imdot status，核对服务及 .imdot 和 daemon.sock 权限。仅检查目录可加 --offline。",
        );
    }
    if (status !== undefined) diagnoseStatus(status, report);
  }
  if (ctx.config.mcp.publicOrigin && !remote)
    report(
      "·",
      "公网入口可另用 imdot doctor --remote 检查。请从 ChatGPT 重新扫描插件，对照代理日志与入站计数。",
    );
}

export async function doctorSnapshot() {
  if (process.stdin.isTTY) throw new PublicError("请通过管道提供 imdot status 的 JSON 输出。");
  const input = await readJson(process.stdin, 512 * 1024);
  console.log("MCP Events · status 快照（仅分析输入，未核对当前配置或服务）");
  diagnoseStatus(input, report);
}
