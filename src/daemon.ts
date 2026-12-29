import type { Context } from "./config.js";
import { log, PublicError, safeError } from "./errors.js";
import { listenIpc } from "./ipc.js";
import { httpEndpoint, startMcp } from "./mcp.js";
import { SnowLumaConnection } from "./snowluma/connection.js";
import { SnowLumaTools } from "./snowluma/tools.js";
import { MandatoryEmail } from "./email.js";
import { McpEvents } from "./events/service.js";

export async function startDaemon(ctx: Context, { http = false } = {}) {
  const { snowluma, mandatory } = ctx.config;
  if (!snowluma) throw new PublicError("请先配置 SnowLuma。空配置只需要 MCP 前端。");
  let incoming = 0;
  let events: McpEvents | undefined;
  let eventProblem: PublicError | undefined;
  let stopHttp: (() => Promise<void>) | undefined;
  const email = mandatory ? new MandatoryEmail(ctx, mandatory) : undefined;
  const qq = new SnowLumaConnection(
    snowluma,
    (event) => {
      incoming++;
      // Independent sinks. No subscription match, cancellation or delivery failure
      // in one path is allowed to gate the other.
      try {
        email?.dispatch(event);
      } catch {
        log("Mandatory Email 分发失败。");
      }
      try {
        events?.dispatch(event);
      } catch {
        log("MCP Events 分发失败。");
      }
    },
    ctx.file,
  );
  const tools = new SnowLumaTools(snowluma, (action, params) => qq.invoke(action, params));
  const server = await listenIpc(ctx, async ({ method, params }) => {
    if (method === "status")
      return {
        snowluma: qq.status,
        mcp: stopHttp
          ? { transport: "http", state: "ready", url: httpEndpoint(ctx.config.mcp.port) }
          : undefined,
        incoming,
        mandatory: email?.status ?? null,
        events: events?.status ?? (eventProblem ? { problem: eventProblem.message } : null),
      };
    if (method === "tools/call") return tools.call(params);
    if (eventProblem) throw eventProblem;
    if (!events) throw new PublicError("MCP Events 未启用。", -32601);
    return events.change(params, method === "events/unsubscribe");
  });
  const stop = async () => {
    const closing = stopHttp?.();
    server.close();
    server.closeAllConnections();
    qq.close();
    email?.close();
    events?.close();
    await closing;
  };
  // Claim the configuration directory and HTTP port before connecting to QQ.
  if (http) {
    try {
      stopHttp = await startMcp(ctx, "http");
    } catch (error) {
      await stop();
      throw error;
    }
  }
  if (snowluma.events) {
    try {
      events = new McpEvents(ctx.dir, snowluma, () => qq.online);
    } catch (error) {
      eventProblem = safeError(error);
      log(eventProblem.message);
    }
  }
  qq.start();
  log("daemon 已启动，正在连接 SnowLuma。");
  return stop;
}
