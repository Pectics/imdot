import { setTimeout as delay } from "node:timers/promises";
import { log } from "./errors.js";
import { mailConcurrency, MailFailure, type MailTransport, type OutgoingMail } from "./mail-transport.js";

export { mailConcurrency, MailFailure, type OutgoingMail };

type Prepare = (signal: AbortSignal) => Promise<Pick<OutgoingMail, "text" | "rich">>;
type Job = { message: OutgoingMail; prepare?: Prepare };
type Worker = { phase: "preparing" | "submitting" | "waiting" };
const capacity = 256;
const maxRetries = 2;
const maxDelay = 60_000;
const throttled = "邮件服务要求等待超过 60 秒，已停止本次投递。";

export class MailQueue {
  private readonly queue: Job[] = [];
  private readonly active = new Set<Worker>();
  private readonly waiters = new Set<() => void>();
  private readonly stop = new AbortController();
  private state: "open" | "draining" | "closed" = "open";
  private readonly concurrency: number;
  private nextBatch = 0;
  private readonly counts = {
    attempts: 0,
    accepted: 0,
    failed: 0,
    rejected: 0,
    retries: 0,
    exhausted: 0,
    unknown: 0,
    dropped: 0,
    cancelled: 0,
    copyFailures: 0,
    highWatermark: 0,
  };
  private problem?: string;
  private lastProblemAt?: string;
  private lastAcceptedAt?: string;
  private nextLog = 0;

  constructor(
    private readonly transport?: MailTransport,
    private readonly unavailable = "邮件服务未就绪，请检查配置和凭据。",
    private readonly channel: "mandatory" | "notifications" = "mandatory",
    private readonly account = { cooldown: 0 },
  ) {
    this.concurrency = channel === "notifications" ? 1 : mailConcurrency;
    if (!transport) this.report(unavailable);
  }

  // Share the authenticated provider (including token refresh) and provider
  // Retry-After only. The owner keeps its own queue, workers and retry budget.
  forNotifications() {
    const client = this.transport;
    return new MailQueue(
      client && { send: (mail, submit) => client.send(mail, submit), close() {} },
      this.unavailable,
      "notifications",
      this.account,
    );
  }

  private get pending() {
    return this.queue.length + this.active.size;
  }

  private get cooldownMs() {
    return Math.max(0, Math.ceil(this.account.cooldown - performance.now()));
  }

  get status() {
    const waiting = [...this.active].filter((worker) => worker.phase === "waiting").length;
    return {
      ...this.counts,
      state: this.state,
      available: !!this.transport && this.state === "open",
      pending: this.pending,
      capacity,
      queued: this.queue.length,
      inFlight: this.active.size - waiting,
      concurrency: this.concurrency,
      waiting,
      cooldownMs: this.cooldownMs,
      problem: this.problem,
      lastProblemAt: this.lastProblemAt,
      lastAcceptedAt: this.lastAcceptedAt,
    };
  }

  enqueue(message: OutgoingMail, prepare?: Prepare): boolean {
    if (this.state !== "open") return false;
    this.counts.attempts++;
    if (!this.transport) {
      this.fail("rejected", this.unavailable);
      return false;
    }
    if (this.cooldownMs > maxDelay) {
      this.fail("exhausted", throttled);
      return false;
    }
    if (this.pending >= capacity) {
      this.fail("dropped", "邮件队列已满，已丢弃新通知，请检查投递压力及通知规则。");
      return false;
    }
    this.queue.push({ message, prepare });
    this.counts.highWatermark = Math.max(this.counts.highWatermark, this.pending);
    this.pump();
    return true;
  }

  private pump() {
    if (this.queue.length && this.cooldownMs > maxDelay) {
      this.fail("exhausted", throttled, this.queue.length);
      this.queue.length = 0;
    }
    while (!this.stop.signal.aborted && this.active.size < this.concurrency && this.queue.length) {
      const worker: Worker = { phase: "preparing" };
      this.active.add(worker);
      void this.deliver(worker, this.queue.shift()!);
    }
    if (!this.pending) for (const done of this.waiters) done();
  }

  private fail(kind: "rejected" | "exhausted" | "unknown" | "dropped", message: string, count = 1) {
    this.counts.failed += count;
    this.counts[kind] += count;
    this.report(message);
  }

  private report(message: string) {
    this.problem = message;
    this.lastProblemAt = new Date().toISOString();
    // Do not turn a burst of drops into an unbounded stderr buffer.
    const now = performance.now();
    if (now < this.nextLog && this.state !== "closed") return;
    this.nextLog = now + 5000;
    log((this.channel === "mandatory" ? "Mandatory Email · " : "自主通知 · ") + message);
  }

  private async deliver(worker: Worker, { message, prepare }: Job) {
    const { signal } = this.stop;
    // A slow login or provider stall can leave several already-rendered
    // batches queued. Keep them spaced even after connectivity returns.
    let next = this.nextBatch;
    let copyRejected = false;
    try {
      for (let attempt = 0; !signal.aborted; attempt++) {
        // A provider throttle applies to subsequent work on this account too.
        // Recheck after waking in case the other worker extended the delay.
        let pause: number;
        while ((pause = Math.ceil(Math.max(next, this.account.cooldown) - performance.now())) > 0) {
          if (pause > maxDelay) return this.fail("exhausted", throttled);
          worker.phase = "waiting";
          await delay(pause, undefined, { signal }).catch(() => {});
          if (signal.aborted) return;
        }
        worker.phase = "preparing";
        if (prepare) {
          // Only the active worker may fetch optional previews. Retain one
          // snapshot across retries and bind the envelope to the original mail.
          try {
            const { text, rich } = await prepare(signal);
            message = { ...message, text, rich };
          } catch {
            // Optional data must never suppress a notification.
          }
          prepare = undefined;
          if (signal.aborted) return;
        }
        if (attempt) this.counts.retries++;
        try {
          const result = await this.transport!.send(message, () => {
            // A parallel worker can receive a rate limit while this worker
            // is refreshing credentials or preparing MIME.
            const pause = this.cooldownMs;
            if (pause > 0)
              throw new MailFailure("temporary", pause > maxDelay ? throttled : "邮件服务限流，尚未提交。", {
                retryAfterMs: pause,
              });
            signal.throwIfAborted();
            if (this.channel === "notifications") this.nextBatch = performance.now() + 5000;
            worker.phase = "submitting";
          });
          if (signal.aborted) return;
          this.counts.accepted++;
          this.lastAcceptedAt = new Date().toISOString();
          if (result.copyFailed || copyRejected) {
            this.counts.copyFailures++;
            this.report("SMTP 已接受 Dot 邮件，所有者密送副本未被接受。");
          }
          return;
        } catch (error) {
          if (signal.aborted) return;
          const failure =
            error instanceof MailFailure
              ? error
              : new MailFailure("unknown", "邮件投递结果未知，请先检查服务商记录。");
          const { retryAfterMs, copy } = failure.details;
          const backoff = Math.max(1000 * 2 ** attempt, retryAfterMs ?? 0);
          if (retryAfterMs !== undefined) {
            const pause = Number.isSafeInteger(backoff) ? backoff : maxDelay;
            this.account.cooldown = Math.max(this.account.cooldown, performance.now() + pause);
          }
          if (failure.kind === "temporary" && attempt < maxRetries && backoff <= maxDelay) {
            if (copy) {
              message = { ...message, bcc: undefined };
              copyRejected = copy === "rejected";
            }
            next = performance.now() + backoff;
            continue;
          }
          this.fail(failure.kind === "temporary" ? "exhausted" : failure.kind, failure.message);
          return;
        }
      }
    } finally {
      this.active.delete(worker);
      this.pump();
    }
  }

  async drain(timeoutMs: number): Promise<void> {
    if (this.state === "closed") return;
    this.state = "draining";
    if (!this.pending || !(timeoutMs > 0)) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(timeoutMs, 2_147_483_647));
      this.waiters.add(done);
    });
  }

  close() {
    if (this.state === "closed") return;
    this.state = "closed";
    if (this.pending) {
      const unknown = [...this.active].filter((worker) => worker.phase === "submitting").length;
      const cancelled = this.pending - unknown;
      this.counts.failed += this.pending;
      this.counts.unknown += unknown;
      this.counts.cancelled += cancelled;
      this.report(`停止投递，已取消 ${cancelled} 封，结果未知 ${unknown} 封。`);
    }
    this.queue.length = 0;
    this.active.clear();
    this.stop.abort();
    this.transport?.close();
    for (const done of this.waiters) done();
  }
}
