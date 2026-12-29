import { z } from "zod";
import { segmentType, eventTime, type Message, messageId, qqId, type SnowEvent } from "./filters.js";
import { decodeNotice, rememberPrivate } from "./notices.js";

const incoming = z.object({
  post_type: z.literal("message"),
  message_type: z.enum(["group", "private"]),
  time: eventTime,
  self_id: qqId,
  user_id: qqId,
  group_id: qqId.optional(),
  message_id: messageId,
  message_seq: z.int().optional(),
  auto_reply: z.boolean().optional(),
  sender: z
    .object({ role: z.enum(["owner", "admin", "member"]).optional().catch(undefined) })
    .optional()
    .catch(undefined),
  message: z.union([
    z.array(z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) })),
    z.string(),
  ]),
});

// Both wire encodings expose the same bounded metadata. No file IDs, sender
// profiles, URLs or embedded forward bodies enter an event preview.
function preview(message: z.infer<typeof incoming>["message"], self: number) {
  let atSelf = false,
    atAll = false;
  let replyTo: number | undefined;
  const types = new Set<z.infer<typeof segmentType>>();
  function add(type: string, value?: unknown) {
    if (!segmentType.options.some((k) => k === type)) return;
    types.add(type as z.infer<typeof segmentType>);
    if (type === "at") {
      if (value === self || value === String(self)) atSelf = true;
      if (value === "all") atAll = true;
    } else if (type === "reply" && replyTo === undefined) {
      const id = typeof value === "string" && /^-?[1-9]\d{0,9}$/.test(value) ? Number(value) : value;
      const parsed = messageId.safeParse(id);
      if (parsed.success) replyTo = parsed.data;
    }
  }

  let text: string;
  if (typeof message === "string") {
    // Decode text after scanning, so escaped brackets cannot forge mentions.
    text = message
      .replace(/\[CQ:([a-zA-Z_0-9]+)((?:,[^\[\]]*)?)\]/g, (_, type: string, fields: string) => {
        const field = type === "at" ? "qq=" : type === "reply" ? "id=" : undefined;
        const arg =
          field &&
          fields
            .split(",")
            .find((param) => param.startsWith(field))
            ?.slice(field.length);
        add(type, arg);
        return "";
      })
      .replaceAll("&#91;", "[")
      .replaceAll("&#93;", "]")
      .replaceAll("&amp;", "&");
    if (text) add("text");
  } else {
    const parts: string[] = [];
    for (const { type, data } of message) {
      if (type === "text" && typeof data.text === "string") parts.push(data.text);
      add(type, type === "at" ? data.qq : data.id);
    }
    text = parts.join("");
  }
  return { text, atSelf, atAll, replyTo, segment_types: [...types].sort() };
}

export function decodeMessage(packet: unknown, self: number): Message | undefined {
  const result = incoming.safeParse(packet);
  if (!result.success) return;
  const { time, self_id, user_id, group_id, message_id, message_seq, message_type, message, auto_reply } =
    result.data;
  if (self_id !== self || user_id === self || (message_type === "group" && !group_id)) return;
  const { text, atSelf, atAll, segment_types, replyTo } = preview(message, self);
  const role = result.data.sender?.role;
  // Do not cut an emoji between its UTF-16 surrogate halves.
  const end = text.length > 2048 && /[\uD800-\uDBFF]/.test(text.charAt(2047)) ? 2047 : 2048;
  const common = {
    segment_types,
    ...(replyTo !== undefined ? { reply_to: replyTo } : {}),
    self_id,
    user_id,
    message_id,
    ...(message_seq !== undefined ? { message_seq } : {}),
    text: text.slice(0, end).toWellFormed(),
    truncated: text.length > 2048,
  };
  return {
    text,
    timestamp: new Date(time * 1000).toISOString(),
    data:
      message_type === "group" && group_id
        ? { ...common, group_id, at_self: atSelf, at_all: atAll, ...(role ? { sender_role: role } : {}) }
        : { ...common, auto_reply: auto_reply === true },
  };
}

export function decodeEvent(packet: unknown, self: number): SnowEvent | undefined {
  if (!packet || typeof packet !== "object" || !("post_type" in packet)) return;
  if (packet.post_type === "notice") return decodeNotice(packet, self);
  if (packet.post_type !== "message") return;
  const message = decodeMessage(packet, self);
  if (message && "auto_reply" in message.data) rememberPrivate(message.data);
  return message;
}
