import { z } from "zod";
import type { Config } from "../config.js";
import { granted } from "../snowluma/extended/index.js";
import type { PreviewQuery, SnowLumaConnection } from "../snowluma/connection.js";
import { qqThumbnail } from "../snowluma/media.js";
import { forwardNodes } from "../snowluma/preview.js";
import type { TelegramConnection } from "../telegram/connection.js";
import { thumbnail } from "./thumbnail.js";
import { excerpt } from "./display.js";
import type { DigestView } from "./digest.js";
import { notificationData } from "./event.js";
import { render } from "./render.js";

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
async function run(jobs: Job[], parent: AbortSignal) {
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const deadline = setTimeout(() => stop.abort(), 2500);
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

function mediaJobs(view: DigestView, config: Config, sources: PreviewSources) {
  const candidates: { index: number; urgent: boolean; mentioned: boolean; load: Job }[] = [];
  const cached = !!config.snowluma && granted(config.snowluma, "download_file_image_stream");
  for (const group of view.groups) {
    for (const chat of group.chats) {
      for (const item of chat.items) {
        const refs = item.media;
        // Keep signed URLs only in selected preview jobs.
        delete item.media;
        if (!config.notifications?.includeMedia || !refs) continue;
        for (const [index, ref] of refs.entries()) {
          if (ref.platform !== group.platform) continue;
          if (ref.platform === "snowluma" && !ref.imageUrl && !ref.videoUrl && (!cached || !sources.qq))
            continue;
          if (ref.platform === "telegram" && !sources.telegram) continue;
          candidates.push({
            index,
            urgent: item.urgent,
            mentioned: !!item.mentioned,
            async load(signal) {
              let content: Buffer | undefined;
              if (ref.platform === "telegram") {
                const bytes = await sources.telegram?.readPreview(ref.fileId, signal);
                if (bytes) content = await thumbnail(bytes, false, signal);
              } else content = await qqThumbnail(ref, cached ? sources.qq : undefined, signal);
              if (!signal.aborted && content) item.thumbnails[index] = { type: ref.type, content };
            },
          });
        }
      }
    }
  }
  // Give each message a first preview before filling an album. Mentions
  // win ties. Keep each album in source order.
  return candidates
    .sort(
      (a, b) =>
        a.index - b.index || Number(b.mentioned) - Number(a.mentioned) || Number(b.urgent) - Number(a.urgent),
    )
    .slice(0, 4)
    .map((c) => c.load);
}

export function prepareDigest(
  view: DigestView,
  config: Config,
  sources: PreviewSources,
  stats: { rendered: number; unavailable: number },
) {
  const forwards: Job[] = [];
  const names: Job[] = [];
  const media = mediaJobs(view, config, sources);
  const qq = sources.qq;
  function lookup(jobs: Job[], query: PreviewQuery, apply: (result: unknown) => void) {
    if (!qq || !config.snowluma || !granted(config.snowluma, query.action) || jobs.length >= 4) return;
    jobs.push(async (signal) => {
      const value = await qq.readPreview(query, signal);
      if (!signal.aborted) apply(value);
    });
  }

  for (const group of view.groups) {
    if (group.platform !== "snowluma" || !config.notifications?.includeText) continue;
    for (const chat of group.chats) {
      const first = chat.items[0]!;
      const group_id = "group_id" in chat.target ? chat.target.group_id : undefined;
      if (group_id && !chat.items.some((item) => item.chatName)) {
        lookup(names, { action: "get_group_info", group_id }, (value) => {
          const data = groupInfo.safeParse(value).data;
          if (data?.group_id === group_id) first.chatName = excerpt(data.group_name, 40);
        });
      }
      const users = new Set<number>();
      for (const item of chat.items) {
        const card = item.forward;
        if (card?.id && !card.lines.length) {
          lookup(forwards, { action: "get_forward_msg", id: card.id }, (value) => {
            const preview = forwardNodes(forwardInfo.safeParse(value).data?.messages);
            if (preview)
              item.forward = {
                ...preview,
                title: card.title ?? preview.title,
                count: card.count ?? preview.count,
              };
          });
        }
        const user_id = item.senderId;
        if (!user_id || users.has(user_id) || (group_id ? item.senderName : item.chatName)) continue;
        users.add(user_id);
        lookup(
          names,
          group_id
            ? { action: "get_group_member_info", group_id, user_id }
            : { action: "get_stranger_info", user_id },
          (value) => {
            const data = userInfo.safeParse(value).data;
            if (data?.user_id !== user_id || data.group_id !== group_id) return;
            const name = (group_id && excerpt(data.card, 32)) || excerpt(data.nickname, 32);
            if (!name) return;
            for (const peer of chat.items) {
              if (peer.senderId !== user_id) continue;
              if (group_id) peer.senderName ??= name;
              else peer.chatName ??= name;
            }
          },
        );
      }
    }
  }

  const jobs = [...forwards, ...media, ...names];
  return async (signal: AbortSignal) => {
    if (jobs.length) await run(jobs, signal);
    signal.throwIfAborted();
    const data = notificationData.parse(render(view));
    let rendered = 0;
    for (const group of data.groups)
      for (const chat of group.chats) for (const item of chat.items) rendered += item.thumbnails?.length ?? 0;
    stats.rendered += rendered;
    stats.unavailable += media.length - rendered;
    return data;
  };
}
