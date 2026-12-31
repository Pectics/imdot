import { createHash } from "node:crypto";
import { z } from "zod";
import { invalid, PublicError } from "../errors.js";
import { parseTelegramRule, telegramEventDefinitions, type TelegramRule } from "../telegram/events.js";
import {
  groupData,
  groupFilter,
  noticeDefinitions,
  privateData,
  privateFilter,
  type Rule,
} from "../snowluma/filters.js";
import { notificationFilter, notificationName, notificationRule } from "../notifications/event.js";
import { eventDefinition } from "./definition.js";
import { SubscriptionError } from "./diagnostics.js";

const groupName = "snowluma.group_message";
const privateName = "snowluma.private_message";

export const eventDefinitions = [
  eventDefinition(
    groupName,
    "收到他人发送的 QQ 群消息。可限制群号、发送者、是否 @ 本人和正文。",
    groupFilter,
    groupData,
  ),
  eventDefinition(
    privateName,
    "收到他人发送的 QQ 私聊。可限制发送者、自动回复标记和正文。",
    privateFilter,
    privateData,
  ),
  ...noticeDefinitions.map(({ name, description, filter, data }) =>
    eventDefinition(name, description, filter, data),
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
  name: z.enum([
    notificationName,
    groupName,
    privateName,
    ...noticeDefinitions.map((d) => d.name),
    ...telegramEventDefinitions.map((d) => d.name),
  ]),
  arguments: z.unknown().optional(),
  _meta: z.unknown().optional(),
};
const subscribe = z.strictObject({
  ...envelope,
  delivery: z.strictObject({ ...target, secret: signingSecret }),
  ttlMs: z.int().positive().nullable().optional(),
  cursor: z.string().max(2048).nullable().optional(),
  // This adapter has no replay log. A cursor still reports a gap; maxAgeMs
  // bounds replay only and must not become part of the subscription identity.
  maxAgeMs: z.int().nonnegative().optional(),
});
// The Events SDK sends just the callback URL on cancellation. Keep accepting
// the earlier explicit webhook mode, without accepting a new secret or mode.
const unsubscribe = z.strictObject({
  ...envelope,
  delivery: z.strictObject({ url: target.url, mode: target.mode.optional() }),
});

export type SubscriptionRule = Rule | TelegramRule | z.output<typeof notificationRule>;
export function eventName(rule: SubscriptionRule) {
  if ("notification" in rule) return notificationName;
  if ("telegram" in rule) return "telegram." + rule.telegram;
  if ("message_type" in rule) return rule.message_type === "group" ? groupName : privateName;
  return noticeDefinitions.find((d) => d.tag.notice_type === rule.notice_type)!.name;
}

export function subscriptionId(owner: number | string, url: string, rule: SubscriptionRule): string {
  // 保留已有消息订阅的命名空间与参数编码，旧订阅文件可直接加载和续期。
  const kind = "message_type" in rule ? rule.message_type : eventName(rule);
  const canonical = JSON.stringify(
    rule,
    Object.keys(rule)
      .filter((k) => k !== "message_type")
      .sort(),
  );
  const identity = JSON.stringify([owner, url, kind, canonical]);
  return "sub_" + createHash("sha256").update(identity).digest("base64url");
}

export function parseSubscription(params: unknown, cancel = false) {
  const parsed = (cancel ? unsubscribe : subscribe).safeParse(params);
  if (!parsed.success) {
    // Use only fixed categories. Zod paths, unknown keys and issue text can contain caller input.
    const [field, part] = parsed.error.issues[0]?.path ?? [];
    const category =
      field === "name"
        ? "invalid_name"
        : field === "delivery"
          ? part === "secret"
            ? "invalid_secret"
            : "invalid_delivery"
          : "invalid_options";
    throw new SubscriptionError(category, "请检查事件名、筛选条件、ttlMs 及 webhook 参数。", -32602);
  }
  const data = parsed.data;
  let rule: SubscriptionRule;
  try {
    rule = parseFilter(data.name, data.arguments);
  } catch (error) {
    if (error instanceof PublicError && error.code === -32602)
      throw new SubscriptionError("invalid_filter", error.message, error.code);
    throw error;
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

export function parseFilter(name: string, args: unknown = {}) {
  let rule: SubscriptionRule;
  if (name === notificationName) {
    if (!notificationFilter.safeParse(args).success) return invalid("通知中心订阅请传空对象。");
    rule = { notification: true };
  } else if (name.startsWith("telegram.")) {
    rule = parseTelegramRule(name, args);
  } else if (name === groupName) {
    const checked = groupFilter.safeParse(args);
    if (!checked.success) return invalid("无效的群消息筛选条件。");
    rule = { message_type: "group", ...checked.data };
  } else if (name === privateName) {
    const checked = privateFilter.safeParse(args);
    if (!checked.success) return invalid("无效的私聊筛选条件。");
    rule = { message_type: "private", ...checked.data };
  } else {
    const notice = noticeDefinitions.find((d) => d.name === name);
    if (!notice) return invalid("无效的事件名称。");
    const checked = notice.filter.safeParse(args);
    if (!checked.success) return invalid("无效的 QQ 通知筛选条件。");
    rule = notice.rule.parse({ ...notice.tag, ...checked.data });
  }
  return rule;
}
