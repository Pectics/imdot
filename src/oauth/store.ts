import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { notificationScope, type Context } from "../config.js";
import { PublicError } from "../errors.js";
import { effectiveGrants } from "../snowluma/extended/index.js";
import { openPrivateDb } from "../private-db.js";

const minute = 60_000;
const day = 24 * 60 * minute;
const accessSeconds = 3600;
type AccessScope = "imdot" | "imdot offline_access";
export type GrantDuration = "permanent" | "short" | "rotate";
type GrantEvent =
  | "issuedPermanent"
  | "issuedTemporary"
  | "issuedRenewable"
  | "refreshedDefault"
  | "refreshedImdotOnly"
  | "refreshedWithOffline"
  | "expiredTemporary"
  | "expiredRenewable"
  | "revokedOnReuse"
  | "revokedByClient";
const historyWindow = 7 * day;

export const randomId = () => randomBytes(32).toString("base64url");
const digest = (s: string) => createHash("sha256").update(s).digest("base64url");

// One owner per configuration. Empty client binding denotes the original CIMD.
// Keep only digests of bearer credentials. SQLite serializes the terminal and
// HTTP processes, including one-time use, rotation, replay detection and revocation.
export class Grants {
  private readonly db: DatabaseSync;
  private readonly binding: string;
  private readonly issuer: string;
  private readonly activeGrant: StatementSync;
  private readonly pruneTimer: NodeJS.Timeout;

  constructor(ctx: Context) {
    const origin = ctx.config.mcp.publicOrigin;
    if (!origin) throw new PublicError("请先在 setup 中选择 ChatGPT 远程接入并配置公网 HTTPS 域名。");
    // The consent covers platform permissions. Editing owner-only email rules
    // or the local proxy port must not silently invalidate independent subscriptions.
    const { version, snowluma, telegram } = ctx.config;
    this.issuer = digest(origin);
    // An existing tools-only grant must not gain permission to silence notifications.
    // Omit this key for legacy configs to preserve their exact binding.
    this.binding = digest(
      JSON.stringify({
        origin,
        version,
        snowluma,
        telegram,
        notifications: notificationScope(ctx.config),
      }),
    );
    try {
      this.db = openPrivateDb(
        ctx,
        "authorization.sqlite",
        `
        CREATE TABLE IF NOT EXISTS pairing (
          binding TEXT PRIMARY KEY, secret TEXT NOT NULL, expires INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS codes (
          secret TEXT PRIMARY KEY, binding TEXT NOT NULL, challenge TEXT NOT NULL, expires INTEGER NOT NULL, offline INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS grants (
          id TEXT PRIMARY KEY, binding TEXT NOT NULL, expires INTEGER NOT NULL,
          access TEXT UNIQUE NOT NULL, access_expiry INTEGER NOT NULL, refresh TEXT UNIQUE NOT NULL, offline INTEGER NOT NULL, issuer TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS used (
          secret TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES grants(id) ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX IF NOT EXISTS used_grant ON used(grant_id);
        CREATE TABLE IF NOT EXISTS grant_activity (
          binding TEXT NOT NULL, event TEXT NOT NULL, at INTEGER NOT NULL,
          PRIMARY KEY(binding,event)
        ) STRICT;
      `,
      );
      // A pre-release database can lack the issuer column. Bind only rows
      // whose configuration digest proves this origin; never infer another origin.
      this.transaction(() => {
        for (const table of ["codes", "grants"]) {
          if (!this.db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='client'").get(table))
            this.db.exec("ALTER TABLE " + table + " ADD COLUMN client TEXT NOT NULL DEFAULT ''");
          // Existing grants and pending codes must keep the lifetime their
          // owner approved. Only a fresh consent can select permanent access.
          if (!this.db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='permanent'").get(table))
            this.db.exec(
              "ALTER TABLE " +
                table +
                " ADD COLUMN permanent INTEGER NOT NULL DEFAULT 0 CHECK(permanent IN (0,1) AND (permanent=0 OR offline=0))",
            );
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('grants') WHERE name='issuer'").get()) {
          this.db.exec("ALTER TABLE grants ADD COLUMN issuer TEXT NOT NULL DEFAULT ''");
          this.db.prepare("UPDATE grants SET issuer=? WHERE binding=?").run(this.issuer, this.binding);
        }
      });
      this.activeGrant = this.db.prepare(
        "SELECT expires,permanent FROM grants WHERE id=? AND binding=? AND (permanent=1 OR expires>?) AND issuer=?",
      );
      this.prune();
      this.pruneTimer = setInterval(() => {
        try {
          this.prune();
        } catch {
          /* Live checks still reject expired grants. */
        }
      }, 60 * minute).unref();
    } catch {
      throw new PublicError(
        "无法打开 OAuth 授权记录。请检查 .imdot/authorization.sqlite 的所有者、0600 权限和磁盘空间。",
      );
    }
  }

  private transaction<T>(run: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // One timestamp per event and permission set. No tokens, grant IDs, request
  // fields or user identifiers. Invalid requests cannot populate the history.
  private record(event: GrantEvent, binding = this.binding, at = Date.now()) {
    this.db
      .prepare(
        `INSERT INTO grant_activity (binding,event,at) VALUES (?,?,?)
         ON CONFLICT(binding,event) DO UPDATE SET at=MAX(at,excluded.at)`,
      )
      .run(binding, event, at);
  }

  private prune() {
    const now = Date.now();
    this.transaction(() => {
      for (const table of ["pairing", "codes"])
        this.db.prepare("DELETE FROM " + table + " WHERE expires <= ?").run(now);
      const expired = this.db
        .prepare("DELETE FROM grants WHERE permanent=0 AND expires <= ? RETURNING binding,expires,offline")
        .all(now);
      for (const row of expired)
        this.record(
          row.offline ? "expiredRenewable" : "expiredTemporary",
          String(row.binding),
          Number(row.expires),
        );
      this.db.prepare("DELETE FROM grant_activity WHERE at <= ?").run(now - historyWindow);
    });
  }

  pair() {
    const secret = randomBytes(18).toString("base64url");
    this.db
      .prepare("INSERT OR REPLACE INTO pairing VALUES (?, ?, ?)")
      .run(this.binding, digest(secret), Date.now() + 5 * minute);
    return secret;
  }

  approve(secret: string, challenge: string, duration: GrantDuration = "permanent", client = "") {
    return this.transaction(() => {
      const consumed = this.db
        .prepare("DELETE FROM pairing WHERE binding=? AND secret=? AND expires>?")
        .run(this.binding, digest(secret), Date.now());
      if (!consumed.changes) return;
      const code = randomId();
      this.db
        .prepare(
          "INSERT INTO codes (secret,binding,challenge,expires,offline,client,permanent) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          digest(code),
          this.binding,
          challenge,
          Date.now() + minute,
          Number(duration === "rotate"),
          client,
          Number(duration === "permanent"),
        );
      return code;
    });
  }

  exchange(code: string, verifier: string, client = "") {
    return this.transaction(() => {
      const now = Date.now();
      const row = this.db
        .prepare(
          "DELETE FROM codes WHERE binding=? AND secret=? AND expires>? AND client=? RETURNING challenge,offline,permanent",
        )
        .get(this.binding, digest(code), now, client);
      if (!row || row.challenge !== digest(verifier)) return;
      if (row.permanent) {
        this.record("issuedPermanent");
        return this.issue(randomId(), null, 0, client);
      }
      this.record(row.offline ? "issuedRenewable" : "issuedTemporary");
      return this.issue(
        randomId(),
        now + (row.offline ? 90 * day : accessSeconds * 1000),
        Number(row.offline),
        client,
      );
    });
  }

  private issue(id: string, expires: number | null, offline: number, client: string, scope?: AccessScope) {
    const access = randomId(),
      refresh = offline ? randomId() : undefined;
    const now = Date.now();
    const seconds = expires === null ? undefined : Math.min(accessSeconds, Math.ceil((expires - now) / 1000));
    if (seconds !== undefined && seconds < 1) return;
    // Legacy columns are NOT NULL. Zero is ignored only with the explicit
    // permanent flag. Non-rotating grants have no usable refresh digest.
    this.db
      .prepare(
        `INSERT INTO grants (id,binding,expires,access,access_expiry,refresh,offline,issuer,client,permanent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET access=excluded.access, access_expiry=excluded.access_expiry, refresh=excluded.refresh`,
      )
      .run(
        id,
        this.binding,
        expires ?? 0,
        digest(access),
        expires === null ? 0 : Math.min(expires, now + accessSeconds * 1000),
        refresh ? digest(refresh) : "disabled:" + id,
        offline,
        this.issuer,
        client,
        Number(expires === null),
      );
    return {
      access_token: access,
      token_type: "Bearer",
      ...(seconds === undefined ? {} : { expires_in: seconds }),
      ...(refresh ? { refresh_token: refresh } : {}),
      scope: offline ? (scope ?? "imdot offline_access") : "imdot",
    };
  }

  refresh(token: string, scope?: AccessScope, client = "") {
    const hash = digest(token);
    return this.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT id,expires FROM grants WHERE binding=? AND refresh=? AND expires>? AND issuer=? AND client=? AND offline=1",
        )
        .get(this.binding, hash, Date.now(), this.issuer, client);
      if (!row) {
        // RFC 9700 §4.14. An old refresh token has resurfaced. Revoke the
        // corresponding session, including the other party's newest tokens.
        const replay = this.db
          .prepare(
            "DELETE FROM grants WHERE issuer=? AND client=? AND id IN (SELECT grant_id FROM used WHERE secret=?) RETURNING binding",
          )
          .get(this.issuer, client, hash);
        if (replay) this.record("revokedOnReuse", String(replay.binding));
        return;
      }
      const id = String(row.id);
      this.db.prepare("INSERT INTO used VALUES (?, ?)").run(hash, id);
      // RFC 6749 §6: scope narrows this access token only. Rotation keeps
      // the owner's original consent, subscription binding and hard deadline.
      const tokens = this.issue(id, Number(row.expires), 1, client, scope);
      if (tokens)
        this.record(
          !scope ? "refreshedDefault" : scope === "imdot" ? "refreshedImdotOnly" : "refreshedWithOffline",
        );
      return tokens;
    });
  }

  authenticate(header?: string): string | undefined {
    const match = /^Bearer ([\w-]{43})$/i.exec(header ?? "");
    if (!match) return;
    const now = Date.now();
    const row = this.db
      .prepare(
        "SELECT id FROM grants WHERE binding=? AND access=? AND (permanent=1 OR (access_expiry>? AND expires>?)) AND issuer=?",
      )
      .get(this.binding, digest(match[1]!), now, now, this.issuer);
    if (row) return String(row.id);
  }

  active(id: string) {
    return this.expiresAt(id) !== undefined;
  }

  // Event delivery accepts true for a live grant with no time limit.
  expiresAt(id: string): number | true | undefined {
    const row = this.activeGrant.get(id, this.binding, Date.now(), this.issuer);
    if (!row) return;
    return row.permanent ? true : Number(row.expires);
  }

  get status() {
    // Keep this local and aggregate. Count only rotations still attached to
    // live grants for this exact account and permission set.
    const now = Date.now();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS sessions, COALESCE(SUM(offline),0) AS renewable,
          COUNT(*) FILTER (WHERE permanent=1) AS permanent,
          COUNT(*) FILTER (WHERE client='') AS cimd,
          COUNT(*) FILTER (WHERE permanent=1 OR access_expiry>?) AS activeAccess,
          MIN(MIN(access_expiry,expires)) FILTER (WHERE permanent=0 AND access_expiry>?) AS nextAccessExpiry,
          MIN(expires) FILTER (WHERE permanent=0) AS firstExpiry,
          COALESCE(SUM((SELECT COUNT(*) FROM used WHERE grant_id=grants.id)),0) AS refreshes
        FROM grants WHERE binding=? AND issuer=? AND (permanent=1 OR expires>?)`,
      )
      .get(now, now, this.binding, this.issuer, now)!;
    const sessions = Number(row.sessions);
    const cimd = Number(row.cimd);
    const other = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM grants WHERE issuer=? AND binding<>? AND (permanent=1 OR expires>?)",
      )
      .get(this.issuer, this.binding, now)!;
    const recent = this.db
      .prepare("SELECT event,at FROM grant_activity WHERE binding=? AND at>? ORDER BY at DESC")
      .all(this.binding, now - historyWindow);
    return {
      sessions,
      permanent: Number(row.permanent),
      renewable: Number(row.renewable),
      firstExpiry: row.firstExpiry ? new Date(Number(row.firstExpiry)).toISOString() : undefined,
      clients: { cimd, provided: sessions - cimd },
      activeAccess: Number(row.activeAccess),
      nextAccessExpiry: row.nextAccessExpiry
        ? new Date(Number(row.nextAccessExpiry)).toISOString()
        : undefined,
      refreshes: Number(row.refreshes),
      ...(other.n ? { otherConfigSessions: Number(other.n) } : {}),
      ...(recent.length
        ? {
            recent: Object.fromEntries(
              recent.map(({ event, at }) => [String(event), new Date(Number(at)).toISOString()]),
            ),
          }
        : {}),
    };
  }

  revoke(token: string, client = "") {
    const hash = digest(token);
    // The issuer can still revoke a credential after the owner changes permissions.
    this.transaction(() => {
      const revoked = this.db
        .prepare(
          "DELETE FROM grants WHERE issuer=? AND client=? AND (access=? OR refresh=? OR id IN (SELECT grant_id FROM used WHERE secret=?)) RETURNING binding",
        )
        .get(this.issuer, client, hash, hash, hash);
      if (revoked) this.record("revokedByClient", String(revoked.binding));
    });
  }

  static revokeDirectory(ctx: Context) {
    let db: DatabaseSync | undefined;
    try {
      db = openPrivateDb(ctx, "authorization.sqlite", "");
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='grants'").get()) return;
      db.exec("BEGIN IMMEDIATE; DELETE FROM pairing; DELETE FROM codes; DELETE FROM grants;");
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='grant_activity'").get())
        db.exec("DELETE FROM grant_activity");
      db.exec("COMMIT;");
    } catch {
      throw new PublicError("撤销 OAuth 授权失败，请检查 .imdot/authorization.sqlite 的权限和磁盘状态。");
    } finally {
      db?.close();
    }
  }

  close() {
    clearInterval(this.pruneTimer);
    this.db.close();
  }
}

export function ownerCommand(ctx: Context, command: "pair" | "revoke") {
  if (command === "revoke") {
    Grants.revokeDirectory(ctx);
    console.log("✓ 已撤销本目录所有 OAuth 连接和待用配对码。关联的事件将停发，所有者邮件继续运行。");
    return;
  }
  const grants = new Grants(ctx);
  try {
    console.log("仅在你刚刚从 ChatGPT 打开的 " + ctx.config.mcp.publicOrigin + " 授权页输入。");
    const qq = ctx.config.snowluma;
    for (const [name, config] of [
      ["SnowLuma", qq && { ...effectiveGrants(qq), events: qq.events }],
      ["Telegram", ctx.config.telegram],
    ] as const) {
      if (config)
        console.log(
          name +
            (config.reads === undefined ? " · 全部只读工具" : " · 读取 " + config.reads.length + " 项") +
            (config.events ? "、订阅" : "") +
            (config.writes.length ? "，允许写入 " + config.writes.join("、") : "，未授权写入"),
        );
    }
    if (ctx.config.notifications)
      console.log(
        "  允许订阅 imdot.notification 并管理会话免打扰、等待和确认单条通知 · " +
          ctx.config.notifications.platforms.join("、") +
          " · 正文预览" +
          (ctx.config.notifications.includeText ? "开启" : "关闭") +
          " · 缩略图" +
          (ctx.config.notifications.includeMedia ? "开启" : "关闭"),
      );
    console.log("默认长期授权，直至主动撤销。请在授权页核对期限，必要时运行 pnpm run revoke 撤销所有连接。");
    console.log("一次性配对码（5 分钟内有效）  " + grants.pair());
    console.log("请勿转发或粘贴到聊天中。重新生成会使上一个配对码失效。");
  } finally {
    grants.close();
  }
}
