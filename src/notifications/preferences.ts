import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { notificationAccount, type Context, type NotificationPlatform } from "../config.js";
import { conversationId } from "../conversation.js";
import { PublicError } from "../errors.js";
import { openPrivateDb } from "../private-db.js";
import { qqCoverage } from "../snowluma/notifications.js";
import { telegramCoverage } from "../telegram/notifications.js";
import type { Mode } from "./policy.js";
import { parseSettings, setSettings, type Address, type Change } from "./tools.js";

type Override = { address: Address; mode: Exclude<Mode, "normal">; expires: number | null };
const capacity = 1024;
const unavailable = () =>
  new PublicError("无法读取或保存自主通知偏好，请检查 .imdot/notifications.sqlite 权限和磁盘。");

// Zod has already reconstructed strict targets in canonical key order. There
// are no user-selected keys, shared chat-id namespaces or message contents.
export function addressKey(address: Address) {
  return JSON.stringify([address.platform, address.target]);
}

function parent(address: Address): Address | undefined {
  if (address.platform === "telegram" && address.target.message_thread_id !== undefined)
    return { platform: "telegram", target: { chat_id: address.target.chat_id } };
}

// The daemon persists each setting before publishing it to the hot path.
// A broken database must not accidentally unmute every conversation.
export class NotificationPreferences {
  private readonly db: DatabaseSync;
  private readonly overrides = new Map<string, Override>();
  private readonly identities = new Map<NotificationPlatform, string>();
  private readonly platforms: NotificationPlatform[];

  constructor(private readonly ctx: Context) {
    const { config } = ctx;
    if (!config.notifications) throw new PublicError("未启用自主通知。");
    this.platforms = config.notifications.platforms;
    let db: DatabaseSync | undefined;
    try {
      db = openPrivateDb(
        ctx,
        "notifications.sqlite",
        `
        CREATE TABLE IF NOT EXISTS preferences(
          owner TEXT NOT NULL, target TEXT NOT NULL, mode TEXT NOT NULL,
          expires INTEGER, PRIMARY KEY(owner,target)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS account_preferences(owner TEXT PRIMARY KEY) STRICT;
      `,
      );
      this.db = db;
      db.exec("BEGIN IMMEDIATE");
      db.prepare("DELETE FROM preferences WHERE expires<=?").run(Date.now());
      const load = db.prepare("SELECT target,mode,expires FROM preferences WHERE owner=? LIMIT ?");
      for (const platform of this.platforms) {
        const account = notificationAccount(config, platform);
        const owner = createHash("sha256")
          .update(JSON.stringify([platform, account]))
          .digest("hex");
        // Seed each account exactly once. A restored or expired override must
        // stay cleared even when the owner later changes the mail recipient.
        const first = db.prepare("INSERT OR IGNORE INTO account_preferences(owner) VALUES(?)").run(owner);
        const previous = ctx.previousOwners[platform];
        if (first.changes && previous)
          db.prepare(
            "INSERT OR IGNORE INTO preferences(owner,target,mode,expires) SELECT ?,target,mode,expires FROM preferences WHERE owner=?",
          ).run(owner, previous);
        this.identities.set(platform, owner);
        const rows = load.all(owner, capacity + 1);
        if (rows.length > capacity) throw unavailable();
        for (const { target, mode, expires } of rows) {
          if (
            typeof target !== "string" ||
            target.length > 256 ||
            (expires !== null &&
              (typeof expires !== "number" || !Number.isSafeInteger(expires) || expires > 8640000000000000))
          )
            throw unavailable();
          const { change } = parseSettings([platform], {
            name: setSettings,
            arguments: { platform, target: JSON.parse(target), mode },
          });
          if (!change || change.mode === "normal" || JSON.stringify(change.target) !== target)
            throw unavailable();
          this.overrides.set(addressKey(change), { address: change, mode: change.mode, expires });
        }
      }
      db.exec("COMMIT");
    } catch {
      db?.close();
      throw unavailable();
    }
  }

  private lookup(address: Address, now: number) {
    const key = addressKey(address);
    const row = this.overrides.get(key);
    if (row && row.expires !== null && row.expires <= now) {
      this.overrides.delete(key);
      return;
    }
    return row;
  }

  private effective(address: Address, now: number) {
    const row = this.lookup(address, now);
    if (row) return row;
    const ancestor = parent(address);
    return ancestor && this.lookup(ancestor, now);
  }

  mode(address: Address): Mode {
    return this.effective(address, Date.now())?.mode ?? "normal";
  }

  private describe(address: Address, now: number) {
    const row = this.effective(address, now);
    const rules = this.ctx.config.mandatory?.rules ?? [];
    const mandatory =
      address.platform === "snowluma"
        ? qqCoverage(address.target, rules)
        : telegramCoverage(address.target, rules);
    return {
      platform: address.platform,
      target: address.target,
      conversation_id: conversationId(address.target),
      mode: row?.mode ?? "normal",
      expires_at: row?.expires ? new Date(row.expires).toISOString() : null,
      ...(row && addressKey(row.address) !== addressKey(address)
        ? { inherited_from: row.address.target }
        : {}),
      mandatory,
    };
  }

  private save(change: Change, now: number) {
    const key = addressKey(change);
    const owner = this.identities.get(change.platform)!;
    const target = JSON.stringify(change.target);
    const row: Override | undefined =
      change.mode === "normal"
        ? undefined
        : {
            address: change,
            mode: change.mode,
            expires: change.duration === null ? null : now + (change.duration ?? 86400) * 1000,
          };
    if (row && !this.lookup(change, now) && this.overrides.size >= capacity) {
      let n = 0;
      for (const old of this.overrides.values())
        if (old.address.platform === change.platform && this.lookup(old.address, now)) n++;
      if (n >= capacity) throw new PublicError("该平台的免打扰设置已满，请先恢复不再需要的设置。");
    }
    try {
      if (row) {
        this.db.prepare("DELETE FROM preferences WHERE expires<=?").run(now);
        this.db
          .prepare("INSERT OR REPLACE INTO preferences(owner,target,mode,expires) VALUES(?,?,?,?)")
          .run(owner, target, row.mode, row.expires);
        this.overrides.set(key, row);
      } else {
        this.db.prepare("DELETE FROM preferences WHERE owner=? AND target=?").run(owner, target);
        this.overrides.delete(key);
      }
    } catch {
      throw unavailable();
    }
  }

  call(params: unknown): Record<string, unknown> {
    const request = parseSettings(this.platforms, params);
    const now = Date.now();
    if (request.change) {
      this.save(request.change, now);
      return this.describe(request.change, now);
    }
    if (request.address) return this.describe(request.address, now);
    const overrides = [];
    for (const { address } of this.overrides.values())
      if (request.list.includes(address.platform) && this.lookup(address, now))
        overrides.push(this.describe(address, now));
    return { defaults: Object.fromEntries(request.list.map((platform) => [platform, "normal"])), overrides };
  }

  close() {
    if (this.db.isOpen) this.db.close();
  }
}
