import { createHash } from "node:crypto";
import { webhookBodyLimit } from "../events/webhook.js";
import { notificationName, type NotificationData } from "./event.js";

export const debounceMs = 100;
export const previewTimeoutMs = 2500;

export type DeliveryId = { eventId: string; timestamp: string };
export type Prepare = (signal: AbortSignal, deadline: number) => Promise<NotificationData>;
export type NotificationPart = DeliveryId & {
  prepare: Prepare;
  // A fallback is settled only by a terminal HTTP result for its own part.
  settle?: () => void;
  release?: () => void;
};

type Group = NotificationData["groups"][number];
type Chat = Group["chats"][number];

export function envelope(id: DeliveryId, data: NotificationData) {
  return JSON.stringify({
    eventId: id.eventId,
    name: notificationName,
    timestamp: id.timestamp,
    data,
    cursor: null,
  });
}

// Both webhook and listen use the largest prefix whose actual UTF-8 payload
// fits. Exponential search avoids repeatedly encoding an unbounded backlog.
export function fitPrefix<T>(length: number, build: (count: number) => T, bytes: (value: T) => number) {
  let count = 0;
  let value: T | undefined;
  let high = length;
  let next = 1;
  while (count < high) {
    const candidate = build(next);
    if (bytes(candidate) <= webhookBodyLimit) {
      count = next;
      value = candidate;
    } else {
      high = next - 1;
    }
    next = high === length ? Math.min(high, next * 2) : Math.ceil((high + count) / 2);
  }
  if (value === undefined) throw new Error("A single notification exceeds the wire limit.");
  return { count, value };
}

function combine(data: NotificationData[], count: number) {
  if (count === 1) return data[0]!;
  const groups = new Map<string, Group>();
  const chats = new Map<string, Chat>();
  let urgent = 0;
  for (let i = 0; i < count; i++) {
    const source = data[i]!.groups[0]!;
    const original = source.chats[0]!;
    let group = groups.get(source.platform);
    if (!group) {
      group = { platform: source.platform, total: 0, chats: [] };
      groups.set(source.platform, group);
    }
    let chat = chats.get(original.conversation_id);
    if (!chat) {
      chat = { ...original, total: 0, urgent: 0, items: [] };
      group.chats.push(chat);
      chats.set(original.conversation_id, chat);
    }
    group.total++;
    chat.total++;
    chat.urgent += original.urgent;
    urgent += original.urgent;
    chat.name ??= original.name;
    chat.items.push(original.items[0]!);
  }
  return {
    summary: count + " 条通知" + (urgent ? " · " + urgent + " 条优先" : ""),
    total: count,
    urgent,
    folded: 0,
    time_zone: data[0]!.time_zone,
    groups: [...groups.values()],
  };
}

// Keep the legacy ID for single arrivals. A different grouping after a crash
// must never reuse a webhook ID for a different set of items.
function batchId(parts: NotificationPart[], start: number, count: number) {
  if (count === 1) return parts[start]!.eventId;
  const hash = createHash("sha256");
  for (let i = start; i < start + count; i++) hash.update(parts[i]!.eventId);
  const hex = hash.digest("hex");
  return (
    "evt_" +
    [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-")
  );
}

// Limit simultaneous preview lookups, never the number of messages per POST.
// Preparing in chunks bounds transient media, even for a large recovery.
export function packetReader(parts: NotificationPart[]) {
  const data: NotificationData[] = [];
  let lowerBound = 0;
  let start = 0;
  let next = 0;
  let deadline: number | undefined;
  return async (signal: AbortSignal) => {
    // Share the existing optional enrichment budget across this window.
    // A slow name lookup must not add another 2.5 s for each set of items.
    const end = (deadline ??= performance.now() + previewTimeoutMs);
    while (next < parts.length && lowerBound <= webhookBodyLimit) {
      signal.throwIfAborted();
      const prepared = await Promise.all(parts.slice(next, next + 4).map((p) => p.prepare(signal, end)));
      for (const item of prepared) {
        data.push(item);
        lowerBound += Buffer.byteLength(JSON.stringify(item.groups[0]!.chats[0]!.items[0]));
      }
      next += prepared.length;
    }
    const timestamp = parts[start]!.timestamp;
    const { count, value } = fitPrefix(
      data.length,
      (n) => {
        const eventId = batchId(parts, start, n);
        return { eventId, body: envelope({ eventId, timestamp }, combine(data, n)) };
      },
      ({ body }) => Buffer.byteLength(body),
    );

    start += count;
    data.splice(0, count);
    lowerBound = data.reduce(
      (sum, d) => sum + Buffer.byteLength(JSON.stringify(d.groups[0]!.chats[0]!.items[0])),
      0,
    );
    return { ...value, count };
  };
}
