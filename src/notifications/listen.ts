import { randomBytes } from "node:crypto";
import type { Context, NotificationPlatform } from "../config.js";
import { conversationId } from "../conversation.js";
import { invalid, log, PublicError } from "../errors.js";
import type { McpEvents, NotificationTarget } from "../events/service.js";
import { notificationData } from "./event.js";
import { leaseMs, maxWaitSeconds, parseListen } from "./listen-tools.js";
import { capacity, ListenOutbox, receiptKey, type Fallback } from "./outbox.js";
import { previewTimeoutMs, type prepareNotification } from "./prepare.js";
import { render, type Card } from "./render.js";

type Result = Record<string, unknown>;
type Waiter = {
  target: NotificationTarget;
  due: number;
  finish: (result: Result | PublicError) => void;
};
type Deferred = {
  key: string;
  entry: Fallback;
  expires: number;
  lease?: { until: number; due: number };
  // Live-only enrichment is optional; recovery uses the durable projection.
  prepare?: ReturnType<typeof prepareNotification>;
  queued?: boolean;
  delivered?: boolean;
};

const handoffMs = 1000;
const inactive = () => new PublicError("等待已取消，或原有订阅与授权已失效。");
const unavailable = () =>
  new PublicError("监听暂不可用，请检查 .imdot/listen.sqlite 和磁盘，原生通知继续独立投递。");
const busy = () => new PublicError("已有相同等待或监听容量已满，请稍后重试。");
const route = (id: string, conversation: string) => id + "/" + conversation;

// The daemon is the sole arbiter. No await between matching a waiter, saving
// one fallback and publishing the receipt, or between checking and settling it.
export class ConversationListener {
  private readonly waiters = new Map<string, Waiter>();
  private readonly pending = new Map<string, Deferred>();
  private readonly store?: ListenOutbox;
  private readonly timer?: NodeJS.Timeout;
  private stopping = false;
  private nextPrune = 0;
  private readonly stats = {
    leased: 0,
    acked: 0,
    recovered: 0,
    fallback: 0,
    retired: 0,
    timeouts: 0,
    failures: 0,
  };

  constructor(
    private readonly ctx: Context,
    scope: string,
    private readonly events: McpEvents,
    private readonly online: (platform: NotificationPlatform) => boolean,
  ) {
    let db: ListenOutbox | undefined;
    try {
      db = new ListenOutbox(ctx, scope);
      for (const row of db.recover(Date.now())) this.pending.set(row.key, row);
      this.stats.recovered = this.pending.size;
      this.store = db;
      this.timer = setInterval(() => this.sweep(), 500).unref();
    } catch {
      db?.close();
      this.storageError();
    }
  }

  private storageError() {
    if (++this.stats.failures === 1) log(unavailable().message);
    return unavailable();
  }

  get status() {
    return {
      available: !!this.store,
      waiting: this.waiters.size,
      pending: this.pending.size,
      held: [...this.pending.values()].filter((row) => row.lease).length,
      capacity,
      ...this.stats,
    };
  }

  async call(params: unknown, grant: string | undefined, signal: AbortSignal): Promise<Result> {
    if (this.stopping || signal.aborted) throw inactive();
    if (!this.store) throw unavailable();
    const platforms = this.ctx.config.notifications!.platforms;
    const input = parseListen(platforms, params);
    const id = input.conversation_id;
    // A final ACK must work even when the platform is offline or all wait slots are taken.
    if (input.timeout_seconds === 0) return this.ack(id, input.ack!, grant);
    const platform = platforms.find((p) => id.startsWith(p + ":"));
    if (!platform || !this.online(platform)) throw new PublicError("该会话所属平台尚未就绪。");
    const matches = [...this.events.notificationTargets(false)].filter(
      (t) => t.grant === grant && (!input.subscription_id || t.id === input.subscription_id),
    );
    const [target] = matches;
    if (!target) return invalid("需要当前授权下有效的 imdot.notification 订阅。");
    if (matches.length > 1) return invalid("此授权有多个通知订阅，请同时从目标通知复制 subscription_id。");
    const key = route(target.id, id);
    const existing = this.waiters.get(key);
    if (existing && existing.target.generation !== target.generation) existing.finish(inactive());
    if (
      this.waiters.has(key) ||
      this.waiters.size >= 64 ||
      [...this.waiters.values()].filter((w) => w.target.grant === grant).length >= 16
    )
      throw busy();

    const acknowledged = input.ack && this.ack(id, input.ack, grant, target);
    const duration = (input.timeout_seconds ?? maxWaitSeconds) * 1000;
    const start = performance.now();
    const started_at = new Date().toISOString();
    return new Promise<Result>((resolve, reject) => {
      const abort = () => finish(inactive());
      const timer = setTimeout(() => finish({ status: "timeout" }), duration);
      const finish = (result: Result | PublicError) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.waiters.delete(key);
        if (result instanceof PublicError) return reject(result);
        if (result.status === "timeout") {
          if (this.events.notificationTarget(target.id)?.generation !== target.generation)
            return reject(inactive());
          this.stats.timeouts++;
        }
        resolve({
          conversation_id: id,
          started_at,
          ended_at: new Date().toISOString(),
          elapsed_ms: Math.round(performance.now() - start),
          ...(acknowledged && { acknowledged }),
          ...result,
        });
      };
      this.waiters.set(key, { target, due: start + duration, finish });
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  // No wait backlog: a burst's second arrival goes straight to the native
  // queue unless another call has actually taken its place.
  offer(
    target: NotificationTarget,
    card: Card,
    delivery: Fallback["delivery"],
    prepare: ReturnType<typeof prepareNotification>,
  ) {
    if (!this.waiters.size || !this.store) return false;
    const id = conversationId(card.target, card.directTopicId);
    const waiter = this.waiters.get(route(target.id, id));
    if (!waiter || waiter.target.generation !== target.generation) return false;
    if (performance.now() >= waiter.due) {
      waiter.finish({ status: "timeout" });
      return false;
    }
    if (this.pending.size >= capacity) {
      waiter.finish(busy());
      return false;
    }
    const now = Date.now();
    const until = Math.min(now + leaseMs, target.expires - handoffMs);
    if (until <= now) {
      waiter.finish(inactive());
      return false;
    }
    try {
      // Do not hold up the conversation or persist raw media references while
      // waiting for optional enrichment. Keep the same projection on recovery.
      const data = notificationData.parse(render(card));
      const chat = data.groups[0]!.chats[0]!;
      const token = "rcpt_" + randomBytes(32).toString("base64url");
      const key = receiptKey(token, id, target.grant);
      const entry = { subscription: target.id, binding: target.binding, delivery, data };
      const expires = this.store.hold(key, entry, now);
      const row: Deferred = { key, entry, expires, prepare };
      this.pending.set(key, row);
      // If the disk write took us across a deadline or revocation, publish
      // no receipt. The committed fallback now owns this single delivery.
      if (
        performance.now() >= waiter.due ||
        Date.now() >= until ||
        this.events.notificationTarget(target.id)?.generation !== target.generation
      ) {
        waiter.finish(performance.now() >= waiter.due ? { status: "timeout" } : inactive());
        return true;
      }
      row.lease = { until, due: performance.now() + until - Date.now() };
      this.stats.leased++;
      waiter.finish({
        status: "event",
        platform: card.platform,
        target: chat.target,
        title: chat.title,
        chat_name: chat.name,
        subscription_id: target.id,
        ...chat.items[0]!,
        receipt: token,
        ack_deadline: new Date(until).toISOString(),
      });
      return true;
    } catch {
      waiter.finish(this.storageError());
      return false;
    }
  }

  private ack(id: string, token: string, grant?: string, target?: NotificationTarget) {
    const key = receiptKey(token, id, grant);
    const row = this.pending.get(key);
    const now = Date.now();
    if (row && target && row.entry.binding !== target.binding) return invalid("回执与当前订阅不匹配。");
    if (row?.lease) {
      const current = this.events.notificationTarget(row.entry.subscription);
      if (current?.binding !== row.entry.binding || current.grant !== grant) throw inactive();
      if (row.lease.until > now && row.lease.due > performance.now()) {
        try {
          const event_id = this.store!.settle(key, "acked", now);
          this.pending.delete(key);
          this.stats.acked++;
          return { status: "acked", conversation_id: id, event_id };
        } catch {
          throw this.storageError();
        }
      }
      // Even if the interval hasn't fired, ACK cannot win after expiration.
      row.lease = undefined;
    }
    let result;
    try {
      result = this.store!.previous(key, now);
    } catch {
      throw this.storageError();
    }
    if (!result) return invalid("回执无效或不属于此会话及授权。");
    return { conversation_id: id, ...result };
  }

  private retire(row: Deferred) {
    row.lease = undefined;
    row.delivered = true;
    try {
      this.store!.settle(row.key, "expired", Date.now());
      this.pending.delete(row.key);
    } catch {
      // Do not immediately POST again on a local cleanup error. On crash an
      // uncertain outcome may replay with the same event and webhook IDs.
      this.storageError();
    }
  }

  private sweep(force = false) {
    if (!this.store) return;
    const now = Date.now();
    if (now >= this.nextPrune) {
      this.nextPrune = now + 60_000;
      try {
        this.store.prune(now);
      } catch {
        this.storageError();
      }
    }
    if (!this.waiters.size && !this.pending.size) return;
    // A failed grant lookup cannot authorize a send, nor prove revocation.
    // Check each subscription just once per sweep, even during a burst.
    const targets = new Map<string, NotificationTarget | undefined | null>();
    const current = (id: string) => {
      if (!targets.has(id)) {
        let unavailable = false;
        const target = this.events.notificationTarget(id, () => {
          unavailable = true;
        });
        targets.set(id, unavailable ? null : target);
      }
      return targets.get(id);
    };
    for (const waiter of this.waiters.values()) {
      if (current(waiter.target.id)?.generation !== waiter.target.generation) waiter.finish(inactive());
    }
    for (const row of this.pending.values()) {
      if (row.queued) continue;
      if (row.delivered) {
        this.retire(row);
        continue;
      }
      const { subscription, binding, data, delivery } = row.entry;
      const target = current(subscription);
      if (target === null && now < row.expires) continue;
      if (!target || target.binding !== binding || now >= row.expires) {
        this.stats.retired++;
        this.retire(row);
        continue;
      }
      // A same-grant renewal can shorten the remaining subscription TTL.
      if (
        !force &&
        row.lease &&
        now < Math.min(row.lease.until, target.expires - handoffMs) &&
        performance.now() < row.lease.due
      )
        continue;
      // Irreversible in memory. A restart likewise recovers directly into the
      // native path. No late ACK can retract an enqueued or in-flight webhook.
      row.lease = undefined;
      const prepare = row.prepare;
      row.prepare = undefined;
      if (!this.online(data.groups[0]!.platform)) continue;
      row.queued = true;
      // Recheck at actual dequeue. A slow optional lookup must not consume
      // what remains of a short or recently shortened subscription.
      const build = async (signal: AbortSignal) => {
        const live = prepare && this.events.notificationTarget(subscription);
        if (!live || live.expires - Date.now() <= previewTimeoutMs + handoffMs) return data;
        return prepare(signal);
      };
      const accepted = this.events.enqueueNotification(target, build, {
        ...delivery,
        settle: () => this.retire(row),
        release: () => {
          row.queued = false;
        },
      });
      if (accepted) this.stats.fallback++;
      else row.queued = false;
    }
  }

  stopWaiting() {
    this.stopping = true;
    clearInterval(this.timer);
    for (const waiter of this.waiters.values()) waiter.finish(inactive());
  }

  drain() {
    this.stopWaiting();
    this.sweep(true);
  }

  close() {
    this.stopWaiting();
    this.store?.close();
  }
}
