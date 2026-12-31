import { createHash } from "node:crypto";
import {
  notificationAccount,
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
import { defaultTimeZone } from "./display.js";
import { digestCapacity, digestCounters, NotificationDigest } from "./digest.js";
import { prepareDigest, type PreviewSources } from "./prepare.js";
import { NotificationPreferences } from "./preferences.js";
import type { Address } from "./tools.js";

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

  // A single callback can receive data from every selected account.
  // An empty intersection blocks delivery, an absent list allows any public host.
  let callbackHosts: string[] | undefined;
  for (const platform of scope.platforms) {
    const allowed = config[platform]?.callbackHosts?.map((host) => host.toLowerCase());
    if (allowed) callbackHosts = callbackHosts?.filter((host) => allowed.includes(host)) ?? allowed;
  }
  return { notificationOwner, callbackHosts };
}

// Each live subscription generation owns its cross-platform digest and quota.
// Conversation preferences are shared by the configured accounts.
export class Notifications {
  private readonly settings: NotificationPreferences;
  private readonly digests = new Map<symbol, NotificationDigest>();
  private readonly counts = digestCounters();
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
    this.settings = new NotificationPreferences(ctx);
    this.includeText = ctx.config.notifications?.includeText === true;
    this.mediaReady = ctx.config.notifications?.includeMedia === true && decoderAvailable();
    try {
      this.events = new McpEvents(
        ctx.dir,
        {
          ...scope,
          retire: (generation) => {
            this.digests.get(generation)?.close();
            this.digests.delete(generation);
          },
        },
        () => ctx.config.notifications!.platforms.some((platform) => options.online(platform)),
        options.post,
        options.grantActive,
      );
    } catch (error) {
      this.settings.close();
      throw error;
    }
  }

  rememberSent(group: number, id: number) {
    this.sent.remember(group, id);
  }

  get status() {
    const digest = {
      ...this.counts,
      pending: 0,
      pendingUrgent: 0,
      conversations: 0,
      capacity: digestCapacity,
    };
    for (const buffer of this.digests.values()) {
      const { pending, pendingUrgent, conversations } = buffer.status;
      digest.pending += pending;
      digest.pendingUrgent += pendingUrgent;
      digest.conversations += conversations;
    }
    return {
      includeText: this.includeText,
      includeMedia: this.ctx.config.notifications?.includeMedia === true,
      mediaReady: this.mediaReady,
      timeZone: this.ctx.config.notifications?.timeZone ?? defaultTimeZone,
      thumbnails: { ...this.thumbnails },
      muted: this.muted,
      digest,
      delivery: this.events.status,
    };
  }

  call(params: unknown) {
    return this.settings.call(params, (changed) => {
      // Telegram topics can override their parent. Recheck each buffered
      // address against the effective settings before the next batch.
      for (const digest of this.digests.values()) {
        for (const key of digest.pendingKeys) {
          const [platform, target] = JSON.parse(key);
          if (platform !== changed.platform) continue;
          const candidate: Address = { platform, target };
          const mode = this.settings.mode(candidate);
          if (mode !== "normal") digest.forget(platform, key, mode === "mentions_only");
        }
      }
    });
  }

  dispatch(event: IncomingEvent, update?: unknown, username?: string) {
    const { notifications, snowluma, telegram } = this.ctx.config;
    const platform = "telegram" in event ? "telegram" : "snowluma";
    if (!notifications?.platforms.includes(platform) || !this.options.online(platform)) return;
    if ("telegram" in event ? event.data.bot_id !== telegram?.botId : event.data.self_id !== snowluma?.selfId)
      return;
    const targets = [...this.events.notificationTargets()];
    if (!targets.length) return;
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
    const key = JSON.stringify([platform, card.target]);
    const content = { ...card, platform, key, sourceEvent: sourceName(event) } as const;
    for (const target of targets) {
      let digest = this.digests.get(target.generation);
      if (!digest) {
        digest = new NotificationDigest(
          (view) =>
            this.events.enqueueNotification(
              target,
              prepareDigest(view, this.ctx.config, this.options.sources ?? {}, this.thumbnails),
            ),
          undefined,
          notifications.timeZone,
          this.counts,
        );
        this.digests.set(target.generation, digest);
      }
      digest.add(content);
    }
  }

  async drain(timeoutMs: number) {
    const end = performance.now() + timeoutMs;
    this.events.stopAccepting();
    await Promise.all([...this.digests.values()].map((digest) => digest.drain(timeoutMs)));
    await this.events.drain(Math.max(0, end - performance.now()));
  }

  close() {
    for (const digest of this.digests.values()) digest.close();
    this.digests.clear();
    this.events.close();
    this.settings.close();
  }
}
