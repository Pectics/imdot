import { randomBytes } from "node:crypto";
import type { Context, NotificationPlatform } from "../config.js";
import { conversationId } from "../conversation.js";
import { invalid, log, PublicError } from "../errors.js";
import type { McpEvents, NotificationTarget } from "../events/service.js";
import { notificationData } from "./event.js";
import { fitPrefix } from "./batch.js";
import { maxWaitSeconds, parseListen } from "./listen-tools.js";
import { ListenOutbox, receiptKey, type Fallback } from "./outbox.js";
import { previewTimeoutMs, type prepareNotification } from "./prepare.js";
import { render, type Card } from "./render.js";

type Result = Record<string, unknown>;
type Waiter = {
  target: NotificationTarget;
  due: number;
  finish: (row?: Deferred | PublicError) => void;
};
type Deferred = {
  key: string;
  entry: Fallback;
  expires: number;
  token?: string;
  // Live-only enrichment is optional; recovery uses the durable projection.
  prepare?: ReturnType<typeof prepareNotification>;
  queued?: boolean;
};

type Lease = { key: string; rows: Deferred[]; count: number; until: number; due: number };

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
  private readonly sessions = new Map<string, Lease>();
  private readonly receipts = new Map<string, Lease>();
  private readonly pending = new Map<string, Deferred>();
  private readonly delivered = new Set<string>();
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
    let held = 0;
    let buffered = 0;
    for (const lease of this.sessions.values()) {
      held += lease.count;
      buffered += lease.rows.length - lease.count;
    }
    return {
      available: !!this.store,
      waiting: this.waiters.size,
      pending: this.pending.size + held + buffered,
      held,
      buffered,
      ...this.stats,
    };
  }

  async call(params: unknown, grant: string | undefined, signal: AbortSignal): Promise<Result> {
    if (this.stopping || signal.aborted) throw inactive();
    if (!this.store) throw unavailable();
    const platforms = this.ctx.config.notifications!.platforms;
    const input = parseListen(platforms, params);
    const id = input.conversation_id;
    // Final ACKs work even when the platform is offline or all wait slots are taken.
    if (input.timeout_seconds === 0) {
      const { result, remaining } = this.ack(id, input.ack!, grant);
      this.release(remaining);
      return result;
    }
    const platform = platforms.find((p) => id.startsWith(p + ":"));
    if (!platform || !this.online(platform)) throw new PublicError("该会话所属平台尚未就绪。");
    const matches = [...this.events.notificationTargets(false)].filter(
      (t) => t.grant === grant && (!input.subscription_id || t.id === input.subscription_id),
    );
    const [target] = matches;
    if (!target) return invalid("需要当前授权下有效的 imdot.notification 订阅。");
    if (matches.length > 1) return invalid("此授权有多个通知订阅，请同时从目标通知复制 subscription_id。");
    const key = route(target.binding, id);
    const active = this.current(key, target);
    if (active && (!input.ack || receiptKey(input.ack, id, grant) !== active.rows[0]!.key))
      return invalid("本会话尚有待确认的批次，请用对应的 receipt 作为 ack。");
    if (
      this.waiters.has(key) ||
      this.waiters.size >= 64 ||
      [...this.waiters.values()].filter((w) => w.target.grant === grant).length >= 16
    )
      throw busy();

    const previous = input.ack ? this.ack(id, input.ack, grant, target) : undefined;
    const seconds = input.timeout_seconds ?? maxWaitSeconds;
    const start = performance.now();
    const started_at = new Date().toISOString();
    const timing = () => ({
      conversation_id: id,
      started_at,
      ended_at: new Date().toISOString(),
      elapsed_ms: Math.round(performance.now() - start),
      ...(previous && { acknowledged: previous.result }),
    });
    const publish = (rows: Deferred[]) => {
      try {
        const live = this.events.notificationTarget(target.id);
        if (live?.generation !== target.generation || signal.aborted) throw inactive();
        return this.publish(key, live, rows, input.ack_timeout_seconds ?? seconds, timing());
      } catch (error) {
        this.release(rows);
        throw error;
      }
    };
    // No async gap between settling the previous receipt and handing off its
    // tail. If there is no tail, arm a waiter in the same turn.
    if (previous?.remaining.length) return publish(previous.remaining);
    return new Promise<Result>((resolve, reject) => {
      const abort = () => finish(inactive());
      const timer = setTimeout(() => finish(), seconds * 1000);
      const finish = (row?: Deferred | PublicError) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.waiters.delete(key);
        if (row instanceof PublicError) return reject(row);
        if (row) {
          try {
            resolve(publish([row]));
          } catch (error) {
            reject(error);
          }
          return;
        }
        if (this.events.notificationTarget(target.id)?.generation !== target.generation)
          return reject(inactive());
        this.stats.timeouts++;
        resolve({ ...timing(), status: "timeout" });
      };
      this.waiters.set(key, { target, due: start + seconds * 1000, finish });
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private publish(
    key: string,
    target: NotificationTarget,
    rows: Deferred[],
    seconds: number,
    timing: Result,
  ) {
    const first = rows[0]!;
    const group = first.entry.data.groups[0]!;
    const chat = group.chats[0]!;
    const base = {
      ...timing,
      status: "event",
      platform: group.platform,
      target: chat.target,
      title: chat.title,
      chat_name: chat.name,
      subscription_id: target.id,
      event_id: chat.items[0]!.event_id,
      receipt: first.token!,
      ack_deadline: new Date().toISOString(),
    };
    const { count, value } = fitPrefix(
      rows.length,
      (n) => {
        const items = rows.slice(0, n).map((r) => r.entry.data.groups[0]!.chats[0]!.items[0]!);
        return { ...base, ...(n === 1 ? items[0] : {}), items, has_more: n < rows.length };
      },
      (r) => Buffer.byteLength(JSON.stringify(r)),
    );
    // Start the ACK window at handoff, after persistence and packing. New
    // arrivals can append to rows but cannot extend this batch's deadline.
    const now = Date.now();
    const until = Math.min(now + seconds * 1000, target.expires - handoffMs, first.expires - handoffMs);
    if (until <= now) throw inactive();
    value.ack_deadline = new Date(until).toISOString();
    const lease = { key, rows, count, until, due: performance.now() + until - now };
    this.sessions.set(key, lease);
    this.receipts.set(first.key, lease);
    this.stats.leased += count;
    return value;
  }

  private current(key: string, target: NotificationTarget) {
    const lease = this.sessions.get(key);
    if (!lease) return;
    if (this.live(lease, target)) return lease;
    this.release(this.detach(lease));
  }

  private live(lease: Lease, target: NotificationTarget) {
    return Date.now() < Math.min(lease.until, target.expires - handoffMs) && performance.now() < lease.due;
  }

  private detach(lease: Lease) {
    this.sessions.delete(lease.key);
    this.receipts.delete(lease.rows[0]!.key);
    return lease.rows;
  }

  private release(rows: Deferred[]) {
    if (!rows.length) return;
    for (const row of rows) this.pending.set(row.key, row);
    this.sweep();
  }

  offer(
    target: NotificationTarget,
    card: Card,
    delivery: Fallback["delivery"],
    prepare: ReturnType<typeof prepareNotification>,
  ) {
    if ((!this.waiters.size && !this.sessions.size) || !this.store || this.stopping) return false;
    const id = conversationId(card.target, card.directTopicId);
    const key = route(target.binding, id);
    const waiter = this.waiters.get(key);
    const lease = this.current(key, target);
    if (!waiter && !lease) return false;
    if (waiter && performance.now() >= waiter.due) {
      waiter.finish();
      return false;
    }
    if (target.expires - handoffMs <= Date.now()) {
      waiter?.finish(inactive());
      return false;
    }
    let row: Deferred;
    try {
      const data = notificationData.parse(render(card));
      const token = "rcpt_" + randomBytes(32).toString("base64url");
      const digest = receiptKey(token, id, target.grant);
      const entry = { subscription: target.id, binding: target.binding, delivery, data };
      const expires = this.store.hold(digest, entry, Date.now());
      row = { key: digest, token, entry, expires, prepare };
    } catch {
      const failure = this.storageError();
      if (lease) this.release(this.detach(lease));
      waiter?.finish(failure);
      return false;
    }
    if (lease) {
      lease.rows.push(row);
      if (!this.live(lease, target)) this.release(this.detach(lease));
    } else if (waiter && performance.now() < waiter.due) {
      waiter.finish(row);
    } else {
      waiter?.finish();
      this.release([row]);
    }
    return true;
  }

  private ack(id: string, token: string, grant?: string, target?: NotificationTarget) {
    const key = receiptKey(token, id, grant);
    const lease = this.receipts.get(key);
    const row = lease?.rows[0] ?? this.pending.get(key);
    if (row && target && row.entry.binding !== target.binding) return invalid("回执与当前订阅不匹配。");
    if (lease && row) {
      const current = this.events.notificationTarget(row.entry.subscription);
      if (current?.binding !== row.entry.binding || current.grant !== grant) throw inactive();
      if (this.live(lease, current)) {
        let event_id;
        try {
          event_id = this.store!.acknowledge(lease.rows, lease.count, Date.now());
        } catch {
          throw this.storageError();
        }
        const remaining = this.detach(lease);
        remaining.splice(0, lease.count);
        this.stats.acked += lease.count;
        return { result: { status: "acked", conversation_id: id, event_id }, remaining };
      }
      this.release(this.detach(lease));
    }
    let result;
    try {
      result = this.store!.previous(key, Date.now());
    } catch {
      throw this.storageError();
    }
    if (!result) return invalid("回执无效或不属于此会话及授权。");
    return { result: { conversation_id: id, ...result }, remaining: [] };
  }

  // Settle a whole POST in one disk transaction. A failed cleanup is
  // retried locally without sending the already accepted items again.
  private retire(row: Deferred) {
    if (!this.delivered.size) queueMicrotask(() => this.cleanup());
    this.delivered.add(row.key);
  }

  private cleanup() {
    if (!this.delivered.size || !this.store) return;
    try {
      this.store.expire(this.delivered, Date.now());
      for (const key of this.delivered) this.pending.delete(key);
      this.delivered.clear();
    } catch {
      this.storageError();
    }
  }

  private sweep(force = false) {
    if (!this.store) return;
    this.cleanup();
    const now = Date.now();
    if (now >= this.nextPrune) {
      this.nextPrune = now + 60_000;
      try {
        this.store.prune(now);
      } catch {
        this.storageError();
      }
    }
    if (!this.waiters.size && !this.pending.size && !this.sessions.size) return;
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
    for (const lease of this.sessions.values()) {
      const entry = lease.rows[0]!.entry;
      const target = current(entry.subscription);
      if (!force && target === null && now < lease.until) continue;
      if (!force && target?.binding === entry.binding && this.live(lease, target)) continue;
      for (const row of this.detach(lease)) this.pending.set(row.key, row);
    }
    for (const row of this.pending.values()) {
      if (row.queued || this.delivered.has(row.key)) continue;
      const { subscription, binding, data, delivery } = row.entry;
      const target = current(subscription);
      if (target === null && now < row.expires) continue;
      if (!target || target.binding !== binding || now >= row.expires) {
        this.stats.retired++;
        this.retire(row);
        continue;
      }
      // Once handed off, an expired ACK cannot retract a queued callback.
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
    this.cleanup();
    this.delivered.clear();
    this.store?.close();
  }
}
