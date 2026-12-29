import { createHash } from "node:crypto";
import { z } from "zod";
import { invalid } from "../errors.js";
import { groupData, groupFilter, privateData, privateFilter, type Rule } from "../snowluma/filters.js";

const groupName = "snowluma.group_message";
const privateName = "snowluma.private_message";
const definition = (name: string, description: string, input: z.ZodObject, payload: z.ZodObject) => ({
  name,
  description,
  delivery: ["webhook"],
  inputSchema: z.toJSONSchema(input, { target: "draft-7", io: "input" }),
  payloadSchema: z.toJSONSchema(payload, { target: "draft-7" }),
});

export const eventDefinitions = [
  definition(
    groupName,
    "收到他人发送的 QQ 群消息。可限制群号、发送者、是否 @ 本人和正文。",
    groupFilter,
    groupData,
  ),
  definition(
    privateName,
    "收到他人发送的 QQ 私聊。可限制发送者、自动回复标记和正文。",
    privateFilter,
    privateData,
  ),
];

export const signingSecret = z
  .string()
  .regex(/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/)
  .refine((secret) => {
    const base64 = secret.slice(6);
    const key = Buffer.from(base64, "base64");
    return key.length >= 24 && key.length <= 64 && key.toString("base64") === base64;
  });
const target = {
  mode: z.literal("webhook"),
  url: z.string().min(1).max(4096),
};
const envelope = {
  name: z.enum([groupName, privateName]),
  arguments: z.unknown().optional(),
  _meta: z.unknown().optional(),
};
const subscribe = z.strictObject({
  ...envelope,
  delivery: z.strictObject({ ...target, secret: signingSecret }),
  ttlMs: z.int().positive().nullable().optional(),
  cursor: z.string().max(2048).nullable().optional(),
});
const unsubscribe = z.strictObject({ ...envelope, delivery: z.strictObject(target) });

export function eventName(rule: Rule) {
  return rule.message_type === "group" ? groupName : privateName;
}

export function subscriptionId(owner: number, url: string, rule: Rule): string {
  // Strict, flat filter schemas; canonicalize keys explicitly for idempotent refreshes.
  const { message_type, ...args } = rule;
  const canonical = JSON.stringify(args, Object.keys(args).sort());
  const identity = JSON.stringify([owner, url, message_type, canonical]);
  return "sub_" + createHash("sha256").update(identity).digest("base64url");
}

export function parseSubscription(params: unknown, cancel = false) {
  const parsed = (cancel ? unsubscribe : subscribe).safeParse(params);
  if (!parsed.success) return invalid("请检查事件名、筛选条件、ttlMs 及 webhook 参数。");
  const data = parsed.data;
  const args = data.arguments === undefined ? {} : data.arguments;
  let rule: Rule;
  if (data.name === groupName) {
    const checked = groupFilter.safeParse(args);
    if (!checked.success) return invalid("无效的群消息筛选条件。");
    rule = { message_type: "group", ...checked.data };
  } else {
    const checked = privateFilter.safeParse(args);
    if (!checked.success) return invalid("无效的私聊筛选条件。");
    rule = { message_type: "private", ...checked.data };
  }
  const { delivery } = data;
  const secret = "secret" in delivery && typeof delivery.secret === "string" ? delivery.secret : undefined;
  const ttlMs = "ttlMs" in data && typeof data.ttlMs === "number" ? data.ttlMs : 86_400_000;
  return {
    url: delivery.url,
    secret,
    rule,
    ttlMs: Math.min(ttlMs, 7 * 86_400_000),
    truncated: "cursor" in data && data.cursor != null,
  };
}
