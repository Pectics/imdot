import type { Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Config, NotificationPlatform } from "../config.js";
import { invalid } from "../errors.js";
import { qqChannels } from "../snowluma/notifications.js";
import { telegramChannels } from "../telegram/notifications.js";
import { duration } from "./policy.js";

export const getSettings = "imdot_get_notification_settings";
export const setSettings = "imdot_set_notification_settings";
const channels = [...qqChannels, ...telegramChannels];
type Variant = z.output<(typeof channels)[number]["address"]>;
export type Address = {
  [P in NotificationPlatform]: { platform: P; target: Extract<Variant, { platform: P }>["target"] };
}[NotificationPlatform];
export type Change = z.output<(typeof channels)[number]["change" | "restore"]>;

const query = z.strictObject({ platform: z.string().optional() });
const call = z.object({ name: z.enum([getSettings, setSettings]), arguments: z.unknown() });
const schema = (s: z.ZodType) => {
  const { $schema, ...value } = z.toJSONSchema(s, { io: "input" });
  return value;
};

export function parseSettings(platforms: NotificationPlatform[], params: unknown) {
  const parsed = call.safeParse(params);
  if (!parsed.success) return invalid("未知的通知工具。");
  const { name, arguments: args } = parsed.data;
  if (name === getSettings) {
    const list = query.safeParse(args === undefined ? {} : args);
    if (list.success) {
      const one = list.data.platform;
      if (one === undefined) return { list: platforms };
      const platform = platforms.find((p) => p === one);
      if (!platform) return invalid("该平台未开启自主通知。");
      return { list: [platform] };
    }
  }
  for (const variant of channels) {
    if (!platforms.includes(variant.address.shape.platform.value)) continue;
    if (name === getSettings) {
      const address = variant.address.safeParse(args);
      if (address.success) return { address: address.data };
    } else {
      const change = variant.change.safeParse(args);
      if (change.success) return { change: change.data };
      const restore = variant.restore.safeParse(args);
      if (restore.success) return { change: restore.data };
    }
  }
  return invalid(
    name === getSettings
      ? "请检查 platform 和单个会话 target，也可以传空对象查看全部特殊设置。"
      : "请检查已启用的 platform、单个 target 和 mode。私聊不支持 mentions_only。duration 为正整数秒或 null，normal 不传时长。",
  );
}

export function notificationTools(config: Config): Tool[] {
  const platforms = config.notifications?.platforms;
  if (!platforms) return [];
  const active = channels.filter((c) => platforms.includes(c.address.shape.platform.value));
  // Keep named properties at the root for MCP clients. The branches are the
  // same strict object schemas used by the daemon, including per-target modes.
  const platform = z.enum(platforms);
  const target = { type: "object", anyOf: active.map((c) => schema(c.address.shape.target)) };
  const scope = "仅管理 imdot.notification 的会话偏好，全部订阅共享。所有者强制邮件和平台事件各自独立。";
  const references = [
    platforms.includes("snowluma") ? "QQ 的 target 只传 group_id 或 user_id。" : "",
    platforms.includes("telegram") ? "Telegram 传 chat_id，可加 message_thread_id 指定话题。" : "",
  ].join("");
  return [true, false].map((read) => ({
    name: read ? getSettings : setSettings,
    title: read ? "查看 Dot 通知偏好" : "设置单个会话免打扰",
    description:
      (read
        ? "空参数列出默认行为与特殊设置，可按 platform 或 platform 和 target 查询。mandatory 只说明强制通知覆盖程度。"
        : "每次修改一个会话。normal 删除设置并恢复默认或继承上级，muted 完全静音，mentions_only 仅提醒群内直接提及。duration 省略为 24 小时，null 永久。") +
      references +
      scope,
    inputSchema: {
      type: "object",
      properties: {
        platform: schema(platform),
        target,
        ...(!read && {
          mode: { type: "string", enum: ["normal", "mentions_only", "muted"] },
          duration: schema(duration),
        }),
      },
      required: read ? [] : ["platform", "target", "mode"],
      additionalProperties: false,
      anyOf: read
        ? [schema(query.extend({ platform: platform.optional() })), ...active.map((c) => schema(c.address))]
        : active.flatMap((c) => [schema(c.restore), schema(c.change)]),
    } as Tool["inputSchema"],
    annotations: { readOnlyHint: read, destructiveHint: false, openWorldHint: false, idempotentHint: read },
  }));
}
