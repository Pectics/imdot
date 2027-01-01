import { z } from "zod";
import { previewFileId } from "./api.js";
import { excerpt } from "../notifications/display.js";
import type { TelegramEvent } from "./events.js";
import { channel, type OwnerRules, type Coverage, type Mode } from "../notifications/policy.js";

const topic = z.int32().positive().optional().describe("指定话题或线程。省略时设置整个会话");
const chat = channel(
  "telegram",
  z.strictObject({
    chat_id: z
      .int()
      .negative()
      .min(-(2 ** 52 - 1))
      .describe("群或频道 ID，保留负号"),
    message_thread_id: topic,
  }),
  ["muted", "mentions_only"] as const,
);
const direct = channel(
  "telegram",
  z.strictObject({
    chat_id: z
      .int()
      .positive()
      .max(2 ** 52 - 1)
      .describe("私聊 ID"),
    message_thread_id: topic,
  }),
  ["muted"],
);
export const telegramChannels = [chat, direct] as const;
type Target = z.output<typeof chat.address>["target"];

// A negative id by itself cannot distinguish a channel from a group. Only
// report unconditional coverage if every possible kind of new message matches.
export function telegramCoverage(target: Target, rules: OwnerRules): Coverage {
  const possible =
    target.chat_id > 0
      ? ["private"]
      : target.message_thread_id === undefined
        ? ["group", "supergroup", "channel"]
        : ["supergroup"];
  const covered = new Set<string>();
  let found = false;
  for (const rule of rules) {
    if (!("telegram" in rule) || (rule.chat_id !== undefined && rule.chat_id !== target.chat_id)) continue;
    const thread = "message_thread_id" in rule ? rule.message_thread_id : undefined;
    if (thread !== undefined && target.message_thread_id !== undefined && thread !== target.message_thread_id)
      continue;
    const post = rule.telegram.endsWith("channel_post");
    for (const kind of possible) {
      if (post !== (kind === "channel") || (rule.chat_type && rule.chat_type !== kind)) continue;
      found = true;
      if (
        !rule.telegram.startsWith("edited_") &&
        (thread === undefined || thread === target.message_thread_id)
      ) {
        if (
          Object.keys(rule).every((k) =>
            ["telegram", "chat_type", "chat_id", "message_thread_id"].includes(k),
          )
        )
          covered.add(kind);
      }
    }
  }
  return covered.size === possible.length ? "always" : found ? "conditional" : "none";
}

// Only Telegram entities addressed to the verified bot count. A text match
// inside an ordinary message, quoted reply or forwarded body is insufficient.
const entities = z.object({
  text: z.string().optional(),
  caption: z.string().optional(),
  entities: z.array(z.unknown()).optional(),
  caption_entities: z.array(z.unknown()).optional(),
});
const mention = z.object({
  type: z.enum(["mention", "text_mention"]),
  offset: z.int().nonnegative(),
  length: z.int().positive(),
  user: z.object({ id: z.int() }).optional(),
});
export function mentionsBot(update: unknown, event: TelegramEvent, username?: string) {
  if (!update || typeof update !== "object") return false;
  const parsed = entities.safeParse((update as Record<string, unknown>)[event.telegram]);
  if (!parsed.success) return false;
  const message = parsed.data;
  const text = message.text ?? message.caption ?? "";
  const list = message.text !== undefined ? message.entities : message.caption_entities;
  return !!list?.some((value) => {
    const entity = mention.safeParse(value);
    if (!entity.success) return false;
    const { offset, length, type, user } = entity.data;
    if (offset + length > text.length) return false;
    if (type === "text_mention") return user?.id === event.data.bot_id;
    return (
      !!username &&
      length === username.length + 1 &&
      text.slice(offset, offset + length).toLowerCase() === "@" + username.toLowerCase()
    );
  });
}

const labels = { private: "私聊", group: "群", supergroup: "超级群", channel: "频道" };
const attachments: Record<string, string> = {
  animation: "动画",
  photo: "图片",
  live_photo: "实况照片",
  audio: "音频",
  voice: "语音",
  video: "视频",
  video_note: "视频便笺",
  document: "文件",
  sticker: "贴纸",
  location: "位置",
  poll: "投票",
  contact: "联系人",
};

const profile = z.object({
  id: z.int(),
  title: z.unknown().optional(),
  first_name: z.unknown().optional(),
  last_name: z.unknown().optional(),
  username: z.unknown().optional(),
});
const photo = z.object({
  file_id: previewFileId,
  width: z.int().positive(),
  height: z.int().positive(),
  file_size: z
    .int()
    .positive()
    .max(4 * 1024 * 1024)
    .optional(),
});
const photos = z
  .array(photo.optional().catch(undefined))
  .max(16)
  .transform((sizes) => sizes.filter((size) => size !== undefined));
const video = z.object({
  thumbnail: photo.optional().catch(undefined),
  cover: photos.optional().catch(undefined),
});
const source = z.object({
  has_media_spoiler: z.unknown().optional(),
  is_paid_post: z.unknown().optional(),
  paid_media: z.unknown().optional(),
  photo: z.unknown().optional(),
  video: z.unknown().optional(),
  video_note: z.unknown().optional(),
  animation: z.unknown().optional(),
  message_id: z.int(),
  chat: profile,
  from: profile.optional(),
  sender_chat: profile.optional(),
});

export type TelegramMedia = { platform: "telegram"; type: "image" | "video"; fileId: string };

function mediaRefs(message: z.infer<typeof source>, type: string): TelegramMedia[] | undefined {
  if (message.has_media_spoiler || message.is_paid_post || message.paid_media) return;
  const movie =
    type === "video" || type === "video_note" || type === "animation"
      ? video.safeParse(message[type]).data
      : undefined;
  // Use a photo size or an existing video cover. Never request a video file.
  const sizes = type === "photo" ? photos.safeParse(message.photo).data : movie?.cover;
  const distance = (p: z.infer<typeof photo>) => Math.abs(Math.max(p.width, p.height) - 480);
  const still = movie?.thumbnail ?? sizes?.sort((a, b) => distance(a) - distance(b))[0];
  if (still)
    return [
      {
        platform: "telegram",
        type: movie ? "video" : "image",
        fileId: Buffer.from(still.file_id).toString(),
      },
    ];
}

function display(person?: z.infer<typeof profile>) {
  if (!person) return;
  const full = [excerpt(person.first_name, 32), excerpt(person.last_name, 32)].filter(Boolean).join(" ");
  return excerpt(person.title, 40) ?? excerpt(full, 32) ?? excerpt(person.username, 32);
}

export function telegramNotification(
  event: TelegramEvent,
  modeFor: (target: Target) => Mode,
  includeText: boolean,
  mentioned: boolean,
  update?: unknown,
  includeMedia = false,
) {
  const d = event.data;
  const target = {
    chat_id: d.chat_id,
    ...(d.message_thread_id !== undefined ? { message_thread_id: d.message_thread_id } : {}),
  };
  const mode = modeFor(target);
  if (mode === "muted" || (mode === "mentions_only" && !mentioned)) return;
  const title =
    labels[d.chat_type] + " " + d.chat_id + (d.message_thread_id ? " · 话题 " + d.message_thread_id : "");
  const raw =
    (includeText || includeMedia) && !d.has_protected_content && update && typeof update === "object"
      ? source.safeParse((update as Record<string, unknown>)[event.telegram]).data
      : undefined;
  const verified = raw?.message_id === d.message_id && raw.chat.id === d.chat_id ? raw : undefined;
  const message = includeText ? verified : undefined;
  const chatName =
    display(message?.chat) ??
    (d.chat_type === "private" && message?.from?.id === d.chat_id ? display(message.from) : undefined);
  const senderName =
    d.sender_chat_id !== undefined
      ? message?.sender_chat?.id === d.sender_chat_id
        ? display(message.sender_chat)
        : undefined
      : d.from_id !== undefined &&
          message?.from?.id === d.from_id &&
          (d.chat_type !== "private" || d.from_id !== d.chat_id)
        ? display(message.from)
        : undefined;
  const reference = [(event.telegram.startsWith("edited_") ? "编辑消息 ID " : "消息 ID ") + d.message_id];
  if (mentioned) reference.unshift("@本人");
  else if (d.reply_to_bot) reference.unshift("回复本人");
  if (d.reply_to_message_id !== undefined) reference.push("回复 " + d.reply_to_message_id);
  if (d.direct_messages_topic_id !== undefined) reference.push("频道私信话题 " + d.direct_messages_topic_id);
  if (d.content_type !== "text") reference.push("[" + (attachments[d.content_type] ?? d.content_type) + "]");
  if (d.has_protected_content) reference.push("受保护，已省略正文");
  return {
    target,
    title,
    chatName,
    senderName,
    contentTypes: [d.content_type],
    directTopicId: d.direct_messages_topic_id,
    messageId: d.message_id,
    updateId: d.update_id,
    senderId: d.sender_chat_id === undefined ? d.from_id : undefined,
    senderChatId: d.sender_chat_id,
    replyTo: d.reply_to_message_id,
    media: includeMedia && verified ? mediaRefs(verified, d.content_type) : undefined,
    timestamp: event.timestamp,
    urgent: d.chat_type === "private" || d.reply_to_bot || mentioned,
    mentioned,
    reference: reference.join(" · "),
    preview: includeText && !d.has_protected_content ? d.text : undefined,
  };
}
