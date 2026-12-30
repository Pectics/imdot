import { lstatSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import {
  loadConfig,
  notificationEmail,
  parseConfig,
  type Config,
  type EmailConfig,
  type NotificationPlatform,
} from "./config.js";
import { commit, envPath, localSettings, readLocal, updateEnv, type Update } from "./credentials.js";
import { cacheKeyName, encryptedCache, type Login } from "./microsoft.js";
import { gmailCache, gmailKeyName, type GmailLogin } from "./gmail.js";
import type { Questions } from "./prompts.js";

const randomKey = () => randomBytes(32).toString("base64url");

export class Draft {
  readonly original: string | undefined;
  readonly config: Config;
  private readonly env: string | undefined;
  private readonly saved: ReturnType<typeof localSettings>;
  private readonly changes = new Map<string, string>();
  login?: Login | GmailLogin;

  constructor(readonly file: string) {
    this.original = readLocal(file);
    this.config = this.original === undefined ? parseConfig({ version: 1 }) : loadConfig(file).config;
    this.env = readLocal(envPath(file));
    this.saved = localSettings(this.env ?? "");
  }

  value(name: string) {
    return process.env[name] ?? this.changes.get(name) ?? this.saved[name];
  }

  async credential(
    q: Questions,
    title: string,
    name: string,
    pattern: RegExp,
    hint: string,
    generate = false,
  ) {
    // Keep the saved identity paired to its on-disk token even when the
    // current shell supplies a different temporary credential.
    const current = this.changes.get(name) ?? this.saved[name] ?? process.env[name];
    const keep = current && pattern.test(current) && current.trim();
    const label = keep ? "回车保留" : generate ? "回车自动生成" : "可直接粘贴";
    const input = await q.credential(title + "（" + label + "）", (v) => {
      if (!v && (keep || generate)) return true;
      return v.trim() && pattern.test(v) ? true : hint;
    });
    if (!input && keep && current) {
      if (process.env[name] !== undefined && current !== process.env[name])
        console.log("  " + name + " 的进程环境值会覆盖本机保存的凭据。");
      return current;
    }
    const next = input || randomKey();
    this.changes.set(name, next);
    if (process.env[name] !== undefined)
      console.log("  当前进程环境已设置 " + name + "，将优先使用该值。新值保存在 .env。");
    return next;
  }

  setNotifications(
    email: EmailConfig,
    {
      rules = this.config.mandatory?.rules ?? [],
      platforms = this.config.notifications?.platforms ?? [],
    }: {
      rules?: NonNullable<Config["mandatory"]>["rules"];
      platforms?: NotificationPlatform[];
    } = {},
  ) {
    // Both channels share one mailbox. Keep it with the owner rules while any remain.
    this.config.mandatory = rules.length ? { email, rules } : undefined;
    const { includeText, includeMedia, timeZone } = this.config.notifications ?? {};
    this.config.notifications = platforms.length
      ? {
          platforms,
          ...(rules.length ? {} : { email }),
          ...(includeText === undefined ? {} : { includeText }),
          ...(includeMedia === undefined ? {} : { includeMedia }),
          ...(timeZone && { timeZone }),
        }
      : undefined;
    if ((!rules.length && !platforms.length) || this.login?.provider !== email.provider)
      this.login = undefined;
  }

  save() {
    const config = parseConfig(this.config);
    const { mcp, snowluma } = config;
    const email = notificationEmail(config);
    const active = [
      mcp.transport === "http" && !mcp.publicOrigin && mcp.bearerEnv,
      config.telegram?.tokenEnv,
      snowluma && !snowluma.tokenFile && (snowluma.tokenEnv ?? "IMDOT_SNOWLUMA_TOKEN"),
      email?.provider === "smtp" && email.passwordEnv,
      email?.provider === "gmail" && gmailKeyName,
      email?.provider === "microsoft" && cacheKeyName,
    ];
    const changes = new Map([...this.changes].filter(([name]) => active.includes(name)));
    const updates: Update[] = [];
    if (email?.provider === "microsoft" && this.login?.provider === "microsoft") {
      const key = this.value(cacheKeyName) ?? randomKey();
      if (!this.value(cacheKeyName)) changes.set(cacheKeyName, key);
      const dir = join(dirname(this.file), ".imdot");
      updates.push(encryptedCache({ dir, socket: join(dir, "daemon.sock") }, email, this.login.cache, key));
    }
    if (email?.provider === "gmail" && this.login?.provider === "gmail") {
      const key = this.value(gmailKeyName) ?? randomKey();
      if (!this.value(gmailKeyName)) changes.set(gmailKeyName, key);
      const dir = join(dirname(this.file), ".imdot");
      updates.push(gmailCache({ dir, socket: join(dir, "daemon.sock") }, email, this.login.cache, key));
    }
    const path = envPath(this.file);
    const mode = lstatSync(path, { throwIfNoEntry: false })?.mode ?? 0;
    const protect =
      this.env !== undefined &&
      active.some((name) => typeof name === "string" && Object.hasOwn(this.saved, name)) &&
      !!(mode & 0o077);
    if (changes.size || protect) updates.push(updateEnv(this.file, this.env, changes));
    updates.push({ path: this.file, before: this.original, after: JSON.stringify(config, null, 2) + "\n" });
    commit(updates);
    console.log("\n✓ 已保存 " + this.file);
    if (changes.size || protect) console.log("✓ 凭证已保存到 " + envPath(this.file));
  }
}
