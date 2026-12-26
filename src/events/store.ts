import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PublicError } from "../errors.js";
import { qqId, ruleSchema } from "../snowluma/filters.js";
import { signingSecret, subscriptionId } from "./protocol.js";

const stored = z.strictObject({
  owner: qqId,
  id: z.string(),
  url: z.string().max(4096),
  rule: ruleSchema,
  secret: signingSecret,
  expires: z.int().positive(),
  previous: z.strictObject({ secret: signingSecret, until: z.int().positive() }).optional(),
});
export type Subscription = z.infer<typeof stored>;
const MAX = 128;

// The daemon is the only writer. Persist by atomic rename before acknowledging an RPC.
// Never put a webhook body, QQ response or message in this file.
export class SubscriptionStore {
  private readonly path: string;
  private records = new Map<string, Subscription>();

  constructor(
    dir: string,
    private readonly owner: number,
  ) {
    const namespace = createHash("sha256").update(String(owner)).digest("hex").slice(0, 16);
    this.path = join(dir, "subscriptions-" + namespace + ".json");
    try {
      const stat = lstatSync(this.path, { throwIfNoEntry: false });
      if (!stat) return;
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > 6_000_000
      ) {
        throw new Error();
      }
      const rows = z
        .array(stored)
        .max(MAX)
        .parse(JSON.parse(readFileSync(this.path, "utf8")));
      for (const row of rows) {
        if (
          row.owner !== owner ||
          subscriptionId(owner, row.url, row.rule) !== row.id ||
          this.records.has(row.id)
        )
          throw new Error();
        this.records.set(row.id, row);
      }
      this.prune(Date.now());
    } catch {
      throw new PublicError("无法读取订阅文件，请检查 .imdot 中的 JSON、所有者及 0600 权限。原文件已保留。");
    }
  }

  get size() {
    return this.records.size;
  }
  values() {
    return this.records.values();
  }

  active(id: string, now = Date.now()) {
    const row = this.records.get(id);
    if (row && row.expires > now) return row;
    return undefined;
  }

  set(row: Subscription) {
    if (row.owner !== this.owner || (!this.records.has(row.id) && this.records.size >= MAX)) {
      throw new PublicError("订阅账号不符或订阅已满（最多 128 条）。");
    }
    this.commit(new Map(this.records).set(row.id, row));
  }

  delete(id: string) {
    const next = new Map(this.records);
    if (next.delete(id)) this.commit(next);
  }

  prune(now: number) {
    const next = new Map(this.records);
    let changed = false;
    for (const [id, row] of this.records) {
      if (row.expires <= now) {
        next.delete(id);
        changed = true;
      } else if (row.previous && row.previous.until <= now) {
        next.set(id, { ...row, previous: undefined });
        changed = true;
      }
    }
    if (changed) this.commit(next);
  }

  private commit(next: Map<string, Subscription>) {
    const tmp = this.path + "." + randomUUID() + ".tmp";
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify([...next.values()]));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.path);
      this.records = next;
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        /* The temp file may not exist. */
      }
      throw new PublicError("写入订阅失败，请检查磁盘空间和 .imdot 权限。");
    }
  }
}
