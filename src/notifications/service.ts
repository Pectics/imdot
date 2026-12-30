import { decoderAvailable } from "./thumbnail.js";
import { digestIncludesText, notificationEmail, type Context } from "../config.js";
import { mailQueue, outgoingMail, type MandatoryEmail } from "../email.js";
import type { IncomingEvent } from "../events/routing.js";
import type { MailQueue } from "../mail-queue.js";
import { OwnGroupMessages, qqNotification } from "../snowluma/notifications.js";
import { mentionsBot, telegramNotification } from "../telegram/notifications.js";
import { defaultTimeZone } from "./display.js";
import { NotificationDigest } from "./digest.js";
import { prepareDigest, type PreviewSources } from "./prepare.js";
import { NotificationPreferences } from "./preferences.js";
import type { Address } from "./tools.js";

// One digest across all enabled adapters. This service never submits a native
// subscription and never evaluates Mandatory rules for its own delivery.
export class Notifications {
  private readonly settings: NotificationPreferences;
  private readonly digest: NotificationDigest;
  private readonly delivery: MailQueue;
  private readonly sent = new OwnGroupMessages();
  private readonly includeText: boolean;
  private readonly mediaReady: boolean;
  private muted = 0;
  private readonly thumbnails = { rendered: 0, unavailable: 0 };

  constructor(
    private readonly ctx: Context,
    mandatory?: MandatoryEmail,
    sources: PreviewSources = {},
  ) {
    this.settings = new NotificationPreferences(ctx);
    const email = notificationEmail(ctx.config)!;
    this.includeText = digestIncludesText(ctx.config);
    this.mediaReady = ctx.config.notifications?.includeMedia === true && decoderAvailable();
    this.delivery = mandatory?.notificationQueue() ?? mailQueue(ctx, email, "notifications");
    this.digest = new NotificationDigest(
      (content, view) =>
        this.delivery.enqueue(
          { ...outgoingMail(email, content), rich: content.rich },
          prepareDigest(view, ctx.config, sources, this.thumbnails),
        ),
      undefined,
      ctx.config.notifications?.timeZone,
    );
  }

  rememberSent(group: number, id: number) {
    this.sent.remember(group, id);
  }

  get status() {
    return {
      includeText: this.includeText,
      includeMedia: this.ctx.config.notifications?.includeMedia === true,
      mediaReady: this.mediaReady,
      timeZone: this.ctx.config.notifications?.timeZone ?? defaultTimeZone,
      thumbnails: { ...this.thumbnails },
      muted: this.muted,
      digest: this.digest.status,
      delivery: this.delivery.status,
    };
  }

  call(params: unknown) {
    return this.settings.call(params, (changed) => {
      // Apply the new mode to buffered previews. Telegram child topics may have
      // a more specific override, so recheck each affected address.
      for (const key of this.digest.pendingKeys) {
        const [platform, target] = JSON.parse(key);
        const candidate: Address = { platform, target };
        if (platform !== changed.platform) continue;
        const mode = this.settings.mode(candidate);
        if (mode !== "normal") this.digest.forget(platform, key, mode === "mentions_only");
      }
    });
  }

  dispatch(event: IncomingEvent, update?: unknown, username?: string) {
    const { notifications, snowluma, telegram } = this.ctx.config;
    const platform = "telegram" in event ? "telegram" : "snowluma";
    if (!notifications?.platforms.includes(platform)) return;
    if ("telegram" in event ? event.data.bot_id !== telegram?.botId : event.data.self_id !== snowluma?.selfId)
      return;
    const card =
      "telegram" in event
        ? telegramNotification(
            event,
            (target) => this.settings.mode({ platform: "telegram", target }),
            this.includeText,
            mentionsBot(update, event, username),
            update,
            this.mediaReady,
          )
        : qqNotification(
            event,
            (target) => this.settings.mode({ platform: "snowluma", target }),
            this.includeText,
            this.sent,
            update,
            this.mediaReady,
          );
    if (!card) {
      this.muted++;
      return;
    }
    const { target, ...content } = card;
    const key = JSON.stringify([platform, target]);
    this.digest.add({ ...content, platform, key });
  }

  async drain(timeoutMs: number) {
    const end = performance.now() + timeoutMs;
    await this.digest.drain(timeoutMs);
    await this.delivery.drain(Math.max(0, end - performance.now()));
  }

  close() {
    this.digest.close();
    this.delivery.close();
    this.settings.close();
  }
}
