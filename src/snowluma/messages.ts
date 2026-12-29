import { z } from "zod";
import { type Message, messageId, qqId } from "./filters.js";

const incoming = z.object({
  post_type: z.literal("message"),
  message_type: z.enum(["group", "private"]),
  time: z.int().positive().max(253402300799),
  self_id: qqId,
  user_id: qqId,
  group_id: qqId.optional(),
  message_id: messageId,
  message_seq: z.int().optional(),
  auto_reply: z.boolean().optional(),
  message: z.union([
    z.array(z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) })),
    z.string(),
  ]),
});

// SnowLuma may send CQ strings instead of arrays. Literal brackets in CQ text are escaped.
// Restrict parsing to mentions and visible text. Other segments remain available via get_msg.
function cqPreview(raw: string, self: number) {
  let atSelf = false;
  const text = raw
    .replace(/\[CQ:([a-zA-Z_0-9]+)((?:,[^\[\]]*)?)\]/g, (_, kind: string, args: string) => {
      if (kind === "at" && args.split(",").includes("qq=" + self)) atSelf = true;
      return "";
    })
    .replaceAll("&#91;", "[")
    .replaceAll("&#93;", "]")
    .replaceAll("&amp;", "&");
  return { text, atSelf };
}

export function decodeMessage(packet: unknown, self: number): Message | undefined {
  const result = incoming.safeParse(packet);
  if (!result.success) return;
  const { time, self_id, user_id, group_id, message_id, message_seq, message_type, message, auto_reply } =
    result.data;
  if (self_id !== self || user_id === self || (message_type === "group" && !group_id)) return;
  const { text, atSelf } =
    typeof message === "string"
      ? cqPreview(message, self)
      : {
          text: message
            .filter((s) => s.type === "text" && typeof s.data.text === "string")
            .map((s) => s.data.text)
            .join(""),
          atSelf: message.some((s) => s.type === "at" && (s.data.qq === self || s.data.qq === String(self))),
        };
  // Do not cut an emoji between its UTF-16 surrogate halves.
  const end = text.length > 2048 && /[\uD800-\uDBFF]/.test(text.charAt(2047)) ? 2047 : 2048;
  const common = {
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
        ? { ...common, group_id, at_self: atSelf }
        : { ...common, auto_reply: auto_reply === true },
  };
}
