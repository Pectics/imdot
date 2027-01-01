import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Context } from "../config.js";
import { webhookBodyLimit } from "../events/webhook.js";
import { conversationId } from "../conversation.js";
import { openPrivateDb } from "../private-db.js";
import { eventId, notificationData, subscriptionId } from "./event.js";

const hash = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const fallback = z.strictObject({
  subscription: subscriptionId,
  binding: hash,
  delivery: z.strictObject({ eventId, timestamp: z.iso.datetime() }),
  data: notificationData,
});
export type Fallback = z.output<typeof fallback>;

const retention = 24 * 60 * 60 * 1000;
const receiptWindow = 15 * 60 * 1000;
const maxSettled = 2048;

// Store only the public projection returned to the listener, never a raw
// packet, media lookup, callback URL, signing key, grant or receipt token.
// The digest scopes the opaque receipt even after its payload is erased.
export function receiptKey(token: string, conversation: string, grant?: string) {
  return createHash("sha256")
    .update(JSON.stringify([token, conversation, grant]))
    .digest("base64url");
}

export class ListenOutbox {
  private readonly db: DatabaseSync;

  constructor(
    ctx: Context,
    private readonly scope: string,
  ) {
    this.db = openPrivateDb(
      ctx,
      "listen.sqlite",
      `
      PRAGMA secure_delete=ON;
      PRAGMA busy_timeout=0;
      CREATE TABLE IF NOT EXISTS receipts(
        digest TEXT PRIMARY KEY, owner TEXT NOT NULL, event_id TEXT NOT NULL,
        expires INTEGER NOT NULL, payload TEXT, status TEXT NOT NULL,
        CHECK ((status='pending' AND payload IS NOT NULL)
          OR (status IN ('acked','expired') AND payload IS NULL))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS receipt_expiry ON receipts(expires) WHERE payload IS NULL;
      CREATE TRIGGER IF NOT EXISTS receipt_limit AFTER UPDATE OF status ON receipts
      BEGIN
        DELETE FROM receipts WHERE rowid IN (
          SELECT rowid FROM receipts WHERE payload IS NULL
            ORDER BY expires DESC,rowid DESC LIMIT -1 OFFSET ${maxSettled}
        );
      END;
    `,
    );
  }

  // Only the daemon holding daemon.sock may write here. A crash invalidates
  // all live leases, including those whose old timer had not fired yet.
  recover(now: number) {
    this.db.prepare("DELETE FROM receipts WHERE owner<>? OR expires<=?").run(this.scope, now);
    const rows = this.db
      .prepare(
        "SELECT digest, event_id, expires, payload FROM receipts WHERE status='pending' ORDER BY rowid",
      )
      .all();
    return rows.map((row) => {
      const key = hash.parse(row.digest);
      const expires = z.int().positive().parse(row.expires);
      if (typeof row.payload !== "string" || Buffer.byteLength(row.payload) > webhookBodyLimit)
        throw new Error();
      const entry = fallback.parse(JSON.parse(row.payload));
      const groups = entry.data.groups;
      const group = groups[0];
      const chat = group?.chats[0];
      const item = chat?.items[0];
      if (
        groups.length !== 1 ||
        !group ||
        group.chats.length !== 1 ||
        !chat ||
        chat.items.length !== 1 ||
        !item ||
        item.thumbnails ||
        item.event_id !== row.event_id ||
        chat.subscription_id !== entry.subscription ||
        !chat.conversation_id.startsWith(group.platform + ":") ||
        conversationId(chat.target, item.direct_messages_topic_id) !== chat.conversation_id
      )
        throw new Error();
      return { key, entry, expires };
    });
  }

  hold(key: string, entry: Fallback, now: number) {
    const payload = JSON.stringify(entry);
    if (Buffer.byteLength(payload) > webhookBodyLimit) throw new Error();
    const expires = now + retention;
    const id = entry.data.groups[0]!.chats[0]!.items[0]!.event_id;
    this.db
      .prepare(
        "INSERT INTO receipts(digest,owner,event_id,expires,payload,status) VALUES(?,?,?,?,?,'pending')",
      )
      .run(key, this.scope, id, expires, payload);
    return expires;
  }

  // Only the first digest was exposed as a receipt. Drop the rest of the
  // delivered prefix in the same transaction as its idempotency record.
  acknowledge(rows: { key: string }[], count: number, now: number) {
    const first = rows[0]!.key;
    if (count === 1) return this.settle(first, "acked", now);
    const remove = this.db.prepare("DELETE FROM receipts WHERE digest=? AND owner=? AND status='pending'");
    return this.transaction(() => {
      for (let i = 1; i < count; i++) {
        if (remove.run(rows[i]!.key, this.scope).changes !== 1) throw new Error();
      }
      return this.settle(first, "acked", now);
    });
  }

  expire(keys: Set<string>, now: number) {
    this.transaction(() => {
      for (const key of keys) this.settle(key, "expired", now);
    });
  }

  private transaction<T>(run: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private settle(key: string, status: "acked" | "expired", now: number) {
    const row = this.db
      .prepare(
        "UPDATE receipts SET status=?,payload=NULL,expires=? WHERE digest=? AND owner=? AND status='pending' RETURNING event_id",
      )
      .get(status, now + receiptWindow, key, this.scope);
    if (!row) throw new Error();
    return eventId.parse(row.event_id);
  }

  previous(key: string, now: number) {
    const row = this.db
      .prepare("SELECT status,event_id FROM receipts WHERE digest=? AND owner=? AND expires>?")
      .get(key, this.scope, now);
    if (!row) return;
    return { status: row.status === "acked" ? "acked" : "expired", event_id: eventId.parse(row.event_id) };
  }

  prune(now: number) {
    this.db.prepare("DELETE FROM receipts WHERE payload IS NULL AND expires<=?").run(now);
  }

  close() {
    if (this.db.isOpen) this.db.close();
  }
}
