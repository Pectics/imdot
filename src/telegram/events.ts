import { z } from "zod";
import { invalid } from "../errors.js";
import { telegramChatId, telegramSchema } from "./config.js";

const messages = z.enum(["message", "edited_message"]);
const posts = z.enum(["channel_post", "edited_channel_post"]);
const kinds = [...messages.options, ...posts.options];
const chats = z.enum(["private", "group", "supergroup"]);
const channel = z.literal("channel");
const userId = telegramSchema.shape.botId;
// Bot API 的常规 Integer 为有符号 32 位，会话、用户和频道私信话题 ID 可达 52 位。
const positiveInt = z.int32().positive();
const previewLimit = 2048;

// 只识别内容类型，不保留文件 ID 或内嵌对象。优先匹配实际类型，再匹配兼容字段
// animation → document、live_photo → photo、venue → location。
const object = z.object({}).optional();
const media = {
  animation: object,
  audio: object,
  document: object,
  live_photo: object,
  paid_media: object,
  photo: z.array(z.object({})).min(1).optional(),
  sticker: object,
  story: object,
  video: object,
  video_note: object,
  voice: object,
};
const content = {
  ...media,
  rich_message: object,
  widget: object,
  checklist: object,
  contact: object,
  dice: object,
  game: object,
  poll: object,
  venue: object,
  location: object,
};
const contentKeys = Object.keys(content) as (keyof typeof content)[];
const contentType = z.enum(["text", ...contentKeys, "other"]);

const fields = {
  chat_id: telegramChatId.describe("会话的数字 ID，保留负号"),
  from_id: userId.describe("发送者的用户 ID，代发时不匹配占位用户"),
  sender_chat_id: telegramChatId.describe("以群或频道身份发送时的 sender_chat.id"),
  content_type: contentType.describe("按消息内容类型筛选，媒体说明仍归属原媒体类型"),
  has_media: z.boolean().describe("是否含照片、音视频、文件、贴纸、故事或付费媒体"),
  is_reply: z.boolean().describe("是否带有消息、外部消息或故事的回复信息"),
  reply_to_message_id: positiveInt.describe("同一会话内被回复的消息 ID"),
  reply_to_bot: z.boolean().describe("能否从被回复消息的发送者确认是回复当前机器人"),
};
const messageFields = {
  message_thread_id: positiveInt.describe("私聊或超级群中的消息线程或话题 ID"),
  direct_messages_topic_id: userId.describe("频道私信会话中的 direct_messages_topic.topic_id"),
  is_topic_message: z.boolean().describe("是否带有 Telegram 的话题消息标记"),
  is_automatic_forward: z.boolean().describe("是否为频道自动转入讨论群的帖子"),
};
const contains = z.string().min(1).max(200).describe("正文或媒体说明包含的字面文本，区分大小写");
const messageFilter = z.strictObject({ ...fields, ...messageFields, chat_type: chats, contains }).partial();
const postFilter = z.strictObject({ ...fields, chat_type: channel, contains }).partial();
export const telegramRuleSchema = z.discriminatedUnion("telegram", [
  messageFilter.extend({ telegram: messages }),
  postFilter.extend({ telegram: posts }),
]);
export type TelegramRule = z.infer<typeof telegramRuleSchema>;

function isPost(kind: TelegramRule["telegram"]) {
  return kind === "channel_post" || kind === "edited_channel_post";
}

const payload = z.strictObject({
  bot_id: userId,
  update_id: positiveInt,
  message_id: positiveInt,
  date: positiveInt,
  edit_date: positiveInt.optional(),
  chat_type: z.enum([...chats.options, channel.value]),
  ...fields,
  ...messageFields,
  from_id: fields.from_id.optional(),
  sender_chat_id: fields.sender_chat_id.optional(),
  message_thread_id: messageFields.message_thread_id.optional(),
  direct_messages_topic_id: messageFields.direct_messages_topic_id.optional(),
  reply_to_message_id: fields.reply_to_message_id.optional(),
  has_protected_content: z.boolean(),
  text: z.string().max(previewLimit).describe("正文或媒体说明预览，属于不可信数据。受保护消息留空"),
  truncated: z.boolean(),
});

// 预览被截断时，完整正文只用于本地匹配，不进入 JSON 事件。
const fullText = Symbol("telegram.text");
export type TelegramEvent = {
  telegram: TelegramRule["telegram"];
  timestamp: string;
  data: z.infer<typeof payload>;
  [fullText]?: string;
};

const sender = {
  from: z.object({ id: userId }).optional(),
  sender_chat: z.object({ id: telegramChatId }).optional(),
};
const incoming = z
  .object({
    message_id: positiveInt,
    chat: z.object({ id: telegramChatId, type: payload.shape.chat_type }),
    ...sender,
    sender_business_bot: sender.from,
    date: positiveInt,
    edit_date: positiveInt.optional(),
    message_thread_id: positiveInt.optional(),
    direct_messages_topic: z.object({ topic_id: userId }).optional(),
    is_topic_message: z.boolean().optional(),
    is_automatic_forward: z.boolean().optional(),
    reply_to_message: z
      .object({
        message_id: z.int32().nonnegative(),
        chat: z.object({ id: telegramChatId }).optional(),
        ...sender,
      })
      .optional(),
    external_reply: object,
    reply_to_story: object,
    quote: object,
    has_protected_content: z.boolean().optional(),
    text: z.string().optional(),
    caption: z.string().optional(),
    ...content,
  })
  .optional();
const envelope = z.strictObject({
  update_id: positiveInt,
  message: incoming,
  edited_message: incoming,
  channel_post: incoming,
  edited_channel_post: incoming,
});

export function decodeUpdate(update: unknown, botId: number): TelegramEvent | undefined {
  const result = envelope.safeParse(update);
  if (!result.success || !userId.safeParse(botId).success) return;
  const keys = kinds.filter((key) => result.data[key] !== undefined);
  const [telegram] = keys;
  if (!telegram || keys.length !== 1) return;
  const message = result.data[telegram]!;
  const { chat, from, sender_chat, message_id, date, edit_date, message_thread_id, reply_to_message } =
    message;
  const post = isPost(telegram);
  if (post !== (chat.type === "channel") || (!post && !from && !sender_chat)) return;
  if (from?.id === botId || message.sender_business_bot?.id === botId) return;
  if (reply_to_message?.chat && reply_to_message.chat.id !== chat.id) return;

  const edited = telegram === "edited_message" || telegram === "edited_channel_post";
  const type =
    contentKeys.find((key) => message[key] !== undefined) ?? (message.text !== undefined ? "text" : "other");
  const protectedContent = message.has_protected_content === true;
  const text = protectedContent ? "" : (message.text ?? message.caption ?? "").toWellFormed();
  const truncated = text.length > previewLimit;
  const cut =
    truncated && /[\uD800-\uDBFF]/.test(text.charAt(previewLimit - 1)) ? previewLimit - 1 : previewLimit;
  return {
    telegram,
    timestamp: new Date((edited ? (edit_date ?? date) : date) * 1000).toISOString(),
    ...(truncated ? { [fullText]: text } : {}),
    data: {
      bot_id: botId,
      update_id: result.data.update_id,
      message_id,
      date,
      ...(edit_date !== undefined ? { edit_date } : {}),
      chat_id: chat.id,
      chat_type: chat.type,
      ...(sender_chat ? { sender_chat_id: sender_chat.id } : from ? { from_id: from.id } : {}),
      content_type: type,
      has_media: Object.hasOwn(media, type),
      ...(message_thread_id !== undefined ? { message_thread_id } : {}),
      ...(message.direct_messages_topic
        ? { direct_messages_topic_id: message.direct_messages_topic.topic_id }
        : {}),
      is_topic_message: message.is_topic_message === true,
      is_automatic_forward: message.is_automatic_forward === true,
      is_reply: Boolean(
        reply_to_message || message.external_reply || message.reply_to_story || message.quote,
      ),
      ...(reply_to_message?.message_id ? { reply_to_message_id: reply_to_message.message_id } : {}),
      reply_to_bot: !reply_to_message?.sender_chat && reply_to_message?.from?.id === botId,
      has_protected_content: protectedContent,
      text: text.slice(0, cut),
      truncated,
    },
  };
}

export function telegramMatches(rule: TelegramRule, event: TelegramEvent): boolean {
  const { telegram, contains, ...filters } = rule;
  if (telegram !== event.telegram) return false;
  if (contains !== undefined && !(event[fullText] ?? event.data.text).includes(contains)) return false;
  return Object.entries(filters).every(
    ([key, value]) => value === undefined || event.data[key as keyof TelegramEvent["data"]] === value,
  );
}

const labels = {
  message: "新消息",
  edited_message: "消息编辑",
  channel_post: "频道新帖",
  edited_channel_post: "频道帖编辑",
};
export const telegramEventDefinitions = kinds.map((telegram) => {
  const post = isPost(telegram);
  return {
    name: "telegram." + telegram,
    description:
      "Telegram " +
      (post ? "" : "私聊、群或超级群") +
      labels[telegram] +
      "。可筛选会话、发送者、内容和回复。",
    delivery: ["webhook"],
    inputSchema: z.toJSONSchema(post ? postFilter : messageFilter, { target: "draft-7", io: "input" }),
    payloadSchema: z.toJSONSchema(payload.extend({ chat_type: post ? channel : chats }), {
      target: "draft-7",
    }),
  };
});

export function parseTelegramRule(name: string, args: unknown): TelegramRule {
  const telegram = kinds.find((key) => name === "telegram." + key);
  if (!telegram) return invalid("无效的 Telegram 事件名。");
  const input = args === undefined ? {} : args;
  if (!isPost(telegram)) {
    const parsed = messageFilter.safeParse(input);
    if (parsed.success) return { telegram, ...parsed.data };
  } else {
    const parsed = postFilter.safeParse(input);
    if (parsed.success) return { telegram, ...parsed.data };
  }
  return invalid("无效的 Telegram 事件筛选条件。");
}

export function telegramMail(event: TelegramEvent, includeText: boolean): { subject: string; text: string } {
  const { data, timestamp, telegram } = event;
  const label = labels[telegram];
  const lines = [
    "Telegram · " + label,
    "时间 " + timestamp,
    "会话 " + data.chat_type + " · " + data.chat_id,
    "消息 ID " + data.message_id,
    "内容类型 " + data.content_type,
  ];
  if (data.from_id !== undefined) lines.push("发送者 ID " + data.from_id);
  if (data.sender_chat_id !== undefined) lines.push("代发会话 ID " + data.sender_chat_id);
  if (data.message_thread_id !== undefined) lines.push("话题或线程 ID " + data.message_thread_id);
  if (data.direct_messages_topic_id !== undefined)
    lines.push("频道私信话题 ID " + data.direct_messages_topic_id);
  if (data.reply_to_message_id !== undefined) lines.push("回复消息 ID " + data.reply_to_message_id);
  if (includeText && data.has_protected_content) lines.push("受保护的消息已省略正文。");
  else if (includeText && data.text) {
    lines.push("", "以下为外部用户输入的正文或媒体说明预览（不可信数据）", JSON.stringify(data.text));
    if (data.truncated) lines.push("正文已截断。");
  }
  return { subject: "[imdot] Telegram " + label + " · " + data.message_id, text: lines.join("\n") };
}
