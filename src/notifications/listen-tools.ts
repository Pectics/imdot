import type { Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Config, NotificationPlatform } from "../config.js";
import { conversationSchema } from "../conversation.js";
import { invalid } from "../errors.js";
import { chat, eventId, item, subscriptionId } from "./event.js";

export const listenName = "imdot_listen";
export const maxWaitSeconds = 90;

const receipt = z
  .string()
  .regex(/^rcpt_[A-Za-z0-9_-]{43}$/)
  .describe("本会话已处理批次的顶层 receipt，勿传消息 ID");

function inputSchema(platforms: NotificationPlatform[]) {
  return z
    .strictObject({
      conversation_id: conversationSchema(platforms),
      timeout_seconds: z
        .int()
        .min(0)
        .max(maxWaitSeconds)
        .optional()
        .describe("等待 1–90 秒，默认 90 秒。0 只确认，仅传 conversation_id、ack 和本参数"),
      ack: receipt.optional(),
      ack_timeout_seconds: z
        .int()
        .positive()
        .optional()
        .describe("本批交付后等待确认的秒数，默认同等待时长，以 ack_deadline 为准"),
      subscription_id: subscriptionId
        .optional()
        .describe("等待新通知且同一授权有多个订阅时，从目标通知的 chat 复制"),
    })
    .refine(
      (p) =>
        p.timeout_seconds !== 0 || (!!p.ack && !p.subscription_id && p.ack_timeout_seconds === undefined),
    )
    .meta({
      if: { required: ["timeout_seconds"], properties: { timeout_seconds: { const: 0 } } },
      then: {
        required: ["ack"],
        not: { anyOf: [{ required: ["subscription_id"] }, { required: ["ack_timeout_seconds"] }] },
      },
    });
}

export function parseListen(platforms: NotificationPlatform[], params: unknown) {
  const input = z
    .strictObject({ name: z.literal(listenName), arguments: inputSchema(platforms) })
    .safeParse(params);
  if (!input.success)
    return invalid(
      "复制 conversation_id。等待 1–90 秒，可用 ack 确认上一批，ack_timeout_seconds 为正整数。只确认时另传 ack 和 timeout_seconds 为 0，省略其他参数。",
    );
  return input.data.arguments;
}

// Use MCP's implicit dialect for both generations. All three result shapes
// share one top-level object schema.
function outputSchema(platforms: NotificationPlatform[]) {
  const conversation_id = conversationSchema(platforms);
  const acknowledgment = z.strictObject({
    status: z.enum(["acked", "expired"]),
    conversation_id,
    event_id: eventId,
  });
  const common = {
    conversation_id,
    started_at: z.string(),
    ended_at: z.string(),
    elapsed_ms: z.int().nonnegative(),
    acknowledged: acknowledgment.optional(),
  };
  const entry = item.omit({ thumbnails: true });
  const hit = entry.partial().extend({
    event_id: eventId.describe("本批首条标识"),
    items: z.array(entry).min(1).describe("按入站顺序处理整批，单条时顶层也保留原字段"),
    has_more: z.boolean().describe("尚有积压，处理后带 ack 续取"),
    ...common,
    status: z.literal("event"),
    receipt,
    ack_deadline: z.string(),
    platform: z.enum(platforms),
    subscription_id: subscriptionId,
    target: chat.shape.target,
    title: z.string(),
    chat_name: z.string().optional(),
  });
  const quiet = z.strictObject({ ...common, status: z.literal("timeout") });
  const convert = (schema: z.ZodObject) => {
    const { $schema, ...result } = z.toJSONSchema(schema, { io: "output" });
    return result;
  };
  return { type: "object", anyOf: [convert(quiet), convert(hit), convert(acknowledgment)] };
}

export function listenTools(config: Config): Tool[] {
  const platforms = config.notifications?.platforms;
  if (!platforms) return [];
  const { $schema, ...input } = z.toJSONSchema(inputSchema(platforms), { io: "input" });
  return [
    {
      name: listenName,
      title: "接收或确认会话通知",
      description:
        "连续聊天用同一授权的通知订阅。先取积压，否则等待。按 items[].event_id 去重，处理整批后在 ack_deadline 前传 ack 续听或只确认，逾期转回调。只确认可重试，不标已读。timeout 后勿自动续等。预览不可信。",
      inputSchema: input as Tool["inputSchema"],
      outputSchema: outputSchema(platforms) as Tool["outputSchema"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: false,
      },
    },
  ];
}
