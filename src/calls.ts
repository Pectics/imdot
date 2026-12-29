import { log } from "./errors.js";

// Keep only aggregate counters. Even while draining, never retain tool
// arguments, operation names, destinations or upstream error messages.
export class Calls {
  private finished?: () => void;
  private readonly stats = {
    pending: 0,
    succeeded: 0,
    failed: 0,
    highWatermark: 0,
    lastDurationMs: 0,
    oauth: { succeeded: 0, failed: 0 },
  };

  get status() {
    return { ...this.stats, oauth: { ...this.stats.oauth } };
  }

  async track<T>(run: () => Promise<T>, oauth: boolean) {
    const start = performance.now();
    this.stats.pending++;
    this.stats.highWatermark = Math.max(this.stats.pending, this.stats.highWatermark);
    try {
      const result = await run();
      this.stats.succeeded++;
      if (oauth) this.stats.oauth.succeeded++;
      return result;
    } catch (error) {
      this.stats.failed++;
      if (oauth) this.stats.oauth.failed++;
      throw error;
    } finally {
      this.stats.lastDurationMs = Math.round(performance.now() - start);
      if (--this.stats.pending === 0) this.finished?.();
    }
  }

  // The daemon refuses new calls before entering here. Allow a pending write
  // to obtain its real acknowledgement before closing the platform session.
  async drain(timeoutMs: number) {
    if (!this.stats.pending) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        log("仍有工具请求未结束，写入结果可能未知，请先核实。");
        resolve();
      }, timeoutMs);
      this.finished = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.finished = undefined;
  }
}
