import { createHash, randomUUID } from "node:crypto";
import { type SnowLumaConfig } from "../config.js";
import { PublicError, log, safeError } from "../errors.js";
import { debounceMs, packetReader, type NotificationPart, type Prepare } from "../notifications/batch.js";
import type { TelegramConfig } from "../telegram/config.js";

import { matchesEvent, type IncomingEvent } from "./routing.js";
import { SubscriptionChange, SubscriptionError } from "./diagnostics.js";
import { eventName, parseSubscription, subscriptionId } from "./protocol.js";
import { WebhookQueue } from "./queue.js";
import { grantId, SubscriptionStore } from "./store.js";
import {
  CallbackVerifier,
  callbackReason,
  callbackUrl,
  httpsPost,
  postWithDeadline,
  type Post,
} from "./webhook.js";

const maxRetries = 2;
const rotationWindow = 300_000;
type Mutation = { controller: AbortController; pending: Promise<unknown> };
type Revision = { generation: symbol; blocked: boolean; subscribeSeq?: number };
export type NotificationTarget = {
  id: string;
  generation: symbol;
  grant?: string;
  binding: string;
  expires: number;
};
type Window = {
  id: string;
  parts: NotificationPart[];
  timer: NodeJS.Timeout;
};
type NotificationScope = {
  notificationOwner: string;
  callbackHosts?: string[];
};
type Failure = "queue_full" | "internal" | "http" | ReturnType<typeof callbackReason>;

export class McpEvents {
  private readonly store: SubscriptionStore;
  private readonly verify: CallbackVerifier;
  private readonly timer: NodeJS.Timeout;
  private readonly owner: number | string;
  private stopping = false;
  private readonly mutations = new Map<string, Mutation>();
  private readonly revisions = new Map<string, Revision>();
  private readonly removals = new Set<string>();
  private readonly windows = new Map<symbol, Window>();
  private readonly queue = new WebhookQueue((reason) => this.fail(reason));
  private readonly counts = {
    attempts: 0,
    accepted: 0,
    failed: 0,
    skipped: 0,
    retries: 0,
    exhausted: 0,
    timeouts: 0,
    dropped: 0,
  };
  private problem?: string;
  private storageProblem?: string;
  private lastFailure?: { at: string; reason: Failure; status?: number };
  private nextLog = 0;

  constructor(
    dir: string,
    private readonly config: SnowLumaConfig | TelegramConfig | NotificationScope,
    private readonly authorized: () => boolean,
    private readonly post: Post = httpsPost(config.callbackHosts),
    private readonly grantActive: (grant: string) => boolean | number = () => false,
  ) {
    const owner =
      "notificationOwner" in config
        ? config.notificationOwner
        : "botId" in config
          ? config.botId
          : config.selfId;
    if (("events" in config && !config.events) || !owner)
      throw new PublicError("MCP Events 未配置。", -32601);
    this.owner = owner;
    this.store = new SubscriptionStore(dir, owner, "botId" in config);
    this.verify = new CallbackVerifier(post);
    for (const row of this.store.values()) {
      // 域名限制可能在停机期间改变。保留原记录供客户端取消或所有者恢复配置。
      let blocked = false;
      try {
        callbackUrl(row.url, config.callbackHosts);
      } catch {
        blocked = true;
      }
      this.revisions.set(row.id, { generation: Symbol(), blocked });
    }
    this.maintain();
    this.timer = setInterval(() => this.maintain(), 30_000);
    this.timer.unref();
  }

  get status() {
    let subscriptions = 0;
    let suspended = 0;
    let blocked = 0;
    const now = Date.now();
    for (const row of this.store.values()) {
      const revision = this.revisions.get(row.id);
      if (!revision || row.expires <= now) continue;
      if (!this.granted(row.grant)) suspended++;
      else if (revision.blocked) blocked++;
      else subscriptions++;
    }
    const queue = this.queue.status;
    return {
      subscriptions,
      suspended,
      blocked,
      pendingRemovals: this.removals.size,
      ...queue,
      ...(typeof this.owner === "string" && {
        debouncing: this.windows.size,
        pending: queue.pending + this.windows.size,
      }),
      ...this.counts,
      skipped: this.counts.skipped + queue.cancelled + queue.aborted,
      problem: this.storageProblem ?? this.problem,
      lastFailure: this.lastFailure,
    };
  }

  // A renewable connection can outlive its access token. Bound the granted
  // TTL to the authorization itself, including when it was shortened.
  private grantExpiry(grant?: string, unavailable?: () => void) {
    if (grant === undefined) return Infinity;
    try {
      const value = this.grantActive(grant);
      if (value === true) return Infinity;
      return typeof value === "number" && Number.isSafeInteger(value) ? value : 0;
    } catch {
      unavailable?.();
      return 0;
    }
  }

  private granted(grant?: string) {
    return this.grantExpiry(grant) > Date.now();
  }

  private mute(id: string) {
    const revision = this.revisions.get(id);
    if (!revision) return;
    this.revisions.delete(id);
    this.removals.add(id);
    this.cancelDelivery(revision.generation);
  }

  private prune() {
    const now = Date.now();
    this.verify.prune(now);
    for (const row of this.store.values()) if (row.expires <= now) this.mute(row.id);
    // 先停发，后一次性提交删除。写盘失败时保留待删除集合，重复取消也会重试。
    try {
      this.store.prune(now, this.removals);
      this.removals.clear();
      this.storageProblem = undefined;
    } catch (error) {
      this.storageProblem = safeError(error).message;
      throw error;
    }
  }

  private maintain() {
    try {
      this.prune();
    } catch {
      this.report("订阅文件清理失败，请检查磁盘空间和 .imdot 权限。");
    }
  }

  async change(params: unknown, cancel: boolean, grant?: string, change = new SubscriptionChange()) {
    if (this.stopping) throw new SubscriptionError("stopping", "MCP Events 正在停止。");
    const { url, rule, secret, ttlMs, truncated } = parseSubscription(params, cancel);
    if (!this.store.accepts(rule)) throw new SubscriptionError("not_enabled", "此平台未启用该事件。", -32602);
    const id = subscriptionId(this.owner, url, rule);
    if (grant !== undefined && (!grantId.safeParse(grant).success || !this.granted(grant)))
      throw new SubscriptionError("grant_inactive", "OAuth 授权无效，请重新授权。");
    const prior = this.mutations.get(id);
    if (cancel) {
      // 取消不排在网络验证之后，也不能让之前排队的刷新在取消后重新写入。
      const row = this.store.active(id);
      if (row && row.grant === grant) change.previousSubscribe = this.revisions.get(id)?.subscribeSeq;
      prior?.controller.abort();
      this.mutations.delete(id);
      this.mute(id);
      const removing = this.removals.has(id);
      if (removing) change.effect = "removal_pending";
      this.prune();
      change.effect = removing ? "removed" : prior ? "cancelled_pending" : "not_found";
      return {};
    }

    const controller = prior?.controller ?? new AbortController();
    const { signal } = controller;
    const mutate = async (): Promise<Record<string, unknown>> => {
      if (signal.aborted) throw new SubscriptionError("cancelled", "订阅变更已取消。");
      if (!this.authorized() || !secret)
        throw new SubscriptionError("platform_offline", "平台账号尚未就绪，无法订阅。");
      if (!this.granted(grant)) throw new SubscriptionError("grant_inactive", "OAuth 授权无效，请重新授权。");
      callbackUrl(url, this.config.callbackHosts);
      const destination = { id, url, secret };
      await this.verify.verify(this.owner, destination, signal, grant, change.challenge);
      if (signal.aborted) throw new SubscriptionError("cancelled", "订阅变更已取消。");
      if (!this.authorized()) throw new SubscriptionError("platform_offline", "平台连接已断开，请重新订阅。");
      if (!this.granted(grant)) throw new SubscriptionError("grant_inactive", "OAuth 授权无效，请重新授权。");
      this.prune();
      const now = Date.now();
      const old = this.store.active(id, now);
      const revision = this.revisions.get(id);
      const sameGrant = old && old.grant === grant;
      const previous = sameGrant
        ? old.secret !== secret
          ? { secret: old.secret, until: now + rotationWindow }
          : old.previous
        : undefined;
      const expires = Math.min(now + ttlMs, this.grantExpiry(grant));
      if (expires <= now) throw new SubscriptionError("grant_inactive", "OAuth 授权已失效，请重新授权。");
      const instance = "notification" in rule ? (sameGrant ? old.instance : randomUUID()) : undefined;
      this.store.set({ ...destination, owner: this.owner, grant, rule, expires, previous, instance });
      // Claim persistence only after the store's atomic replacement has succeeded.
      change.effect = sameGrant ? "renewed" : "created";
      if (sameGrant) change.previousSubscribe = revision?.subscribeSeq;
      // 仅同一授权的连续续期可继承队列和旧签名。
      const generation = sameGrant && revision ? revision.generation : Symbol();
      this.revisions.set(id, { generation, blocked: false, subscribeSeq: change.seq });
      if (revision && revision.generation !== generation) this.cancelDelivery(revision.generation);
      return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated };
    };
    const pending = prior ? prior.pending.then(mutate, mutate) : mutate();
    this.mutations.set(id, { controller, pending });
    try {
      return await pending;
    } finally {
      if (this.mutations.get(id)?.pending === pending) this.mutations.delete(id);
    }
  }

  dispatch(event: IncomingEvent) {
    const owner = "telegram" in event ? event.data.bot_id : event.data.self_id;
    if (this.stopping || owner !== this.owner || !this.authorized()) return;
    for (const sub of this.store.values()) {
      const revision = this.revisions.get(sub.id);
      if (!revision || sub.expires <= Date.now()) continue;
      if (!matchesEvent(sub.rule, event)) continue;
      if (revision.blocked || !this.granted(sub.grant)) {
        this.counts.skipped++;
        continue;
      }
      const { id } = sub;
      const { generation } = revision;
      const eventId = "evt_" + randomUUID();
      const body = JSON.stringify({
        eventId,
        name: eventName(sub.rule),
        timestamp: event.timestamp,
        data: event.data,
        cursor: null,
      });
      this.queue.enqueue(generation, sub.url, (signal, attempt) =>
        this.deliver(id, generation, eventId, body, signal, attempt),
      );
    }
  }

  // Snapshot eligible recipients at ingress. A generation survives same-grant
  // renewals, while cancellation and grant replacement cancel outstanding deliveries.
  *notificationTargets(countSkipped = true): Generator<NotificationTarget> {
    if (this.stopping || typeof this.owner !== "string" || !this.authorized()) return;
    for (const row of this.store.values()) {
      const target = this.notificationTarget(row.id);
      if (target) yield target;
      else if (countSkipped && row.expires > Date.now() && this.revisions.has(row.id)) this.counts.skipped++;
    }
  }

  // This check does not require a live platform connection: a restored outbox
  // can distinguish an offline source from an expired or replaced subscription.
  notificationTarget(id: string, unavailable?: () => void): NotificationTarget | undefined {
    const revision = this.revisions.get(id);
    const row = this.store.active(id);
    if (!revision || revision.blocked || !row || !("notification" in row.rule)) return;
    const expires = Math.min(row.expires, this.grantExpiry(row.grant, unavailable));
    if (expires <= Date.now()) return;
    const binding = createHash("sha256")
      .update(JSON.stringify([id, row.instance, row.grant]))
      .digest("base64url");
    return { id, generation: revision.generation, grant: row.grant, binding, expires };
  }

  private active(id: string, generation: symbol) {
    const revision = this.revisions.get(id);
    if (revision?.generation !== generation || revision.blocked || !this.authorized()) return;
    const row = this.store.active(id);
    if (row && this.granted(row.grant)) return row;
  }

  // One non-sliding window per live notification subscription. Incoming
  // traffic cannot indefinitely postpone the oldest item, or join a new grant.
  enqueueNotification(
    { id, generation, expires }: NotificationTarget,
    prepare: Prepare,
    delivery: Omit<NotificationPart, "prepare">,
  ) {
    const row = this.active(id, generation);
    if (!row || !("notification" in row.rule) || this.stopping) return false;
    if (delivery.release && this.queue.full) return false;
    let window = this.windows.get(generation);
    if (!window) {
      const delay = Math.max(0, Math.min(debounceMs, expires - Date.now() - debounceMs));
      const timer = setTimeout(() => this.flush(generation), delay);
      window = { id, timer, parts: [] };
      this.windows.set(generation, window);
    }
    window.parts.push({ ...delivery, prepare });
    return true;
  }

  private cancelDelivery(generation: symbol) {
    const window = this.windows.get(generation);
    if (window) {
      clearTimeout(window.timer);
      this.windows.delete(generation);
      for (const part of window.parts) part.release?.();
      this.counts.skipped += window.parts.length;
    }
    this.queue.cancel(generation);
  }

  private flush(generation: symbol) {
    const window = this.windows.get(generation);
    if (!window) return;
    clearTimeout(window.timer);
    this.windows.delete(generation);
    const { id, parts } = window;
    let settled = 0;
    const release = () => {
      for (let i = settled; i < parts.length; i++) parts[i]!.release?.();
    };
    const row = this.active(id, generation);
    if (!row) {
      this.counts.skipped += parts.length;
      return release();
    }
    // A retry holds the exact serialized packet. Each following packet gets
    // its own retry budget, and only the completed prefix can be retired.
    const next = packetReader(parts);
    let current: { eventId: string; body: string; count: number } | undefined;
    let attempt = 0;
    const run = async (signal: AbortSignal) => {
      while (!signal.aborted && settled < parts.length) {
        if (!this.active(id, generation)) {
          this.counts.skipped += parts.length - settled;
          return;
        }
        current ??= await next(signal);
        if (signal.aborted) return;
        const end = settled + current.count;
        const retry = await this.deliver(
          id,
          generation,
          current.eventId,
          current.body,
          signal,
          attempt,
          () => {
            while (settled < end) parts[settled++]!.settle?.();
          },
        );
        if (retry !== undefined) {
          attempt++;
          return retry;
        }
        if (settled !== end) return;
        current = undefined;
        attempt = 0;
      }
    };
    if (!this.queue.enqueue(generation, row.url, run, release)) release();
  }

  private report(message: string) {
    const now = Date.now();
    if (now < this.nextLog) return;
    this.nextLog = now + 5000;
    log("MCP Events · " + message);
  }

  private fail(reason: Failure, status?: number) {
    this.counts.failed++;
    this.lastFailure = { at: new Date().toISOString(), reason, status };
    if (reason === "queue_full") {
      this.counts.dropped++;
      this.problem = "Webhook 待投递队列已满，已丢弃事件。";
    } else if (reason === "http") this.problem = "回调端点返回 HTTP " + status + "。";
    else this.problem = "Webhook 回调失败（" + reason + "）。";
    this.report(this.problem);
  }

  private async deliver(
    id: string,
    generation: symbol,
    eventId: string,
    body: string,
    signal: AbortSignal,
    attempt: number,
    settle?: () => void,
  ) {
    const row = this.active(id, generation);
    if (!row) {
      this.counts.skipped++;
      return;
    }
    this.counts.attempts++;
    if (attempt) this.counts.retries++;
    let status: number | undefined;
    let reason: Failure = "http";
    try {
      const { url, secret, previous } = row;
      const destination = { id, url, secret, previous };
      status = (await postWithDeadline(this.post, destination, eventId, body, false, signal)).status;
    } catch (error) {
      reason = callbackReason(error);
    }
    if (signal.aborted) return;
    if (status !== undefined && status >= 200 && status < 300) {
      this.counts.accepted++;
      settle?.();
      this.problem = undefined;
      return;
    }
    if (reason === "timeout") this.counts.timeouts++;
    const transient =
      reason === "timeout" ||
      reason === "connection_failed" ||
      status === 408 ||
      status === 425 ||
      status === 429 ||
      (status !== undefined && status >= 500);
    if (transient) {
      if (attempt < maxRetries) return 1000 * 2 ** attempt;
      this.counts.exhausted++;
    }
    this.fail(reason, status);
    settle?.();
  }

  private stopAccepting() {
    if (this.stopping) return;
    this.stopping = true;
    for (const { controller } of this.mutations.values()) controller.abort();
    this.mutations.clear();
    this.verify.close();
  }

  async drain(timeoutMs: number): Promise<void> {
    for (const generation of this.windows.keys()) this.flush(generation);
    this.stopAccepting();
    await this.queue.drain(timeoutMs);
  }

  close() {
    this.stopAccepting();
    clearInterval(this.timer);
    for (const generation of this.windows.keys()) this.cancelDelivery(generation);
    this.queue.close();
    if (this.removals.size) this.maintain();
  }
}
