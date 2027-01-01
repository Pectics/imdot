import { z } from "zod";
import type { Config } from "../config.js";
import { granted } from "../snowluma/extended/index.js";
import type { PreviewQuery, SnowLumaConnection } from "../snowluma/connection.js";
import { qqThumbnail } from "../snowluma/media.js";
import { forwardNodes } from "../snowluma/preview.js";
import type { TelegramConnection } from "../telegram/connection.js";
import { thumbnail } from "./thumbnail.js";
import { excerpt } from "./display.js";
import { notificationData } from "./event.js";
import { render, type Card, type PreviewImage } from "./render.js";

export type PreviewSources = {
  qq?: Pick<SnowLumaConnection, "readPreview">;
  telegram?: Pick<TelegramConnection, "readPreview">;
};
type Job = (signal: AbortSignal) => Promise<void>;

const groupInfo = z.object({ group_id: z.int(), group_name: z.string() });
const userInfo = z.object({
  user_id: z.int(),
  group_id: z.int().optional(),
  card: z.string().nullish(),
  nickname: z.string().nullish(),
});
const forwardInfo = z.object({ messages: z.unknown() });

// A single deadline includes identity checks, lookups, downloads and decoding.
// Ignore late results even when a provider does not honour cancellation.
async function run(jobs: Job[], parent: AbortSignal, remainingMs: number) {
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const deadline = setTimeout(() => stop.abort(), remainingMs);
  const done = Promise.withResolvers<void>();
  const abort = () => done.resolve();
  signal.addEventListener("abort", abort, { once: true });
  async function worker() {
    while (!signal.aborted) {
      const next = jobs.shift();
      if (!next) return;
      try {
        await next(signal);
      } catch {
        /* Keep the original card on any failure. */
      }
    }
  }
  try {
    await Promise.race([Promise.all([worker(), worker()]), done.promise]);
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", abort);
  }
}

// Each queue worker enriches its own copy. Retries reuse the resulting body.
export function prepareNotification(
  source: Card,
  config: Config,
  sources: PreviewSources,
  stats: { rendered: number; unavailable: number },
) {
  return async (signal: AbortSignal, deadline: number) => {
    signal.throwIfAborted();
    const card = { ...source };
    const jobs: Job[] = [];
    const images: PreviewImage[] = [];
    const qq = sources.qq;
    function lookup(query: PreviewQuery, apply: (result: unknown) => void) {
      if (!qq || !config.snowluma || !granted(config.snowluma, query.action)) return;
      jobs.push(async (signal) => {
        const value = await qq.readPreview(query, signal);
        if (!signal.aborted) apply(value);
      });
    }

    if (card.platform === "snowluma" && config.notifications?.includeText) {
      const forward = card.forward;
      if (forward?.id && !forward.lines.length) {
        lookup({ action: "get_forward_msg", id: forward.id }, (value) => {
          const preview = forwardNodes(forwardInfo.safeParse(value).data?.messages);
          if (preview)
            card.forward = {
              ...preview,
              title: forward.title ?? preview.title,
              count: forward.count ?? preview.count,
            };
        });
      }
      const group_id = "group_id" in card.target ? card.target.group_id : undefined;
      if (group_id && !card.chatName) {
        lookup({ action: "get_group_info", group_id }, (value) => {
          const data = groupInfo.safeParse(value).data;
          if (data?.group_id === group_id) card.chatName = excerpt(data.group_name, 40);
        });
      }
      const user_id = card.senderId;
      if (user_id && !(group_id ? card.senderName : card.chatName)) {
        lookup(
          group_id
            ? { action: "get_group_member_info", group_id, user_id }
            : { action: "get_stranger_info", user_id },
          (value) => {
            const data = userInfo.safeParse(value).data;
            if (data?.user_id !== user_id || data.group_id !== group_id) return;
            const name = (group_id && excerpt(data.card, 32)) || excerpt(data.nickname, 32);
            if (group_id) card.senderName = name;
            else card.chatName = name;
          },
        );
      }
    }

    let requested = 0;
    if (config.notifications?.includeMedia && card.media) {
      const cached = !!config.snowluma && granted(config.snowluma, "download_file_image_stream");
      for (const ref of card.media) {
        if (requested >= 4) break;
        if (ref.platform !== card.platform) continue;
        if (ref.platform === "snowluma" && !ref.imageUrl && !ref.videoUrl && (!cached || !qq)) continue;
        if (ref.platform === "telegram" && !sources.telegram) continue;
        const index = requested++;
        jobs.push(async (signal) => {
          let content: Buffer | undefined;
          if (ref.platform === "telegram") {
            const bytes = await sources.telegram?.readPreview(ref.fileId, signal);
            if (bytes) content = await thumbnail(bytes, false, signal);
          } else content = await qqThumbnail(ref, cached ? qq : undefined, signal);
          if (!signal.aborted && content) images[index] = { type: ref.type, content };
        });
      }
    }
    const remaining = deadline - performance.now();
    if (jobs.length && remaining > 0) await run(jobs, signal, remaining);
    signal.throwIfAborted();
    const data = notificationData.parse(render(card, images));
    const rendered = data.groups[0]!.chats[0]!.items[0]!.thumbnails?.length ?? 0;
    stats.rendered += rendered;
    stats.unavailable += requested - rendered;
    return data;
  };
}
