import { createHash, randomUUID } from "node:crypto";
import {
  notificationAccount,
  notificationCallbackHosts,
  notificationScope,
  type Context,
  type NotificationPlatform,
} from "../config.js";
import { PublicError } from "../errors.js";
import { sourceName, type IncomingEvent } from "../events/routing.js";
import { McpEvents } from "../events/service.js";
import type { Post } from "../events/webhook.js";
import { OwnGroupMessages, qqNotification } from "../snowluma/notifications.js";
import { mentionsBot, telegramNotification } from "../telegram/notifications.js";
import { decoderAvailable } from "./thumbnail.js";
import { defaultTimeZone, notificationTime } from "./display.js";
import { prepareNotification, type PreviewSources } from "./prepare.js";
import { ConversationListener } from "./listen.js";
import { NotificationPreferences } from "./preferences.js";

type DeliveryOptions = {
  online: (platform: NotificationPlatform) => boolean;
  grantActive?: (grant: string) => boolean | number;
  post?: Post;
  sources?: PreviewSources;
};

function scopeFor({ config }: Context) {
  const scope = notificationScope(config);
  if (!scope) throw new PublicError("未启用通知中心。");
  const accounts = scope.platforms.map((platform) => notificationAccount(config, platform));
  const notificationOwner =
    "notification:" +
    createHash("sha256")
      .update(JSON.stringify({ ...scope, accounts }))
      .digest("hex");

  return { notificationOwner, callbackHosts: notificationCallbackHosts(config) };
}

// Conversation preferences are shared by the configured accounts and checked
// once at ingress. Each subscription owns a separate delivery decision.
export class Notifications {
  private readonly settings: NotificationPreferences;
  private readonly timeZone: string;
  private readonly localTime: ReturnType<typeof notificationTime>;
  private received = 0;
  private enqueued = 0;
  readonly listener: ConversationListener;
  readonly events: McpEvents;
  private readonly sent = new OwnGroupMessages();
  private readonly includeText: boolean;
  private readonly mediaReady: boolean;
  private muted = 0;
  private readonly thumbnails = { rendered: 0, unavailable: 0 };

  constructor(
    private readonly ctx: Context,
    private readonly options: DeliveryOptions,
  ) {
    const scope = scopeFor(ctx);
    this.timeZone = ctx.config.notifications?.timeZone ?? defaultTimeZone;
    this.localTime = notificationTime(this.timeZone);
    this.settings = new NotificationPreferences(ctx);
    this.includeText = ctx.config.notifications?.includeText === true;
    this.mediaReady = ctx.config.notifications?.includeMedia === true && decoderAvailable();
    try {
      this.events = new McpEvents(
        ctx.dir,
        scope,
        () => ctx.config.notifications!.platforms.some((platform) => options.online(platform)),
        options.post,
        options.grantActive,
      );
      this.listener = new ConversationListener(ctx, scope.notificationOwner, this.events, options.online);
    } catch (error) {
      this.settings.close();
      throw error;
    }
  }

  rememberSent(group: number, id: number) {
    this.sent.remember(group, id);
  }

  get status() {
    return {
      includeText: this.includeText,
      includeMedia: this.ctx.config.notifications?.includeMedia === true,
      mediaReady: this.mediaReady,
      timeZone: this.timeZone,
      thumbnails: { ...this.thumbnails },
      muted: this.muted,
      received: this.received,
      enqueued: this.enqueued,
      delivery: this.events.status,
      listen: this.listener.status,
    };
  }

  call(params: unknown) {
    return this.settings.call(params);
  }

  dispatch(event: IncomingEvent, update?: unknown, username?: string) {
    const { notifications, snowluma, telegram } = this.ctx.config;
    const platform = "telegram" in event ? "telegram" : "snowluma";
    if (!notifications?.platforms.includes(platform) || !this.options.online(platform)) return;
    if ("telegram" in event ? event.data.bot_id !== telegram?.botId : event.data.self_id !== snowluma?.selfId)
      return;
    const targets = [...this.events.notificationTargets()];
    if (!targets.length) return;
    this.received++;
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
    const eventId = "evt_" + randomUUID();
    const timestamp = new Date().toISOString();
    const content = {
      eventId,
      ...card,
      platform,
      sourceEvent: sourceName(event),
      timeZone: this.timeZone,
      localTime: this.localTime(card.timestamp),
    } as const;
    for (const target of targets) {
      // Keep webhook IDs independent per endpoint. The item event_id is the
      // same across all copies of this arrival, including listen responses.
      const delivery = { eventId: targets.length === 1 ? eventId : "evt_" + randomUUID(), timestamp };
      const card = { ...content, subscriptionId: target.id };
      const prepare = prepareNotification(card, this.ctx.config, this.options.sources ?? {}, this.thumbnails);
      if (this.listener.offer(target, card, delivery, prepare)) continue;
      if (this.events.enqueueNotification(target, prepare, delivery)) this.enqueued++;
    }
  }

  drain(timeoutMs: number) {
    this.listener.drain();
    return this.events.drain(timeoutMs);
  }

  close() {
    this.listener.close();
    this.events.close();
    this.settings.close();
  }
}
