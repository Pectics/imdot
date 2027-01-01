import { randomUUID } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { z } from "zod";
import { snowToken, type SnowLumaConfig } from "../config.js";
import { PublicError, log, safeError } from "../errors.js";
import { outbound } from "../proxy.js";
import { granted, scopeOf, writeAction } from "./extended/index.js";
import { cachedMediaId, createStreamCollector, type StreamCollector } from "./extended/streams.js";
import { forwardResource, resourceId } from "./payloads.js";
import { RequestInbox } from "./requests.js";
import { UploadVault } from "./uploads.js";
import { checkWriteTarget } from "./targets.js";
import { decodeEvent } from "./messages.js";
import { messageId, qqId, type SnowEvent } from "./filters.js";

// This is the entire optional notification read surface. In particular, no
// client or message segment can supply a method name or a download URL.
const previewQuery = z.discriminatedUnion("action", [
  z.object({ action: z.literal("get_forward_msg"), id: resourceId }),
  z.object({ action: z.literal("get_group_info"), group_id: qqId }),
  z.object({ action: z.literal("get_group_member_info"), group_id: qqId, user_id: qqId }),
  z.object({ action: z.literal("get_stranger_info"), user_id: qqId }),
  z.object({ action: z.literal("download_file_image_stream"), file_id: cachedMediaId }),
]);
export type PreviewQuery = z.infer<typeof previewQuery>;

type Response = { status: "ok"; retcode: 0; data: unknown };
type Pending = {
  socket: WebSocket;
  timer: NodeJS.Timeout;
  collect?: StreamCollector;
  resolve: (value: Response) => void;
  reject: (error: Error) => void;
};
const packet = z.looseObject({
  post_type: z.string().optional(),
  echo: z.string().nullish(),
  status: z.string().optional(),
  retcode: z.number().optional(),
});
const disconnected = () => new PublicError("SnowLuma 连接中断，写操作结果可能未知。请先核实，勿盲目重发。");
class AccountError extends PublicError {}
class CapacityError extends PublicError {
  constructor(message: string) {
    super(message, -32603, "not_submitted");
  }
}

export class SnowLumaConnection {
  private socket?: WebSocket;
  private readonly conversions = new Set<WebSocket>();
  private readonly previews = new Set<WebSocket>();
  private readonly pending = new Map<string, Pending>();
  private readonly inbox = new RequestInbox();
  private readonly duringLogin: unknown[] = [];
  private readonly uploads = new UploadVault();
  private readonly token: string;
  private account?: number;
  private stopped = false;
  private retry?: NodeJS.Timeout;
  private health?: NodeJS.Timeout;
  private failures = 0;
  private connections = 0;
  private lastReadyAt?: string;
  private nextAttemptAt?: string;
  private state: "connecting" | "ready" | "offline" = "offline";
  private problem?: string;

  constructor(
    private readonly config: SnowLumaConfig,
    private readonly onMessage: (event: SnowEvent, packet: unknown) => void,
    file: string,
    private readonly rememberSent?: (groupId: number, messageId: number) => void,
  ) {
    this.token = snowToken(file, config);
    this.account = config.selfId;
  }

  assertReceipt(action: string, data: unknown) {
    this.uploads.assertCurrent(action, data);
  }

  get online() {
    return this.state === "ready" && this.socket?.readyState === WebSocket.OPEN;
  }
  get status() {
    return {
      state: this.state,
      problem: this.problem,
      pending: this.pending.size,
      connections: this.connections,
      lastReadyAt: this.lastReadyAt,
      nextAttemptAt: this.nextAttemptAt,
    };
  }

  private onPacket(ws: WebSocket, raw: WebSocket.RawData) {
    if (this.socket !== ws && !this.conversions.has(ws) && !this.previews.has(ws)) return;
    let value: unknown;
    try {
      value = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const parsed = packet.safeParse(value);
    if (!parsed.success) return;
    const msg = parsed.data;
    if (msg.echo != null) {
      const pending = this.pending.get(msg.echo);
      if (!pending || pending.socket !== ws) return;
      // Intermediate streaming frames share the original echo and deadline.
      if (pending.collect) {
        try {
          const response = pending.collect(msg);
          if (!response) return;
          pending.resolve(response);
        } catch (error) {
          pending.reject(safeError(error));
        }
      } else if (msg.status === "ok" && msg.retcode === 0 && "data" in msg) {
        pending.resolve({ status: "ok", retcode: 0, data: msg.data });
      } else if (msg.status === "failed" || (msg.retcode !== undefined && msg.retcode !== 0)) {
        pending.reject(
          new PublicError(
            "SnowLuma 拒绝了操作（retcode " + (msg.retcode ?? "未知") + "），请检查权限、参数和上游版本。",
          ),
        );
      } else {
        pending.reject(new PublicError("SnowLuma 响应格式异常，操作结果未知。"));
      }
      this.pending.delete(msg.echo);
      clearTimeout(pending.timer);
      return;
    }
    if (ws !== this.socket) return; // Auxiliary sockets never deliver events.
    if (msg.post_type === "request") {
      if (!granted(this.config, "list_pending_requests")) return;
      if (this.online && this.account) this.inbox.observe(msg, this.account);
      else if (
        this.state === "connecting" &&
        this.duringLogin.length < 32 &&
        Buffer.byteLength(raw.toString()) <= 16384
      ) {
        // An upstream event can arrive before the login reply. Never publish
        // the bounded buffer until the same socket has passed both checks.
        this.duringLogin.push(msg);
      }
      return;
    }
    if (!this.online) return;
    if (
      msg.post_type === "notice" &&
      msg.notice_type === "bot_status" &&
      msg.sub_type === "offline" &&
      msg.self_id === this.account
    ) {
      this.problem = "QQ 会话离线。";
      ws.terminate();
      return;
    }
    if (!this.config.selfId) return;
    if (
      this.rememberSent &&
      (msg.post_type === "message_sent" || msg.post_type === "message") &&
      msg.message_type === "group" &&
      msg.self_id === this.account &&
      msg.user_id === this.account
    ) {
      const group = z.int().positive().safeParse(msg.group_id);
      const sent = messageId.safeParse(msg.message_id);
      if (group.success && sent.success) this.rememberSent(group.data, sent.data);
      return;
    }
    const event = decodeEvent(value, this.config.selfId);
    // The notification adapter can read display metadata synchronously. Keep the
    // signed event and the mandatory-mail payload independent of the wire packet.
    if (event) this.onMessage(event, value);
  }

  private request(
    action: string,
    params: Record<string, unknown>,
    deadline?: number,
    ws = this.socket,
  ): Promise<Response> {
    if (ws?.readyState !== WebSocket.OPEN)
      return Promise.reject(new PublicError("连接中断，操作未提交。", -32603, "not_submitted"));
    if (this.pending.size >= 64) return Promise.reject(new CapacityError("上游请求繁忙，请稍后重试。"));
    const remaining = deadline === undefined ? this.config.timeoutMs : deadline - Date.now();
    if (remaining <= 0)
      return Promise.reject(new PublicError("等待账号核验超时，操作未提交。", -32603, "not_submitted"));
    // No local capacity or deadline failure can invalidate a pending request.
    // Consume its one-use ID synchronously, immediately before submission.
    if (scopeOf(action) === "request") params = this.inbox.consume(action, params);
    const echo = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        const message = writeAction(action)
          ? "SnowLuma 请求超时，写操作结果未知。请先核实，勿盲目重发。"
          : "SnowLuma 查询超时。";
        reject(new PublicError(message));
      }, remaining);
      this.pending.set(echo, {
        socket: ws,
        resolve,
        reject,
        timer,
        collect: createStreamCollector(action, params),
      });
      ws.send(JSON.stringify({ action, params, echo }), (error) => {
        if (error && this.pending.delete(echo)) {
          clearTimeout(timer);
          reject(disconnected());
        }
      });
    });
  }

  async invoke(action: string, params: Record<string, unknown>): Promise<Response> {
    if (!this.online) throw new PublicError("QQ 尚未就绪，请检查 daemon 状态。" + (this.problem ?? ""));
    const ws = this.socket;
    if (!granted(this.config, action)) throw new PublicError("工具不存在或未授权，未提交。", -32602);
    const writing = writeAction(action);
    const scope = scopeOf(action);
    const deadline = Date.now() + this.config.timeoutMs;
    if (action === "get_record" && params.out_format !== undefined)
      return this.isolatedRead("get_record", params, deadline);
    // The QQ login may change without the WebSocket closing. Do not wait until
    // the next periodic check to discover that a write would use another account.
    if (!writing && action !== "get_login_info" && action !== "get_status") {
      // A user can switch QQ accounts while leaving the WebSocket open.
      // Never serve private reads for a newly observed login before a heartbeat.
      try {
        this.checkLogin(await this.request("get_login_info", {}, deadline));
        if (this.socket !== ws || !this.online) throw disconnected();
      } catch (error) {
        if (error instanceof AccountError) this.invalidate(ws, error);
        throw new PublicError("查询前账号核验失败。" + safeError(error).message);
      }
    }
    if (writing) {
      try {
        await this.checkAccount(deadline);
        await checkWriteTarget(
          this.config,
          params,
          async (message_id) => {
            if (this.socket !== ws || !this.online) throw disconnected();
            return (await this.request("get_msg", { message_id }, deadline)).data;
          },
          scope,
        );
        if (this.socket !== ws || !this.online) throw new PublicError("连接已变更。");
      } catch (error) {
        // A transient read failure also stops this write, but must not abort
        // other in-flight operations on an otherwise healthy connection.
        if (error instanceof AccountError) this.invalidate(ws, error);
        throw new PublicError("写入前账号或目标核验失败，操作未提交。" + safeError(error).message);
      }
    }
    if (action === "list_pending_requests")
      return { status: "ok", retcode: 0, data: this.inbox.list(params) };
    if (action === "get_forward_msg" && Number(params.message_id) < 0) {
      if (!granted(this.config, "get_msg"))
        throw new PublicError("负数消息 ID 需要 get_msg 权限，请改用合并转发资源 id。", -32602);
      const message_id = Number(params.message_id);
      const raw = await this.request("get_msg", { message_id }, deadline);
      const id = forwardResource(raw.data, message_id, this.account);
      if (!id || this.socket !== ws || !this.online)
        throw new PublicError("未能核实合并转发资源，请直接提供原消息 forward 段的 id。");
      params = { id };
    }
    const data = await this.uploads.run(
      action,
      params,
      async (wire) => (await this.request(action, wire, deadline)).data,
    );
    const result: Response = { status: "ok", retcode: 0, data: this.inbox.decorate(action, data) };
    if (action === "get_login_info" || action === "get_status") {
      try {
        if (action === "get_login_info") this.checkLogin(result);
        else this.checkStatus(result);
      } catch (error) {
        this.invalidate(ws, error);
        if (action === "get_login_info") throw error;
        // Preserve the native response to an explicit status query.
      }
    }
    if (
      (action === "send_group_msg" || action === "send_private_msg" || action === "send_msg") &&
      !z.object({ message_id: messageId }).safeParse(result.data).success
    ) {
      throw new PublicError("未获得有效的 SnowLuma 消息 ID，发送结果未知，请先核实。");
    }
    if (
      this.rememberSent &&
      typeof params.group_id === "number" &&
      params.message_type !== "private" &&
      [
        "send_group_msg",
        "send_group_forward_msg",
        "send_custom_face",
        "send_msg",
        "send_forward_msg",
        "forward_group_single_msg",
        "send_group_ai_record",
      ].includes(action)
    ) {
      const sent = z.object({ message_id: messageId }).safeParse(result.data);
      if (sent.success) this.rememberSent(params.group_id, sent.data.message_id);
    }
    return result;
  }

  private checkLogin(login: Response) {
    const identity = z.object({ user_id: z.int().positive() }).safeParse(login.data);
    if (!identity.success || (this.account !== undefined && identity.data.user_id !== this.account)) {
      throw new AccountError("SnowLuma 登录账号与 snowluma.selfId 不匹配。");
    }
    this.account = identity.data.user_id;
  }

  private checkStatus(status: Response) {
    if (!z.object({ online: z.literal(true), good: z.literal(true) }).safeParse(status.data).success) {
      throw new AccountError("SnowLuma 已连接，但 QQ 状态异常或离线。");
    }
  }

  private async checkAccount(deadline?: number) {
    this.checkLogin(await this.request("get_login_info", {}, deadline));
    this.checkStatus(await this.request("get_status", {}, deadline));
  }

  private invalidate(ws: WebSocket | undefined, error: unknown) {
    if (ws && this.socket === ws) {
      this.problem = safeError(error).message;
      ws.terminate();
    }
  }

  private monitor(ws: WebSocket, interval = 30_000) {
    this.health = setTimeout(async () => {
      if (this.socket !== ws || !this.online) return;
      try {
        await this.checkAccount();
        if (this.socket === ws && this.online) this.monitor(ws);
      } catch (error) {
        // Local congestion says nothing about the account. Keep the socket
        // and its in-flight acknowledgements alive, then probe again soon.
        if (error instanceof CapacityError && this.socket === ws && this.online) this.monitor(ws, 1000);
        else this.invalidate(ws, error);
      }
    }, interval);
  }

  private dial() {
    const ws = new WebSocket(this.config.url, {
      agent: outbound().webSocketAgent(this.config.url),
      headers: { Authorization: "Bearer " + this.token },
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      handshakeTimeout: this.config.timeoutMs,
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: 4 * 1024 * 1024,
    });
    ws.on("error", () => {
      /* Never expose URLs or remote errors. The close handler reconnects. */
    });
    ws.on("message", (raw) => this.onPacket(ws, raw));
    return ws;
  }

  async readPreview(query: PreviewQuery, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    const { action, ...params } = previewQuery.parse(query);
    if (!this.online || !this.config.selfId || !granted(this.config, action)) return;
    const deadline = Date.now() + this.config.timeoutMs;
    return (await this.isolatedRead(action, params, deadline, signal)).data;
  }

  // Large forwards, cached downloads and voice conversions must not disconnect
  // the primary WS, acknowledge writes or replay incoming messages. Keep
  // separate limits so a notification can't consume the voice conversion slots.
  private async isolatedRead(
    action: "get_record" | PreviewQuery["action"],
    params: Record<string, unknown>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    const voice = action === "get_record";
    const sockets = voice ? this.conversions : this.previews;
    if (sockets.size >= 2) throw new CapacityError(voice ? "语音转码繁忙，请稍后重试。" : "通知预览繁忙。");
    const main = this.socket;
    const ws = this.dial();
    sockets.add(ws);
    const cancel = () => ws.terminate();
    signal?.addEventListener("abort", cancel, { once: true });
    let problem = new PublicError(voice ? "语音转码连接中断。请改查原始语音信息。" : "预览读取中断。");
    ws.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH")
        problem = new PublicError(
          voice
            ? "语音转码结果超出单帧 4 MiB 限制。请省略 out_format 查询原始语音信息。"
            : "预览超出单帧限制。",
        );
    });
    ws.once("close", () => {
      sockets.delete(ws);
      for (const [echo, pending] of this.pending) {
        if (pending.socket !== ws) continue;
        this.pending.delete(echo);
        clearTimeout(pending.timer);
        pending.reject(problem);
      }
    });
    try {
      await once(ws, "open", { signal });
      this.checkLogin(await this.request("get_login_info", {}, deadline, ws));
      if (!this.online || this.socket !== main) throw disconnected();
      signal?.throwIfAborted();
      return await this.request(action, params, deadline, ws);
    } catch (error) {
      if (error instanceof AccountError) this.invalidate(main, error);
      throw error instanceof PublicError ? error : problem;
    } finally {
      signal?.removeEventListener("abort", cancel);
      sockets.delete(ws);
      ws.terminate();
    }
  }

  private async open(): Promise<void> {
    this.state = "connecting";
    const ws = this.dial();
    this.socket = ws;
    ws.once("close", () => {
      if (this.socket !== ws) return;
      this.socket = undefined;
      this.state = "offline";
      clearTimeout(this.health);
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(disconnected());
      }
      this.pending.clear();
      for (const socket of this.conversions) socket.terminate();
      for (const socket of this.previews) socket.terminate();
      this.uploads.clear();
      this.inbox.clear();
      this.duringLogin.length = 0;
      if (!this.stopped) this.schedule();
    });
    try {
      await once(ws, "open");
      await this.checkAccount();
      if (this.socket !== ws || ws.readyState !== WebSocket.OPEN) throw disconnected();
      this.failures = 0;
      this.state = "ready";
      if (this.account) for (const event of this.duringLogin) this.inbox.observe(event, this.account);
      this.duringLogin.length = 0;
      this.connections++;
      this.lastReadyAt = new Date().toISOString();
      this.problem = undefined;
      this.monitor(ws);
    } catch (error) {
      this.problem = connectionProblem(error);
      ws.terminate();
      throw new PublicError(this.problem);
    }
  }

  private schedule() {
    if (this.retry || this.stopped) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5));
    this.nextAttemptAt = new Date(Date.now() + delay).toISOString();
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.nextAttemptAt = undefined;
      this.start();
    }, delay);
  }

  start() {
    if (this.socket || this.stopped) return;
    void this.open().catch((error) => {
      if (this.stopped) return;
      this.state = "offline";
      log(safeError(error).message + " 将自动重连。");
      this.schedule();
    });
  }

  async verify() {
    try {
      await this.open();
    } finally {
      this.close();
    }
  }

  close() {
    this.stopped = true;
    clearTimeout(this.health);
    clearTimeout(this.retry);
    this.state = "offline";
    this.socket?.terminate();
  }
}

function connectionProblem(error: unknown) {
  if (error instanceof PublicError) return error.message;
  const code = (error as NodeJS.ErrnoException)?.code;
  const status = error instanceof Error && /^Unexpected server response: (\d{3})$/.exec(error.message);
  if (status) return "SnowLuma WebSocket 握手失败（HTTP " + status[1] + "），请检查路径与 Bearer 权限。";
  if (code === "ECONNRESET")
    return "SnowLuma 连接被重置（ECONNRESET）。请先重试，若持续失败请检查网络、代理和 WebSocket 服务。";
  if (typeof code === "string" && /^[A-Z0-9_]{2,64}$/.test(code)) {
    return "SnowLuma 连接失败（" + code + "），请检查 DNS、TLS 证书及端口。";
  }
  if (error instanceof Error && error.message.includes("timed out")) return "SnowLuma WebSocket 握手超时。";
  return "无法连接 SnowLuma，请检查正向 WS 地址、TLS、端口与访问令牌。";
}
