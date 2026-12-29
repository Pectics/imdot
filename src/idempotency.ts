import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Context } from "./config.js";
import { invalid, log, PublicError } from "./errors.js";
import { openPrivateDb } from "./private-db.js";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const windowMs = 15 * 60_000;
type Result = Record<string, unknown>;
type Attempt = { value: Result; receipt: Result };
export type Reserve = (keyDigest: string, expires: number) => void;

// Only this marker outlives a daemon. An interrupted write might have reached
// the IM platform. Refuse to submit it twice even when no receipt came back.
// Never persist a target, action, result, account number or payload digest.
export class WriteGuard {
  private db?: DatabaseSync;
  private timer?: NodeJS.Timeout;
  constructor(private readonly ctx: Context) {
    if (existsSync(join(ctx.dir, "writes.sqlite"))) this.cleanup();
  }

  private open() {
    if (!this.db) {
      this.db = openPrivateDb(
        this.ctx,
        "writes.sqlite",
        `
        CREATE TABLE IF NOT EXISTS intents (
          id TEXT PRIMARY KEY, expires INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS expiry ON intents(expires);
      `,
      );
      this.timer = setInterval(() => this.cleanup(), 60_000).unref();
    }
    return this.db;
  }

  private cleanup() {
    try {
      this.open().prepare("DELETE FROM intents WHERE expires<=?").run(Date.now());
    } catch {
      log("无法清理过期防重标记，请检查 .imdot/writes.sqlite。");
    }
  }

  forAccount(platform: "snowluma" | "telegram", owner?: number): Reserve {
    return (key, expires) => {
      if (!owner) throw new PublicError("未确认写入账号。");
      const id = digest(JSON.stringify([platform, owner, key]));
      let inserted;
      try {
        // The private daemon is the sole writer. Persist before calling upstream.
        inserted = this.open()
          .prepare(
            `INSERT INTO intents VALUES(?,?)
          ON CONFLICT(id) DO UPDATE SET expires=excluded.expires WHERE intents.expires<=?`,
          )
          .run(id, expires, Date.now()).changes;
      } catch {
        throw new PublicError("无法保存防重标记，操作未提交。请检查 .imdot/writes.sqlite 和磁盘空间。");
      }
      if (!inserted)
        throw new PublicError("此前已使用此防重键，重启后无法恢复原回执。本次未重发，请先在平台核实。");
    };
  }

  close() {
    clearInterval(this.timer);
    this.db?.close();
    this.db = undefined;
  }
}

// The in-memory entry includes the arguments digest for conflict detection and
// a minimal receipt only. Concurrent callers share even an ambiguous failure.
export class WriteReceipts {
  private readonly rows = new Map<string, { hash: string; expires: number; result: Promise<Result> }>();
  constructor(private readonly reserve?: Reserve) {}

  async execute(
    key: string | undefined,
    action: string,
    data: Result,
    submit: () => Promise<Attempt>,
    preflight?: () => void,
  ): Promise<Result> {
    if (key === undefined) {
      preflight?.();
      return (await submit()).value;
    }
    const now = Date.now();
    for (const [id, row] of this.rows) if (row.expires <= now) this.rows.delete(id);
    const hash = digest(JSON.stringify([action, data]));
    const id = digest(key);
    const cached = this.rows.get(id);
    if (cached) {
      if (cached.hash !== hash) return invalid("同一防重键不能用于不同操作、内容或收件人。");
      return cached.result;
    }
    if (this.rows.size >= 2048) throw new PublicError("写入过于频繁，请稍后重试。");
    preflight?.();
    const expires = now + windowMs;
    this.reserve?.(id, expires);
    const attempt = submit();
    const result = attempt.then(({ receipt }) => receipt);
    void result.catch(() => {});
    const row = { hash, expires, result };
    this.rows.set(id, row);
    setTimeout(() => {
      if (this.rows.get(id) === row) this.rows.delete(id);
    }, windowMs).unref();
    return (await attempt).value;
  }
}
