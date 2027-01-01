import { z } from "zod";
import type { Context } from "./config.js";
import { Calls } from "./calls.js";
import { log, PublicError, safeError } from "./errors.js";
import { WriteGuard } from "./idempotency.js";
import { listenIpc } from "./ipc.js";
import { HttpDiscovery, httpEndpoint, startMcp } from "./mcp.js";
import { SnowLumaConnection } from "./snowluma/connection.js";
import { SnowLumaTools } from "./snowluma/tools.js";
import type { IncomingEvent } from "./events/routing.js";
import { TelegramConnection } from "./telegram/connection.js";
import { TelegramTools } from "./telegram/tools.js";
import { decodeUpdate } from "./telegram/events.js";
import { listenName, ackName } from "./notifications/listen-tools.js";
import { notificationName } from "./notifications/event.js";
import { Notifications } from "./notifications/service.js";
import { getSettings, setSettings } from "./notifications/tools.js";
import { MandatoryEmail } from "./email.js";
import { McpEvents } from "./events/service.js";
import { isChangeMethod, SubscriptionDiagnostics, SubscriptionError } from "./events/diagnostics.js";
import type { Grants } from "./oauth/store.js";

const named = z.object({ name: z.string() });
const offline = (problem?: PublicError) => problem && { state: "offline", problem: problem.message };
const shutdownMs = 8000;

export async function startDaemon(ctx: Context, { http = false } = {}) {
  const { snowluma, telegram, mandatory, mcp } = ctx.config;
  if (!snowluma && !telegram) throw new PublicError("请先配置 IM 平台。空配置只需要 MCP 前端。");
  const startedAt = new Date().toISOString();
  let stopping = false;
  let drainQQ: boolean | undefined;
  let drainBot: boolean | undefined;
  const calls = new Calls();
  const changes = new SubscriptionDiagnostics();
  const discovery = http ? new HttpDiscovery() : undefined;
  let incoming = 0;
  let stopHttp: (() => Promise<void>) | undefined;
  let grants: Grants | undefined;
  let authProblem: PublicError | undefined;
  let email: MandatoryEmail | undefined;
  let notifications: Notifications | undefined;
  let notificationProblem: PublicError | undefined;
  let qq: SnowLumaConnection | undefined;
  let bot: TelegramConnection | undefined;
  let qqTools: SnowLumaTools | undefined;
  let botTools: TelegramTools | undefined;
  let qqProblem: PublicError | undefined;
  let botProblem: PublicError | undefined;
  let qqEvents: McpEvents | undefined;
  let botEvents: McpEvents | undefined;
  let qqEventsProblem: PublicError | undefined;
  let botEventsProblem: PublicError | undefined;
  const granted = (id: string) => grants?.expiresAt(id) ?? false;

  function receive(event: IncomingEvent, update?: unknown, username?: string) {
    incoming++;
    // Evaluate all three independent routes, isolating each queue and failure.
    try {
      email?.dispatch(event);
    } catch {
      log("Mandatory Email 分发失败。");
    }
    try {
      ("telegram" in event ? botEvents : qqEvents)?.dispatch(event);
    } catch {
      log("MCP Events 分发失败。");
    }
    try {
      notifications?.dispatch(event, update, username);
    } catch {
      log("自主通知分发失败。");
    }
  }

  // Acquire the private socket before opening credentials, connecting or polling.
  const server = await listenIpc(ctx, async ({ method, params, grant, httpSeq }, signal) => {
    if (isChangeMethod(method)) {
      return changes.track(method, httpSeq, async (change) => {
        if (stopping) throw new SubscriptionError("stopping", "常驻进程正在停止，请稍后重试。");
        if (grant && !granted(grant)) throw new SubscriptionError("grant_inactive", "OAuth 授权已失效。");
        const parsed = named.safeParse(params);
        if (!parsed.success) throw new SubscriptionError("invalid_name", "请指定工具或事件名。", -32602);
        const tg = parsed.data.name.startsWith("telegram.");
        const center = parsed.data.name === notificationName;
        change.platform = center ? "imdot" : tg ? "telegram" : "snowluma";
        const events = center ? notifications?.events : tg ? botEvents : qqEvents;
        const problem = center ? notificationProblem : tg ? botEventsProblem : qqEventsProblem;
        if (problem) throw new SubscriptionError("store_unavailable", problem.message, problem.code);
        if (!events) throw new SubscriptionError("not_enabled", "此平台未启用 MCP Events。", -32602);
        return events.change(params, method === "events/unsubscribe", grant, change);
      });
    }
    if (stopping) throw new PublicError("常驻进程正在停止，请稍后重试。");
    if (method === "status") {
      const snowStatus = qqEvents?.status ?? (qqEventsProblem ? { problem: qqEventsProblem.message } : null);
      const telegramStatus =
        botEvents?.status ?? (botEventsProblem ? { problem: botEventsProblem.message } : null);
      const mailStatus = email?.status ?? null;
      const notices = notifications?.status;
      let oauth;
      try {
        oauth = grants?.status;
        if (oauth) authProblem = undefined;
      } catch {
        authProblem = new PublicError("无法查询 OAuth 授权记录，请检查私有状态目录并重启服务。");
      }
      const ready =
        !authProblem &&
        !!(qq || bot) &&
        (!snowluma || qq?.online === true) &&
        (!telegram || bot?.online === true) &&
        (!mandatory || mailStatus?.available === true) &&
        (!ctx.config.notifications ||
          (notices?.delivery.pendingRemovals === 0 && notices.listen.available)) &&
        (!snowluma?.events ||
          (snowStatus && "pendingRemovals" in snowStatus && !snowStatus.pendingRemovals)) &&
        (!telegram?.events ||
          (telegramStatus && "pendingRemovals" in telegramStatus && !telegramStatus.pendingRemovals));
      return {
        ready: !!ready,
        startedAt,
        oauth: authProblem ? { problem: authProblem.message } : oauth,
        snowluma: qq?.status ?? offline(qqProblem),
        telegram: bot?.status ?? offline(botProblem),
        mcp: stopHttp
          ? {
              transport: "http",
              state: "ready",
              url: mcp.publicOrigin ? mcp.publicOrigin + "/mcp" : httpEndpoint(mcp.port),
            }
          : undefined,
        incoming,
        calls: calls.status,
        httpRequests: discovery?.requests,
        subscriptionChanges: changes.status,
        mandatory: mailStatus,
        notifications: notices ?? offline(notificationProblem),
        // Retain the v1 single-adapter status shape.
        events:
          snowluma && telegram
            ? { snowluma: snowStatus, telegram: telegramStatus }
            : snowluma
              ? snowStatus
              : telegramStatus,
      };
    }
    if (grant && !granted(grant)) throw new PublicError("OAuth 授权已失效。");
    const parsed = named.safeParse(params);
    if (!parsed.success) throw new PublicError("请指定工具或事件名。", -32602);
    const { name } = parsed.data;
    if (name === getSettings || name === setSettings || name === listenName || name === ackName) {
      if (notificationProblem) throw notificationProblem;
      const service = notifications;
      if (service) {
        if (name === listenName || name === ackName)
          return calls.track(() => service.listener.call(params, grant, signal), !!grant);
        return calls.track(async () => service.call(params), !!grant);
      }
    }
    if (name.startsWith("snowluma_") && qqTools) return calls.track(() => qqTools!.call(params), !!grant);
    if (name.startsWith("telegram_") && botTools) return calls.track(() => botTools!.call(params), !!grant);
    if (name.startsWith("snowluma_") && qqProblem) throw qqProblem;
    if (name.startsWith("telegram_") && botProblem) throw botProblem;
    throw new PublicError("未启用此工具。", -32602);
  });

  const guard = new WriteGuard(ctx);
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    notifications?.listener.stopWaiting();
    const closing = stopHttp?.();
    await calls.drain(5000);
    drainQQ = !!qq?.online;
    drainBot = !!bot?.online;
    // Keep the socket claimed until no delivery worker can write subscription state.
    // Only drain jobs accepted under a verified identity, with live grant checks.
    const draining = [
      qqEvents?.drain(shutdownMs),
      botEvents?.drain(shutdownMs),
      email?.drain(shutdownMs),
      notifications?.drain(shutdownMs),
    ];
    qq?.close();
    bot?.close();
    try {
      await Promise.all([...draining, closing]);
    } finally {
      qqEvents?.close();
      botEvents?.close();
      notifications?.close();
      email?.close();
      guard.close();
      grants?.close();
      const force = setTimeout(() => server.closeAllConnections(), 1000);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      clearTimeout(force);
    }
  };

  try {
    if (mcp.publicOrigin) {
      try {
        grants = new (await import("./oauth/store.js")).Grants(ctx);
      } catch (error) {
        // A standalone daemon can continue serving local clients and owner mail.
        // HTTP and grant-bound deliveries must remain closed without a trusted store.
        if (http) throw error;
        authProblem = safeError(error);
        log(authProblem.message);
      }
    }
    if (snowluma) {
      try {
        const connection = new SnowLumaConnection(
          snowluma,
          receive,
          ctx.file,
          ctx.config.notifications?.platforms.includes("snowluma")
            ? (group, id) => notifications?.rememberSent(group, id)
            : undefined,
        );
        qq = connection;
        qqTools = new SnowLumaTools(
          snowluma,
          (action, params) => connection.invoke(action, params),
          guard.forAccount("snowluma", snowluma.selfId),
          (action, data) => connection.assertReceipt(action, data),
        );
      } catch (error) {
        qqProblem = safeError(error);
      }
    }
    if (telegram) {
      try {
        const connection = new TelegramConnection(
          telegram,
          (update, username) => {
            const event = decodeUpdate(update, telegram.botId);
            if (event) receive(event, update, username);
          },
          ctx,
        );
        bot = connection;
        botTools = new TelegramTools(
          telegram,
          (method, params) => connection.invoke(method, params),
          guard.forAccount("telegram", telegram.botId),
        );
      } catch (error) {
        botProblem = safeError(error);
      }
    }
    if (!qq && !bot) throw qqProblem ?? botProblem;
    if (qqProblem) log(qqProblem.message);
    if (botProblem) log(botProblem.message);
    if (mandatory) email = new MandatoryEmail(ctx, mandatory);
    if (ctx.config.notifications) {
      try {
        notifications = new Notifications(ctx, {
          sources: { qq, telegram: bot },
          online: (platform) =>
            platform === "telegram" ? (drainBot ?? !!bot?.online) : (drainQQ ?? !!qq?.online),
          grantActive: (id) => {
            if (!grants && authProblem) throw authProblem;
            return granted(id);
          },
        });
      } catch (error) {
        notificationProblem = safeError(error);
        log(notificationProblem.message);
      }
    }
    if (snowluma?.events) {
      try {
        qqEvents = new McpEvents(ctx.dir, snowluma, () => drainQQ ?? !!qq?.online, undefined, granted);
      } catch (error) {
        qqEventsProblem = safeError(error);
        log(qqEventsProblem.message);
      }
    }
    if (telegram?.events) {
      try {
        botEvents = new McpEvents(ctx.dir, telegram, () => drainBot ?? !!bot?.online, undefined, granted);
      } catch (error) {
        botEventsProblem = safeError(error);
        log(botEventsProblem.message);
      }
    }
    if (http) stopHttp = await startMcp(ctx, "http", discovery);
    qq?.start();
    bot?.start();
    log("daemon 已启动，正在连接 " + [qq && "SnowLuma", bot && "Telegram"].filter(Boolean).join("、") + "。");
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}
