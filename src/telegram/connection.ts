import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { secret, type Context } from "../config.js";
import { log, PublicError, safeError } from "../errors.js";
import { TelegramApi, TelegramError, writeReceipt } from "./api.js";
import type { TelegramConfig } from "./config.js";
import { telegramCall } from "./tools.js";

const checkpoint = z.strictObject({
  botId: z.int().positive(),
  offset: z
    .int()
    .positive()
    .max(2 ** 31),
  savedAt: z.int().positive(),
});
type Offset = Pick<z.infer<typeof checkpoint>, "offset" | "savedAt">;
const batch = z
  .array(
    z.looseObject({
      update_id: z.int32().positive(),
    }),
  )
  .max(100);

// Only the daemon owning this directory consumes updates. Never silently reset a
// damaged checkpoint, acknowledge a failed dispatch or store any update payload.
class UpdateCursor {
  private readonly path: string;
  private row?: z.infer<typeof checkpoint>;

  constructor(
    private readonly dir: string,
    private readonly botId: number,
  ) {
    this.path = join(dir, "telegram-offset-" + botId + ".json");
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!this.checkFile()) return;
      this.row = checkpoint.parse(JSON.parse(readFileSync(this.path, "utf8")));
      if (this.row.botId !== botId) throw new Error();
    } catch {
      throw new PublicError(
        "Telegram offset 无法读取，请检查 .imdot、所属账号和 0600 文件权限。原文件已保留。",
      );
    }
  }

  private checkFile() {
    const dir = lstatSync(this.dir);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077) throw new Error();
    const file = lstatSync(this.path, { throwIfNoEntry: false });
    if (!file) return false;
    if (!file.isFile() || file.uid !== dir.uid || file.mode & 0o077 || file.nlink !== 1 || file.size > 512)
      throw new Error();
    return true;
  }

  get offset() {
    // Telegram keeps pending updates for at most 24 hours. After a week of
    // inactivity the next update_id may be random and lower than the last one.
    if (this.row && Date.now() - this.row.savedAt < 2 * 86_400_000) return this.row.offset;
    return undefined;
  }

  advance(next: Offset) {
    const row = { botId: this.botId, ...next };
    const temp = this.path + "." + randomUUID() + ".tmp";
    try {
      if (this.checkFile() !== !!this.row) throw new Error();
      writeFileSync(temp, JSON.stringify(row), { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, this.path);
      this.row = row;
    } catch {
      try {
        unlinkSync(temp);
      } catch {
        // A temporary file may not have been created.
      }
      throw new PublicError("无法保存 Telegram offset，已暂停轮询。请检查磁盘和 .imdot 权限。");
    }
  }
}

function timeout(signal: AbortSignal, ms = 12_000) {
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

class IdentityError extends PublicError {}

export class TelegramConnection {
  private readonly api: TelegramApi;
  private readonly dir: string;
  private readonly shutdown = new AbortController();
  private session?: AbortController;
  private retry?: NodeJS.Timeout;
  private state: "connecting" | "ready" | "offline" = "offline";
  private pending = 0;
  private failures = 0;
  private username?: string;
  private problem?: string;
  private unsaved?: Offset;

  constructor(
    private readonly config: TelegramConfig,
    private readonly onUpdate: (update: unknown, username?: string) => void,
    ctx: Context,
  ) {
    this.api = new TelegramApi(secret(ctx.file, config.tokenEnv));
    this.dir = ctx.dir;
  }

  get online() {
    return this.state === "ready";
  }

  get status() {
    return { state: this.state, problem: this.problem, pending: this.pending, polling: this.config.polling };
  }

  private async identity(signal: AbortSignal) {
    const result = await this.api.call("getMe", {}, signal);
    const bot = z.object({ id: z.literal(this.config.botId), is_bot: z.literal(true) });
    if (!bot.safeParse(result.result).success)
      throw new IdentityError("Telegram 机器人身份无效或与 telegram.botId 不匹配。");
    const info = z.object({ username: z.string().regex(/^[A-Za-z0-9_]{1,32}$/) }).safeParse(result.result);
    this.username = info.success ? info.data.username : undefined;
    return result;
  }

  private async check(signal: AbortSignal) {
    await this.identity(signal);
    if (!this.config.polling) return;
    const response = await this.api.call("getWebhookInfo", {}, signal);
    if (!z.object({ url: z.literal("") }).safeParse(response.result).success)
      throw new TelegramError("Telegram webhook 已设置或状态不明，无法启用轮询。请确认更新接收方式。", 409);
  }

  // doctor must not consume updates, create a checkpoint or schedule a reconnect.
  async verify() {
    await this.check(timeout(this.shutdown.signal));
  }

  async readPreview(fileId: string, signal: AbortSignal) {
    if (!this.config.polling || !this.online || !this.session) return;
    return this.api.readPreview(fileId, AbortSignal.any([signal, this.session.signal]));
  }

  async invoke(method: string, params: Record<string, unknown>) {
    const { method: action, write, data, key } = telegramCall(this.config, method, params);
    if (key) throw new PublicError("防重键仅由 Telegram 工具处理。", -32602);
    const session = this.session;
    if (!session || !this.online) throw new PublicError("Telegram 尚未就绪。" + (this.problem ?? ""));
    if (this.pending >= 64) throw new PublicError("Telegram 请求繁忙，请稍后重试。");
    const signal = timeout(session.signal);
    this.pending++;
    try {
      if (action === "getMe") return await this.identity(signal);
      if (write) {
        try {
          await this.identity(signal);
        } catch (error) {
          this.invalidateIfUnauthorized(session, error);
          throw new PublicError("Telegram 写入前身份核验失败，操作未提交。" + safeError(error).message);
        }
      }
      const response = await this.api.call(action, data, signal);
      if (write) writeReceipt(action, data, response);
      return response;
    } catch (error) {
      this.invalidateIfUnauthorized(session, error);
      throw safeError(error);
    } finally {
      this.pending--;
    }
  }

  private invalidateIfUnauthorized(session: AbortController, error: unknown) {
    if (error instanceof IdentityError || (error instanceof TelegramError && error.status === 401))
      this.offline(session, error);
  }

  private async poll(cursor: UpdateCursor, signal: AbortSignal) {
    while (!signal.aborted) {
      const params = { offset: cursor.offset, timeout: 25, limit: 50 };
      const response = await this.api.call("getUpdates", params, timeout(signal, 35_000));
      const updates = batch.safeParse(response.result);
      if (!updates.success) throw new PublicError("Telegram 更新格式异常，未确认该批更新。");
      let advanced = false;
      for (const update of updates.data.sort((a, b) => a.update_id - b.update_id)) {
        if (signal.aborted) return;
        const id = update.update_id;
        if (id < (cursor.offset ?? 0)) continue;
        try {
          await this.onUpdate(update, this.username);
        } catch {
          throw new PublicError("Telegram 更新分发失败，未确认本条更新。");
        }
        // If the disk fills up after dispatch, retry only the checkpoint on
        // reconnect. Never send an offset to Telegram before it is durable.
        this.unsaved = { offset: id + 1, savedAt: Date.now() };
        cursor.advance(this.unsaved);
        this.unsaved = undefined;
        advanced = true;
      }
      this.failures = 0;
      if (!advanced) await delay(250, undefined, { signal });
    }
  }

  private async run(signal: AbortSignal) {
    await this.check(timeout(signal));
    if (signal.aborted) return;
    const cursor = this.config.polling ? new UpdateCursor(this.dir, this.config.botId) : undefined;
    if (cursor && this.unsaved) {
      cursor.advance(this.unsaved);
      this.unsaved = undefined;
    }
    this.state = "ready";
    this.problem = undefined;
    if (cursor) return this.poll(cursor, signal);
    this.failures = 0;
    while (!signal.aborted) {
      await delay(60_000, undefined, { signal });
      await this.identity(timeout(signal));
    }
  }

  private offline(session: AbortController, error: unknown) {
    if (this.session !== session) return;
    this.session = undefined;
    session.abort();
    this.state = "offline";
    this.problem = safeError(error).message;
    const backoff = Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5));
    const wait =
      error instanceof TelegramError
        ? Math.max(backoff, (error.retryAfter ?? 0) * 1000, error.status === 409 ? 5000 : 0)
        : backoff;
    log(this.problem + " 将在 " + wait / 1000 + " 秒后重新检查。");
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.start();
    }, wait);
  }

  start() {
    if (this.session || this.retry || this.shutdown.signal.aborted) return;
    const session = new AbortController();
    this.session = session;
    this.state = "connecting";
    void this.run(session.signal).catch((error) => this.offline(session, error));
  }

  close() {
    this.shutdown.abort();
    clearTimeout(this.retry);
    const session = this.session;
    this.session = undefined;
    this.state = "offline";
    session?.abort();
  }
}
