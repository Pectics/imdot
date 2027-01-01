import { conversationId } from "../conversation.js";
import { webhookBodyLimit } from "../events/webhook.js";
import type { TelegramMedia } from "../telegram/notifications.js";
import type { QQMedia } from "../snowluma/media.js";
import type { ForwardPreview } from "../snowluma/preview.js";
import type { NotificationData, NotificationItem } from "./event.js";
import type { Address } from "./tools.js";
import { excerpt, line } from "./display.js";

export type Card = {
  eventId: string;
  subscriptionId?: string;
  platform: "snowluma" | "telegram";
  target: Address["target"];
  sourceEvent: string;
  senderId?: number;
  senderChatId?: number;
  replyTo?: number;
  updateId?: number;
  title: string;
  chatName?: string;
  senderName?: string;
  contentTypes?: string[];
  directTopicId?: number;
  notice?: NotificationItem["notice"];
  timestamp: string;
  timeZone: string;
  localTime: string;
  messageId?: number;
  media?: (QQMedia | TelegramMedia)[];
  forward?: ForwardPreview;
  urgent: boolean;
  mentioned?: boolean;
  reference: string;
  preview?: string;
};

export type PreviewImage = { type: "image" | "video"; content: Buffer };

// Keep the subscribed wire shape. Every envelope describes exactly one arrival.
// Project public fields explicitly so lookup IDs and signed URLs stay local.
export function render(card: Card, images: PreviewImage[] = []): NotificationData {
  const urgent = Number(card.urgent);
  const item: NotificationItem = {
    event_id: card.eventId,
    source_event: card.sourceEvent,
    timestamp: card.timestamp,
    local_time: card.localTime,
    message_id: card.messageId,
    update_id: card.updateId,
    sender_id: card.senderId,
    sender_chat_id: card.senderChatId,
    sender_name: excerpt(card.senderName, 32),
    content_types: card.contentTypes,
    direct_messages_topic_id: card.directTopicId,
    notice: card.notice,
    reply_to_message_id: card.replyTo,
    urgent: card.urgent,
    mentioned: !!card.mentioned,
    reference: line(card.reference, 512),
    preview: excerpt(card.preview, 50),
  };
  const chat = {
    subscription_id: card.subscriptionId,
    conversation_id: conversationId(card.target, card.directTopicId),
    target: card.target,
    title: line(card.title, 256),
    name: excerpt(card.chatName, 40),
    total: 1,
    urgent,
    items: [item],
  };
  const data: NotificationData = {
    summary: card.urgent ? "1 条通知 · 1 条优先" : "1 条通知",
    total: 1,
    urgent,
    folded: 0,
    time_zone: card.timeZone,
    groups: [{ platform: card.platform, total: 1, chats: [chat] }],
  };

  // Reserve room for the MCP envelope. Keep the message and its ID even if
  // optional forward previews or JPEGs would exceed the request limit.
  let remaining = webhookBodyLimit - 1024 - Buffer.byteLength(JSON.stringify(data));
  const forward = card.forward;
  if (forward && (forward.title || forward.count || forward.lines.length)) {
    const { title, count, lines } = forward;
    const size = Buffer.byteLength(JSON.stringify({ forward: { title, count, lines } }));
    if (size <= remaining) {
      item.forward = { title, count, lines };
      remaining -= size;
    }
  }
  for (const image of images) {
    if (!image) continue;
    const thumbnail = {
      type: image.type,
      mime_type: "image/jpeg" as const,
      base64: image.content.toString("base64"),
    };
    const size = Buffer.byteLength(JSON.stringify({ thumbnails: [thumbnail] }));
    if (size <= remaining) {
      (item.thumbnails ??= []).push(thumbnail);
      remaining -= size;
    }
  }
  return data;
}
