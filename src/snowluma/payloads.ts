import { z } from "zod";
import { fileRef } from "./extended/spec.js";
import { qqId, messageId } from "./filters.js";

export const resourceId = z
  .string()
  .min(1)
  .max(512)
  .regex(/^(?![a-z][a-z0-9+.-]*:|\/\/)[^\s\\\x00-\x1f\x7f]+$/i);

export const signedId = messageId
  .meta({ not: { const: 0 } })
  .describe("非零 32 位消息 ID，保留负号，勿用 message_seq");
export const faceId = z.int32().nonnegative();
export const digits = z.string().regex(/^[0-9]{1,20}$/);

// Match the SDK segment builders: these three wire fields are strings even when entered as numbers.
export const signedIdInput = z.union([
  signedId,
  z
    .string()
    .regex(/^-?[1-9]\d{0,9}$/)
    .refine((v) => messageId.safeParse(Number(v)).success),
]);
const plainText = z
  .string()
  .min(1)
  .max(12_000)
  .refine((v) => v.isWellFormed() && !v.includes("\0"));
const text = z.strictObject({
  type: z.literal("text"),
  data: z.strictObject({ text: plainText }),
});
const reply = z.strictObject({
  type: z.literal("reply"),
  data: z.strictObject({ id: signedIdInput.transform(String).describe("同一会话的消息 ID，保留负号") }),
});
const at = z.strictObject({
  type: z.literal("at"),
  data: z.strictObject({
    qq: z
      .union([
        qqId,
        z
          .string()
          .regex(/^[1-9]\d{0,15}$/)
          .refine((v) => Number.isSafeInteger(Number(v))),
      ])
      .transform(String)
      .describe("仅限具体成员的 QQ 号"),
  }),
});
const face = z.strictObject({
  type: z.literal("face"),
  data: z
    .strictObject({
      id: z
        .union([
          faceId,
          z
            .string()
            .regex(/^\d{1,10}$/)
            .refine((v) => Number(v) <= 2147483647),
        ])
        .transform(String)
        .describe("系统表情的 q_sid"),
      large: z.boolean().optional().describe("使用大表情"),
      resultId: digits.optional().describe("动画表情结果 ID，不能与 large: false 同用"),
    })
    .refine((data) => data.large !== false || data.resultId === undefined, "普通小表情不能指定动画结果"),
});

// SnowLuma 2.4.2 parses JSON-array strings before auto_escape is checked.
// Preserve these as an explicit text segment, with no nested segment parsing.
export function literalMessage(value: string) {
  const trimmed = value.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      if (Array.isArray(JSON.parse(trimmed))) return [{ type: "text", data: { text: value } }];
    } catch {
      // Not JSON. The native auto_escape switch covers ordinary CQ-like text.
    }
  }
  return value;
}

const literal = plainText.regex(/\S/);
const media = z.strictObject({
  type: z.enum(["image", "record", "video"]),
  data: z.strictObject({ file: fileRef }),
});
export function body(inGroup: boolean, withMedia = false) {
  const segment = withMedia
    ? z.discriminatedUnion("type", [text, reply, face, at, media])
    : inGroup
      ? z.discriminatedUnion("type", [text, reply, face, at])
      : z.discriminatedUnion("type", [text, reply, face]);
  const segments = z
    .array(segment)
    .min(1)
    .max(64)
    .refine(
      (items) => items.every((item, i) => item.type !== "reply" || i === 0),
      "reply 只能出现一次且须在首段",
    )
    .refine(
      (items) =>
        items.some((item) => item.type !== "reply" && (item.type !== "text" || !!item.data.text.trim())),
      "需要非空正文",
    )
    .refine(
      (items) =>
        items.reduce((n, item) => n + (item.type === "text" ? item.data.text.length : 0), 0) <= 12_000,
      "合计文字过长",
    )
    .refine((items) => items.filter((item) => item.type === "at").length <= 3, "一次最多提及 3 名成员");
  return {
    message: z
      .union([literal, segments])
      .describe(
        "字符串按字面发送，或传 1–64 个原生段。文字合计最多 12000 字符，可用 text、face 和开头的 reply。" +
          (inGroup ? "群聊另可 at 最多 3 名具体成员。" : "私聊不支持 at。") +
          (withMedia
            ? "图片用 image。语音 record 或视频 video 单独发送。媒体仅接受 upload:// 或 base64://。"
            : ""),
      ),
  };
}

// A raw string inside a node could be parsed as CQ. Only explicit text/face segments go on the wire.
const nodeContent = z.union([
  literal.transform((value) => [{ type: "text" as const, data: { text: value } }]),
  z
    .array(z.discriminatedUnion("type", [text, face]))
    .min(1)
    .max(16)
    .refine(
      (parts) => parts.some((part) => part.type === "face" || !!part.data.text.trim()),
      "节点正文不能为空",
    ),
]);
const node = z.strictObject({
  type: z.literal("node"),
  data: z.strictObject({
    content: nodeContent.describe("字面文字，或 1–16 个 text、face 段。作者由 imdot 固定为当前账号"),
  }),
});
export const forward = {
  messages: z
    .array(node)
    .min(1)
    .max(20)
    .refine((nodes) => {
      const parts = nodes.flatMap((item) => item.data.content);
      return (
        parts.length <= 64 &&
        parts.reduce((n, item) => n + (item.type === "text" ? item.data.text.length : 0), 0) <= 12_000
      );
    }, "合并转发最多 64 段、12000 字符")
    .describe("1–20 个 node，合计最多 64 段、12000 字符。仅填写 data.content，不可指定作者或嵌套转发"),
};

export function asSelf(nodes: unknown[], user_id: number) {
  // Only called on validated nodes. A model cannot impersonate another author.
  return (nodes as z.output<typeof node>[]).map(({ data: { content } }) => ({
    type: "node",
    data: { user_id, nickname: String(user_id), content },
  }));
}

// 2.4.2 interprets a negative message_id in get_forward_msg as a resource
// string. Resolve it from a separately authorized, matching get_msg instead.
export function forwardResource(value: unknown, expected: number, account?: number) {
  const response = z
    .object({ message_id: messageId, self_id: qqId.optional(), message: z.array(z.unknown()) })
    .safeParse(value);
  if (
    !response.success ||
    response.data.message_id !== expected ||
    (response.data.self_id !== undefined && response.data.self_id !== account)
  )
    return;
  const forward = z.object({
    type: z.literal("forward"),
    data: z.object({ id: z.unknown(), res_id: z.unknown(), forward_id: z.unknown() }).partial(),
  });
  for (const part of response.data.message) {
    const parsed = forward.safeParse(part);
    if (!parsed.success) continue;
    const { id, res_id, forward_id } = parsed.data.data;
    for (const candidate of [id, res_id, forward_id]) {
      const valid = resourceId.safeParse(candidate);
      if (valid.success) return valid.data;
    }
  }
}
