import { z } from "zod";
import type { Config } from "./config.js";
import { PublicError } from "./errors.js";
import { eventName, parseFilter } from "./events/protocol.js";
import { matchesEvent } from "./events/routing.js";
import { readJson } from "./ipc.js";
import { decodeEvent } from "./snowluma/messages.js";
import { decodeUpdate } from "./telegram/events.js";

const sample = z.strictObject({
  event: z.record(z.string(), z.unknown()),
  subscription: z.strictObject({ name: z.string(), arguments: z.unknown().optional() }).optional(),
});

export function evaluate(config: Config, input: unknown) {
  const parsed = sample.safeParse(input);
  if (!parsed.success)
    throw new PublicError(
      "样例需要 event 原生事件对象，可附加 subscription 的 name 和 arguments。请勿提供凭据。",
    );
  const { event, subscription } = parsed.data;
  const rule = subscription && parseFilter(subscription.name, subscription.arguments);
  const telegram = "update_id" in event;
  if (telegram === "post_type" in event)
    throw new PublicError("无法识别平台，请提供一条 SnowLuma 事件或 Telegram Update。");
  const platform = telegram ? "telegram" : "snowluma";
  if (telegram && !config.telegram?.polling)
    throw new PublicError("试算 Telegram 更新需要启用 telegram.polling。");
  if (!telegram && !config.snowluma?.selfId) throw new PublicError("试算 QQ 事件需要配置 snowluma.selfId。");
  const decoded = telegram
    ? decodeUpdate(event, config.telegram!.botId)
    : decodeEvent(event, config.snowluma!.selfId!);
  if (!decoded)
    return {
      platform,
      ignored: true,
      reason: "未识别的事件、字段无效、账号不符或自身操作。私聊撤回须先提供对应入站消息。",
    };
  const name =
    "telegram" in decoded
      ? "telegram." + decoded.telegram
      : "text" in decoded
        ? eventName({ message_type: "group_id" in decoded.data ? "group" : "private" })
        : eventName(decoded.data);
  const matchedRules =
    config.mandatory?.rules.flatMap((r, i) => (matchesEvent(r, decoded) ? [i + 1] : [])) ?? [];
  const enabled = !!config[platform]?.events;
  return {
    platform,
    name,
    mandatory: { matchedRules, wouldSend: matchedRules.length > 0 },
    events: { enabled, ...(rule && { wouldMatch: matchesEvent(rule, decoded) }) },
  };
}

export async function matchSamples(config: Config) {
  if (process.stdin.isTTY)
    throw new PublicError(
      "请通过 stdin 提供样例，例如 pnpm run match -c examples/notifications.json < examples/qq-event.json。",
    );
  const input = await readJson(process.stdin, 4 * 1024 * 1024);
  const items = Array.isArray(input) ? input : [input];
  if (!items.length || items.length > 100) throw new PublicError("一次请提供 1 至 100 条样例。");
  const results = items.map((item) => evaluate(config, item));
  console.log(JSON.stringify(Array.isArray(input) ? results : results[0], null, 2));
}
