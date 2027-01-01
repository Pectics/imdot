// 每次只占用一个 HTTP 请求的并发位。返回毫秒数表示释放并发位后再重试。
type Attempt = (signal: AbortSignal, attempt: number) => Promise<number | void>;
type Job = { run: Attempt; attempt: number; release?: () => void };
type Lane = {
  endpoint: string;
  ready: Job[];
  delayed: Map<Job, NodeJS.Timeout>;
  active: Set<AbortController>;
};

const concurrency = 8;
const perEndpoint = 4;
const capacity = 1024;
const backlog = (lane: Lane) => lane.ready.length + lane.delayed.size;

export class WebhookQueue {
  private readonly lanes = new Map<symbol, Lane>();
  private readonly running = new Map<string, number>();
  private readonly waiters = new Set<() => void>();
  private state: "open" | "draining" | "closed" = "open";
  private queued = 0;
  private waiting = 0;
  private inFlight = 0;
  private highWatermark = 0;
  private cancelled = 0;
  private aborted = 0;

  constructor(private readonly fail: (reason: "queue_full" | "internal") => void) {}

  private get pending() {
    return this.queued + this.waiting + this.inFlight;
  }

  get full() {
    return this.queued + this.waiting >= capacity;
  }

  get status() {
    return {
      state: this.state,
      capacity,
      concurrency,
      pending: this.pending,
      queued: this.queued,
      waiting: this.waiting,
      inFlight: this.inFlight,
      highWatermark: this.highWatermark,
      cancelled: this.cancelled,
      aborted: this.aborted,
    };
  }

  enqueue(key: symbol, endpoint: string, run: Attempt, release?: () => void) {
    if (this.state !== "open") return false;
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { endpoint, ready: [], delayed: new Map(), active: new Set() };
      this.lanes.set(key, lane);
    }
    if (this.admit(lane)) {
      lane.ready.push({ run, attempt: 0, release });
      this.queued++;
      this.highWatermark = Math.max(this.highWatermark, this.pending);
      this.pump();
      return true;
    }
    this.retire(key, lane);
    return false;
  }

  // 满载时给积压少的订阅留机会。优先丢弃最大积压中的队尾，避免持续
  // 命中的一条规则占满整个队列，令后续订阅每次都在入队前被丢弃。
  private admit(lane: Lane) {
    if (!this.full) return true;
    this.fail("queue_full");
    let largest = lane;
    for (const other of this.lanes.values()) if (backlog(other) > backlog(largest)) largest = other;
    if (backlog(largest) <= backlog(lane) + 1) return false;
    const evicted = largest.ready.pop();
    if (evicted) {
      this.queued--;
      evicted.release?.();
    } else {
      const [job, timer] = largest.delayed.entries().next().value!;
      clearTimeout(timer);
      largest.delayed.delete(job);
      job.release?.();
      this.waiting--;
    }
    return true;
  }

  private retire(key: symbol, lane: Lane) {
    if (!backlog(lane) && !lane.active.size) this.lanes.delete(key);
  }

  private pump() {
    while (this.state !== "closed" && this.inFlight < concurrency && this.queued) {
      // 每轮从上一次被服务的订阅之后开始，跳过暂时没有并发位的端点。
      let next: [symbol, Lane] | undefined;
      for (const entry of this.lanes) {
        const lane = entry[1];
        if (lane.ready.length && (this.running.get(lane.endpoint) ?? 0) < perEndpoint) {
          next = entry;
          break;
        }
      }
      if (!next) break;
      const [key, lane] = next;
      this.lanes.delete(key);
      this.lanes.set(key, lane);
      this.queued--;
      void this.start(key, lane, lane.ready.shift()!);
    }
    if (!this.pending) for (const done of this.waiters) done();
  }

  private release(lane: Lane, controller: AbortController) {
    lane.active.delete(controller);
    this.inFlight--;
    const count = this.running.get(lane.endpoint)! - 1;
    if (count) this.running.set(lane.endpoint, count);
    else this.running.delete(lane.endpoint);
  }

  private async start(key: symbol, lane: Lane, job: Job) {
    const controller = new AbortController();
    lane.active.add(controller);
    this.inFlight++;
    this.running.set(lane.endpoint, (this.running.get(lane.endpoint) ?? 0) + 1);
    let delay: number | void = undefined;
    try {
      delay = await job.run(controller.signal, job.attempt);
    } catch {
      if (!controller.signal.aborted) this.fail("internal");
    }
    if (controller.signal.aborted) return job.release?.();
    this.release(lane, controller);
    if (delay !== undefined && this.admit(lane)) {
      this.waiting++;
      job.attempt++;
      const timer = setTimeout(() => {
        lane.delayed.delete(job);
        this.waiting--;
        lane.ready.push(job);
        this.queued++;
        this.pump();
      }, delay);
      lane.delayed.set(job, timer);
    } else job.release?.();
    this.retire(key, lane);
    this.pump();
  }

  cancel(key: symbol, except?: AbortSignal) {
    const lane = this.lanes.get(key);
    if (!lane) return;
    this.cancelled += backlog(lane);
    this.queued -= lane.ready.length;
    this.waiting -= lane.delayed.size;
    for (const job of lane.ready) job.release?.();
    lane.ready.length = 0;
    for (const [job, timer] of lane.delayed) {
      clearTimeout(timer);
      job.release?.();
    }
    lane.delayed.clear();
    for (const controller of lane.active) {
      if (controller.signal === except) continue;
      this.aborted++;
      this.release(lane, controller);
      controller.abort();
    }
    this.retire(key, lane);
    this.pump();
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
    this.state = "closed";
    for (const key of this.lanes.keys()) this.cancel(key);
  }
}
