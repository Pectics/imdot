import { z } from "zod";
import { PublicError } from "../errors.js";
import { connectionPhases } from "../public-https.js";
import type { Report } from "./doctor.js";

// Both IPC and piped JSON are inputs, never report text. Keep only counts,
// sequence numbers, bounded codes and fixed diagnostic categories.
const count = z.int().nonnegative();
const httpStatus = z.int().min(100).max(599).optional();
const problem = z.unknown().transform(Boolean).optional();
const outcome = z.object({
  outcome: z.enum(["success", "error", "unknown"]),
  httpSeq: z.int().positive().optional(),
  code: z.int().min(-32768).max(-32000).optional().catch(undefined),
  reason: z.string().optional(),
});
const counter = z.object({
  received: count,
  lastStatus: httpStatus,
  lastRpc: outcome.optional(),
});
const challenge = z.object({
  outcome: z.enum([
    "not_started",
    "not_required",
    "passed",
    "cached",
    "shared",
    "failed",
    "timeout",
    "cancelled",
    "busy",
  ]),
  phase: z
    .enum([...connectionPhases, "response", "challenge", "transport"])
    .optional()
    .catch(undefined),
  detail: z.enum(["http_status", "invalid_json", "mismatch", "body_too_large"]).optional().catch(undefined),
  route: z.enum(["direct", "proxy"]).optional().catch(undefined),
  status: httpStatus,
});
const change = outcome.extend({
  seq: z.int().positive(),
  method: z.enum(["events/subscribe", "events/unsubscribe"]),
  platform: z.enum(["snowluma", "telegram", "imdot"]).optional().catch(undefined),
  durationMs: count.optional(),
  effect: z
    .enum(["unchanged", "created", "renewed", "removed", "not_found", "cancelled_pending", "removal_pending"])
    .optional()
    .catch(undefined),
  challenge: challenge.optional(),
  previousSubscribe: z.int().positive().optional(),
});
const queue = z.object({
  subscriptions: count.optional(),
  suspended: count.optional(),
  blocked: count.optional(),
  pendingRemovals: count.optional(),
  pending: count.optional(),
  accepted: count.optional(),
  failed: count.optional(),
  problem,
  lastFailure: z.object({ reason: z.string(), status: httpStatus }).optional(),
});
// Keep the legacy snapshot shape valid. Inspect only aggregate listener
// state, never receipts, message data, credentials or conversation keys.
const listen = z.object({
  available: z.boolean(),
  waiting: count,
  held: count,
  buffered: count.optional(),
  pending: count,
  acked: count,
  fallback: count,
  failures: count,
});
const platform = z.object({ state: z.enum(["ready", "connecting", "offline"]).optional().catch(undefined) });
const snapshot = z.object({
  ready: z.boolean(),
  incoming: count.optional(),
  snowluma: platform.optional(),
  telegram: platform.optional(),
  oauth: z
    .object({
      sessions: count.optional(),
      renewable: count.optional(),
      activeAccess: count.optional(),
      otherConfigSessions: count.optional(),
      refreshes: count.optional(),
      problem,
      recent: z
        .object({
          expiredTemporary: z.iso.datetime().optional(),
          expiredRenewable: z.iso.datetime().optional(),
          revokedByClient: z.iso.datetime().optional(),
          revokedOnReuse: z.iso.datetime().optional(),
        })
        .optional(),
    })
    .optional(),
  httpRequests: z
    .object({
      initialize: counter.optional(),
      "server/discover": counter.optional(),
      "tools/list": counter.optional(),
      "events/list": counter.optional(),
      "events/subscribe": counter.optional(),
      "events/unsubscribe": counter.optional(),
    })
    .optional(),
  subscriptionChanges: z
    .object({
      subscribe: z.object({ pending: count }).optional(),
      unsubscribe: z.object({ pending: count }).optional(),
      recent: z.array(change).max(16),
    })
    .optional(),
  events: queue.extend({ snowluma: queue.nullish(), telegram: queue.nullish() }).nullish(),
  notifications: z.object({ delivery: queue.optional(), listen: listen.optional(), problem }).optional(),
});
type Status = z.infer<typeof snapshot>;
type Counter = z.infer<typeof counter>;
type Change = z.infer<typeof change>;
type Outcome = z.infer<typeof outcome>;

const reasonHints: Record<string, string> = {
  header_mismatch: "核对代理转发的 Mcp-Method、Mcp-Name、MCP-Protocol-Version 与请求体。",
  missing_capability: "核对客户端与前端的 MCP 能力协商。",
  unsupported_protocol: "检查 MCP 协议版本与代理请求头，更新客户端和前端。",
  method_not_found: "核对已部署的事件开关和前端版本，重新扫描插件。",
  invalid_request: "检查 JSON-RPC 格式及 HTTP Content-Type。",
  parse_error: "检查请求体是否为完整 JSON。",
  invalid_params: "核对 events/list 中的定义与订阅参数。",
  invalid_name: "核对 events/list 返回的事件名称。",
  invalid_filter: "按 inputSchema 核对 arguments，通知中心使用空对象。",
  invalid_delivery: "核对 delivery 的 webhook 模式、HTTPS 地址和取消参数。",
  invalid_secret: "请让客户端核对 webhook 签名密钥格式。",
  invalid_options: "核对 ttlMs、cursor 与其他订阅选项。",
  not_enabled: "检查平台事件开关和前端、常驻进程的配置。",
  platform_offline: "先用 imdot status 检查平台连接与账号核验。",
  grant_inactive: "核对 OAuth 授权与配置范围，在客户端重新连接。",
  stopping: "等待常驻进程恢复后再试。",
  cancelled: "检查客户端取消记录和服务停止时间。",
  store_unavailable: "核对 .imdot 所有权、订阅文件格式及读取权限。",
  store_limit: "核对订阅上限、已暂停订阅与到期时间。",
  store_write_failed: "检查 .imdot 写权限与剩余磁盘空间。",
  invalid_url: "核对客户端提供的 HTTPS 地址格式。",
  blocked_address: "核对 callbackHosts 和系统 DNS 的所有 A/AAAA 记录，私网或保留地址会被拦截。",
  redirect: "回调拒绝重定向。请让接收端直接应答。",
  proxy_rejected: "检查代理认证以及向已校验公网 IP 和端口建立 CONNECT 隧道的权限。",
  payload_too_large: "缩小事件正文或媒体预览。",
  queue_full: "检查回调积压，收窄事件筛选条件。",
  challenge_failed: "核对接收端签名验证及 challenge 应答。",
  callback_failed: "查看同次订阅的 challenge 记录。",
  connection_failed: "检查服务所在环境的 DNS、出站代理和 TLS。",
  timeout: "检查回调网络与接收端耗时，单次时限为 10 秒。",
  http: "检查接收端状态码、签名校验和服务日志。",
};
const phaseHints = {
  dns: "检查常驻进程所在环境的系统 DNS 和全部 A/AAAA 记录。",
  tcp: "直连目标 TCP 未完成。检查出口、防火墙及常驻进程的 HTTPS_PROXY、HTTP_PROXY 和 NO_PROXY。",
  proxy_tcp: "检查代理主机解析、端口及常驻进程的 HTTPS_PROXY。",
  proxy_tls: "检查 HTTPS 代理自身的证书链、主机名和系统时间。",
  proxy_connect: "检查代理认证及到已校验公网 IP 和端口的 CONNECT 权限。",
  tls: "目标 TLS 握手未完成。比对服务系统 DNS 与可信解析，核对证书链、SNI 和时钟。代理 CONNECT 也使用本机校验的 IP。",
  request: "TLS 已连接。核对回调请求、响应头等待时间和服务端日志。",
  response: "检查回调 HTTP 状态与响应体，挑战应直接返回 2xx JSON。",
  challenge: "接收端应验证签名并用 JSON 原样返回 challenge。",
  transport: "检查服务所在环境的出站连接与代理。",
};
const detailHints = {
  http_status: "接收端应直接返回 2xx。检查签名验证与访问策略。",
  invalid_json: "检查回调响应是否为 JSON 对象。",
  mismatch: "检查响应中 challenge 字符串是否与请求完全相同。",
  body_too_large: "将挑战响应体限制在 4096 字节以内。",
};

function reason(value?: string) {
  return value && Object.hasOwn(reasonHints, value) ? value : undefined;
}

function advice(rpc?: Outcome, trace?: Change) {
  const key = reason(trace?.reason) ?? reason(rpc?.reason);
  const check = trace?.challenge;
  if (check?.outcome === "busy") return "并发挑战已满，等待现有请求完成。";
  if (check?.outcome === "cancelled") return reasonHints.cancelled;
  if (key === "blocked_address" || key === "redirect") return reasonHints[key];
  if (check?.detail) return detailHints[check.detail];
  if (check?.phase) return phaseHints[check.phase];
  if (key) return reasonHints[key];
  if (rpc?.code === -32015) return "回调失败。按 httpSeq 核对同一次验证的 challenge 阶段。";
  return "核对 MCP 版本、参数和反向代理，查看同次请求的本机记录。";
}

function summary(counter?: Counter, trace?: Change) {
  const rpc = counter?.lastRpc ?? trace;
  const parts = [];
  if (counter?.lastStatus) parts.push("HTTP " + counter.lastStatus);
  if (rpc) {
    parts.push("JSON-RPC " + rpc.outcome);
    if (rpc.code) parts.push(rpc.code);
    const key = reason(trace?.reason) ?? reason(rpc.reason);
    if (key) parts.push(key);
  } else parts.push("JSON-RPC 未记录");
  if (rpc?.httpSeq) parts.push("httpSeq " + rpc.httpSeq);
  if (trace) {
    if (trace.platform) parts.push(trace.platform);
    parts.push("#" + trace.seq);
    const check = trace.challenge;
    if (check && check.outcome !== "not_required") {
      parts.push("challenge " + check.outcome);
      if (check.phase) parts.push(check.phase);
      if (check.route) parts.push(check.route === "proxy" ? "经代理 CONNECT" : "直连");
      if (check.status) parts.push("回调 HTTP " + check.status);
      if (check.detail) parts.push(check.detail);
    }
    if (trace.effect) parts.push(trace.effect);
    if (trace.durationMs !== undefined) parts.push(trace.durationMs + " ms");
  }
  return parts.join(" · ");
}

function failed(counter: Counter) {
  return (
    counter.lastRpc?.outcome === "error" ||
    (counter.lastStatus !== undefined && (counter.lastStatus < 200 || counter.lastStatus >= 300))
  );
}

function inbound({ httpRequests: http }: Status, report: Report) {
  if (!http) {
    report("·", "入站 · 缺少 HTTP 计数。独立前端或 stdio 下请核对前端或代理日志。");
    return;
  }
  const methods = [
    "initialize",
    "server/discover",
    "tools/list",
    "events/list",
    "events/subscribe",
    "events/unsubscribe",
  ] as const;
  report(
    "·",
    "已鉴权 HTTP 入站 · " + methods.map((m) => m + " " + (http[m]?.received ?? "未知")).join(" · "),
  );
  for (const method of methods) {
    if (method === "events/subscribe" || method === "events/unsubscribe") continue;
    const counter = http[method];
    if (!counter?.received) continue;
    if (failed(counter))
      report("✗", method + " 最近一次 · " + summary(counter) + "。" + advice(counter.lastRpc));
    else if (method === "events/list")
      report(counter.lastRpc?.outcome === "success" ? "✓" : "·", method + " 最近一次 · " + summary(counter));
  }
  if (http["events/list"]?.received === 0)
    report(
      "·",
      "本次启动后未观察到已鉴权的 events/list，客户端可能使用缓存。重新扫描后核对 /mcp 路由、代理日志和计数变化。401 不计入此处。",
    );
}

function subscriptions(
  { httpRequests, subscriptionChanges: changes, events, notifications }: Status,
  report: Report,
) {
  const recent = changes?.recent ?? [];
  const active =
    events?.subscriptions ||
    events?.snowluma?.subscriptions ||
    events?.telegram?.subscriptions ||
    notifications?.delivery?.subscriptions;
  for (const method of ["events/subscribe", "events/unsubscribe"] as const) {
    const isSubscribe = method === "events/subscribe";
    const pending = (isSubscribe ? changes?.subscribe : changes?.unsubscribe)?.pending;
    if (pending) report("·", method + " 处理中 " + pending + " 次，稍后再查。");
    const counter = httpRequests?.[method];
    const http = counter?.received ? counter : undefined;
    const sequence = http?.lastRpc?.httpSeq;
    const entries = recent.filter((row) => row.method === method);
    // Never attach an old challenge to a new SDK rejection, even if both returned HTTP 200.
    const trace = http
      ? entries.findLast((row) => sequence !== undefined && row.httpSeq === sequence)
      : entries.at(-1);
    if (!http && !trace) {
      if (isSubscribe && !pending && active)
        report("·", "已有有效订阅。近期记录中没有 events/subscribe，重启后可以从磁盘恢复订阅。");
      else if (isSubscribe && !pending)
        report(
          "·",
          "近期未观察到 events/subscribe。核对插件事件列表、工作区的事件任务权限，在有插件权限的云端会话或 Dot 中明确请求订阅。",
        );
      continue;
    }
    const error = (http && failed(http)) || trace?.outcome === "error";
    const rpc = http?.lastRpc ?? trace;
    let line = method + " 最近一次 · " + summary(http, trace);
    if (http && !trace) line += " · 近期常驻进程记录中没有可关联的变更";
    if (error) line += "\n  建议 · " + advice(rpc, trace);
    else if (trace?.effect === "created" || trace?.effect === "renewed") line += " · 已保存";
    else if (trace?.effect === "removed" && trace.previousSubscribe)
      line += " · 已取消订阅 #" + trace.previousSubscribe;
    else if (trace?.effect === "removed") line += " · 已取消";
    else if (trace?.effect === "not_found") line += " · 取消时没有匹配的订阅";
    else if (trace?.effect === "cancelled_pending") line += " · 已中止等待中的订阅";
    report(error ? "✗" : rpc?.outcome === "success" && trace ? "✓" : "·", line);
    if (!error && trace) {
      const prior = entries.slice(0, entries.indexOf(trace)).findLast((row) => row.outcome === "error");
      if (prior) report("·", method + " 较早失败 · " + summary(undefined, prior));
    }
  }
}

function delivery(label: string, row: z.infer<typeof queue>, report: Report) {
  if (row.subscriptions === undefined) {
    if (row.problem) report("✗", label + " 订阅存储不可用。请检查 .imdot 目录、文件权限与账号配置。");
    return;
  }
  report(
    "·",
    label +
      " · 当前有效订阅 " +
      row.subscriptions +
      " · 累计受理 " +
      (row.accepted ?? "未知") +
      " · 失败 " +
      (row.failed ?? "未知") +
      " · 待投递 " +
      (row.pending ?? "未知"),
  );
  if (row.pendingRemovals)
    report(
      "✗",
      label + " 待删除 " + row.pendingRemovals + " 条。检查磁盘空间和权限，确认 pendingRemovals 归零再重启。",
    );
  if (row.suspended)
    report("·", label + " 暂停 " + row.suspended + " 条。核对 OAuth 授权，按需重新连接和续订。");
  if (row.blocked) report("✗", label + " 被拦截 " + row.blocked + " 条。核对 callbackHosts 与订阅目标。");
  if (row.problem && !row.pendingRemovals) {
    const failure = row.lastFailure;
    const key = reason(failure?.reason);
    report(
      "✗",
      label +
        " 投递异常" +
        (key ? " · " + key : "") +
        (failure?.status ? " · HTTP " + failure.status : "") +
        "。" +
        (key ? reasonHints[key] : "请检查投递队列与订阅存储。"),
    );
  } else if (row.subscriptions > 0 && row.accepted === 0)
    report("·", label + " 尚无受理记录。对照新入站消息、订阅筛选条件和通知偏好，检查投递计数变化。");
}

export function diagnoseStatus(input: unknown, report: Report) {
  const result = snapshot.safeParse(input);
  if (
    !result.success ||
    !(
      result.data.subscriptionChanges ||
      result.data.events ||
      result.data.notifications ||
      result.data.httpRequests ||
      result.data.oauth
    )
  )
    throw new PublicError("无法识别诊断数据。请提供 imdot status 的完整 JSON 输出。");
  const status = result.data;
  const { snowluma, telegram, events, notifications, oauth } = status;
  if (!status.ready) report("·", "常驻进程尚未全部就绪。用 imdot status 检查平台与投递组件。");
  for (const [name, source] of [
    ["QQ", snowluma],
    ["Telegram", telegram],
  ] as const) {
    if (source?.state && source.state !== "ready")
      report("✗", name + " 连接未就绪。先核对平台认证和连接状态。");
  }
  if (oauth) {
    if (oauth.problem || oauth.sessions === undefined)
      report("✗", "OAuth 状态不可用。检查授权存储与 .imdot 权限。");
    else if (!oauth.sessions) {
      report(
        "✗",
        "OAuth · 当前配置有效授权 0。" +
          (oauth.otherConfigSessions ? "同域名还有其他配置的授权，核对账号和权限范围。" : "") +
          "从插件重新连接并完成配对。",
      );
      const history = oauth.recent;
      if (history?.expiredTemporary || history?.expiredRenewable)
        report("·", "近 7 天有授权到期记录，核对授权期限与客户端续期。");
      if (history?.revokedByClient) report("·", "近 7 天有客户端撤销授权记录。");
      if (history?.revokedOnReuse)
        report("·", "近 7 天有刷新令牌重用导致的撤销。检查并发刷新与代理自动重试。");
    } else {
      report("✓", "OAuth · 有效授权 " + oauth.sessions + " · 有效访问令牌 " + (oauth.activeAccess ?? "未知"));
      if (oauth.activeAccess === 0 && oauth.renewable)
        report(
          "·",
          "存在可续期授权。请从客户端调用一次只读工具，观察 refreshes（当前 " +
            (oauth.refreshes ?? "未知") +
            "）是否增加。",
        );
    }
  }
  inbound(status, report);
  subscriptions(status, report);
  if (status.incoming !== undefined) report("·", "平台入站事件 " + status.incoming + " 条（所有平台合计）");
  if (events?.snowluma) delivery("QQ", events.snowluma, report);
  if (events?.telegram) delivery("Telegram", events.telegram, report);
  if (events && !events.snowluma && !events.telegram)
    delivery(snowluma ? "QQ" : telegram ? "Telegram" : "平台", events, report);
  // Older status snapshots have a mail queue at the same path.
  if (notifications?.delivery?.subscriptions !== undefined)
    delivery("imdot.notification", notifications.delivery, report);
  const listener = notifications?.listen;
  if (listener) {
    if (!listener.available)
      report(
        "✗",
        "imdot_listen 存储不可用。请检查 .imdot/listen.sqlite 的权限、完整性和磁盘空间。普通通知仍独立投递。",
      );
    else {
      report(
        "·",
        `imdot_listen · 等待 ${listener.waiting} · 待确认 ${listener.held} · 未结算 ${listener.pending} · 已确认 ${listener.acked} · 兜底入队 ${listener.fallback}`,
      );
      if (listener.buffered) report("·", `待下次监听提取 ${listener.buffered} 条，确认退出或逾期后转回调。`);
      if (listener.held || listener.acked)
        report("·", "等待 ACK 或已确认的通知不会立即增加回调受理数。未确认时，请核对到期后的兜底投递。");
      if (listener.failures)
        report("·", `监听存储累计异常 ${listener.failures} 次。请检查磁盘空间、权限和近期日志。`);
    }
  }
  if (notifications?.problem) report("✗", "通知中心不可用。请检查偏好与订阅存储。");
  report(
    "·",
    "计数自常驻进程启动起汇总。回调 2xx 只表示接收端受理，插件可见性、任务创建与唤醒结果需在客户端确认。",
  );
}
