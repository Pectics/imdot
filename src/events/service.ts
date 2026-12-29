import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { type SnowLumaConfig } from "../config.js";
import { PublicError, log, safeError } from "../errors.js";
import { matches, type Message } from "../snowluma/filters.js";
import { eventName, parseSubscription, subscriptionId } from "./protocol.js";
import { SubscriptionStore, type Subscription } from "./store.js";
import { CallbackVerifier, callbackUrl, httpsPost, type Post } from "./webhook.js";

const maxRetries = 2;
const rotationWindow = 300_000;

export class McpEvents {
  private readonly store: SubscriptionStore;
  private readonly verify: CallbackVerifier;
  private readonly timer: NodeJS.Timeout;
  private readonly owner: number;
  private closed = false;
  private readonly mutations = new Map<string, Promise<unknown>>();
  private readonly queue: Array<() => Promise<void>> = [];
  private readonly generations = new Map<string, symbol>();
  private readonly counts = { attempts: 0, accepted: 0, failed: 0, skipped: 0, pending: 0 };
  private problem?: string;
  private removalProblem?: string;
  private running = 0;

  constructor(
    dir: string,
    private readonly config: SnowLumaConfig,
    private readonly authorized: () => boolean,
    private readonly post: Post = httpsPost(config.callbackHosts),
  ) {
    if (!config.events || !config.selfId) throw new PublicError("MCP Events 未配置。", -32601);
    this.owner = config.selfId;
    this.store = new SubscriptionStore(dir, this.owner);
    this.verify = new CallbackVerifier(post);
    for (const row of this.store.values()) this.generations.set(row.id, Symbol());
    this.timer = setInterval(() => {
      try {
        this.prune();
      } catch (error) {
        this.problem = safeError(error).message;
        log(this.problem);
      }
    }, 30_000);
    this.timer.unref();
  }

  get status() {
    let subscriptions = 0;
    let pendingRemovals = 0;
    for (const row of this.store.values()) {
      if (!this.generations.has(row.id)) pendingRemovals++;
      else if (row.expires > Date.now()) subscriptions++;
    }
    return {
      subscriptions,
      pendingRemovals,
      ...this.counts,
      problem: pendingRemovals ? this.removalProblem : this.problem,
    };
  }

  private revoke(id: string) {
    // Stop dispatch and retries immediately, even when the disk is full. An RPC
    // only succeeds after the deletion is durable. Retry failed removals in prune.
    this.generations.delete(id);
    try {
      this.store.delete(id);
      if (this.problem === this.removalProblem) this.problem = undefined;
    } catch (error) {
      this.removalProblem = safeError(error).message;
      throw error;
    }
  }

  private prune() {
    const now = Date.now();
    for (const row of this.store.values()) if (!this.generations.has(row.id)) this.revoke(row.id);
    this.store.prune(now);
    this.verify.prune(now);
    for (const id of this.generations.keys()) if (!this.store.active(id, now)) this.generations.delete(id);
  }

  async change(params: unknown, cancel: boolean) {
    const { url, rule, secret, ttlMs, truncated } = parseSubscription(params, cancel);
    const id = subscriptionId(this.owner, url, rule);
    // Serialize mutations of one subscription, including cancellation during verification.
    const prior = this.mutations.get(id);
    const mutate = async (): Promise<Record<string, unknown>> => {
      if (cancel) {
        this.revoke(id);
        return {};
      }
      if (!this.authorized() || this.closed || !secret) throw new PublicError("QQ 账号尚未就绪，无法订阅。");
      callbackUrl(url, this.config.callbackHosts);
      const destination = { id, url, secret };
      await this.verify.verify(this.owner, destination);
      if (!this.authorized() || this.closed) throw new PublicError("QQ 连接已断开，请重新订阅。");
      this.prune();
      const now = Date.now();
      const old = this.store.active(id, now);
      const previous =
        old && old.secret !== secret ? { secret: old.secret, until: now + rotationWindow } : old?.previous;
      const expires = now + ttlMs;
      this.store.set({ ...destination, owner: this.owner, rule, expires, previous });
      if (!old) this.generations.set(id, Symbol());
      return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated };
    };
    const pending = prior ? prior.then(mutate, mutate) : mutate();
    this.mutations.set(id, pending);
    try {
      return await pending;
    } finally {
      if (this.mutations.get(id) === pending) this.mutations.delete(id);
    }
  }

  dispatch(event: Message) {
    if (this.closed || event.data.self_id !== this.owner || !this.authorized()) return;
    for (const sub of this.store.values()) {
      const generation = this.generations.get(sub.id);
      if (!generation || sub.expires <= Date.now() || !matches(sub.rule, event)) continue;
      if (this.queue.length >= 1024) {
        this.fail("Webhook 待投递队列已满，丢弃本次事件。");
        continue;
      }
      const id = sub.id;
      const eventId = "evt_" + randomUUID();
      const body = JSON.stringify({
        eventId,
        name: eventName(sub.rule),
        timestamp: event.timestamp,
        data: event.data,
        cursor: null,
      });
      this.counts.pending++;
      this.queue.push(() => this.deliver(id, generation, eventId, body));
    }
    this.drain();
  }

  private drain() {
    while (!this.closed && this.running < 8 && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.running++;
      void job()
        .catch((error) => this.fail(safeError(error).message))
        .finally(() => {
          this.running--;
          this.counts.pending--;
          this.drain();
        });
    }
  }

  private fail(message: string) {
    this.counts.failed++;
    this.problem = message;
    log("MCP Events · " + message);
  }

  private current(id: string, generation: symbol): Subscription | undefined {
    if (this.closed || !this.authorized() || this.generations.get(id) !== generation) return;
    return this.store.active(id);
  }

  private async deliver(id: string, generation: symbol, eventId: string, body: string) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt) await delay(1000 * 2 ** (attempt - 1));
      const row = this.current(id, generation);
      if (!row) {
        this.counts.skipped++;
        return;
      }
      this.counts.attempts++;
      let status: number;
      try {
        status = (await this.post(row, eventId, body, false)).status;
      } catch (error) {
        const { message, reason } = safeError(error);
        if (attempt < maxRetries && (reason === "timeout" || reason === "connection_failed")) continue;
        this.fail(message);
        return;
      }
      if (status >= 200 && status < 300) {
        this.counts.accepted++;
        this.problem = undefined;
        return;
      }
      if (status === 410 && this.generations.get(id) === generation && this.store.active(id) === row) {
        this.revoke(id);
      }
      if (attempt === maxRetries || !(status === 408 || status === 429 || status >= 500)) {
        this.fail("回调端点返回 HTTP " + status + "。");
        return;
      }
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.queue.length = 0;
  }
}
