import { webhookBodyLimit } from "../events/webhook.js";
import type { DigestView } from "./digest.js";
import type { NotificationData, NotificationItem } from "./event.js";

type Item = DigestView["groups"][number]["chats"][number]["items"][number];

// Project public fields explicitly. Preview lookup IDs, signed URLs, raw
// packets and the daemon's grouping keys belong only to the live batch.
export function render(view: DigestView): NotificationData {
  const items: [Item, NotificationItem][] = [];
  const data: NotificationData = {
    summary: view.summary,
    total: view.total,
    urgent: view.urgent,
    folded: view.folded,
    time_zone: view.timeZone,
    groups: view.groups.map(({ platform, total, chats }) => ({
      platform,
      total,
      chats: chats.map((chat) => ({
        target: chat.target,
        title: chat.title,
        name: chat.items.findLast((item) => item.chatName)?.chatName,
        total: chat.total,
        urgent: chat.urgent,
        items: chat.items.map((item) => {
          const entry: NotificationItem = {
            source_event: item.sourceEvent,
            timestamp: item.timestamp,
            local_time: [item.date, item.time, item.zone].join(" "),
            message_id: item.messageId,
            update_id: item.updateId,
            sender_id: item.senderId,
            sender_chat_id: item.senderChatId,
            sender_name: item.senderName,
            content_types: item.contentTypes,
            direct_messages_topic_id: item.directTopicId,
            notice: item.notice,
            reply_to_message_id: item.replyTo,
            urgent: item.urgent,
            mentioned: !!item.mentioned,
            reference: item.reference,
            preview: item.preview,
          };
          items.push([item, entry]);
          return entry;
        }),
      })),
    })),
  };

  // Reserve space for the MCP envelope. Preserve actionable IDs and text
  // before optional cards and JPEGs, counting actual UTF-8 and Base64 bytes.
  let remaining = webhookBodyLimit - 1024 - Buffer.byteLength(JSON.stringify(data));
  for (const [{ forward }, entry] of items) {
    if (!forward || !(forward.title || forward.count || forward.lines.length)) continue;
    const { title, count, lines } = forward;
    const card = { title, count, lines };
    const size = Buffer.byteLength(JSON.stringify({ forward: card }));
    if (size <= remaining) {
      entry.forward = card;
      remaining -= size;
    }
  }
  for (const [{ thumbnails }, entry] of items) {
    for (const image of thumbnails) {
      if (!image) continue;
      const thumbnail = {
        type: image.type,
        mime_type: "image/jpeg" as const,
        base64: image.content.toString("base64"),
      };
      const size = Buffer.byteLength(JSON.stringify({ thumbnails: [thumbnail] }));
      if (size <= remaining) {
        (entry.thumbnails ??= []).push(thumbnail);
        remaining -= size;
      }
    }
  }
  return data;
}
