import { z } from "zod";
import type { NotificationPlatform } from "./config.js";
import type { Address } from "./notifications/tools.js";

// IDs are routing keys, never credentials. Never round a native string through
// Number. Today's adapters use canonical decimal strings (including Telegram's
// minus sign), so separators and percent escapes have no alternate spellings.
const positive = "[1-9][0-9]{0,63}";
const formats: Record<NotificationPlatform, string> = {
  snowluma: `snowluma:(?:dm|group):${positive}`,
  telegram: `telegram:(?:dm:|group:-)${positive}(?::thread:${positive})?(?::direct:${positive})?`,
};

export function conversationSchema(platforms: NotificationPlatform[]) {
  return z
    .string()
    .regex(new RegExp(`^(?:${platforms.map((p) => formats[p]).join("|")})$`))
    .describe("原样复制通知或会话查询返回的 conversation_id，保留负号及话题后缀");
}

const decimal = new RegExp("^" + positive + "$");

export function nativeId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
  if (typeof value === "string" && decimal.test(value)) return value;
}

export function qqConversation(kind: "dm" | "group", value: unknown) {
  const id = nativeId(value);
  if (id) return "snowluma:" + kind + ":" + id;
}

export function telegramConversation(value: unknown, thread?: number, direct?: number) {
  if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== "string") return;
  const group = value.startsWith("-");
  if (!nativeId(group ? value.slice(1) : value)) return;
  return (
    "telegram:" +
    (group ? "group:" : "dm:") +
    value +
    (thread === undefined ? "" : ":thread:" + thread) +
    (direct === undefined ? "" : ":direct:" + direct)
  );
}

// Notification targets have already passed the native adapter's ID checks.
export function conversationId(target: Address["target"], direct?: number) {
  if ("chat_id" in target) return telegramConversation(target.chat_id, target.message_thread_id, direct)!;
  if ("group_id" in target) return qqConversation("group", target.group_id)!;
  return qqConversation("dm", target.user_id)!;
}
