import type { TelegramMedia } from "../telegram/notifications.js";
import type { QQMedia } from "../snowluma/media.js";
import type { ForwardPreview } from "../snowluma/preview.js";
import type { NotificationItem } from "./event.js";
import type { Address } from "./tools.js";
import { defaultTimeZone, digestTime, excerpt, line } from "./display.js";

export type Card = {
  platform: "snowluma" | "telegram";
  key: string;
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
  sequence?: number;
  messageId?: number;
  media?: (QQMedia | TelegramMedia)[];
  forward?: ForwardPreview;
  urgent: boolean;
  mentioned?: boolean;
  reference: string;
  preview?: string;
};

type Clock = {
  now(): number;
  setTimeout(run: () => void, ms: number): NodeJS.Timeout | number;
  clearTimeout(timer: NodeJS.Timeout | number): void;
};
const systemClock: Clock = {
  now: () => performance.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};

export const digestCapacity = 128;
const displayLimit = 12;
const keyLimit = 256;
const refillMs = 30_000;
type Item = Omit<Card, "platform" | "key" | "title" | "target"> & { arrival: number };
type Conversation = Pick<Card, "platform" | "key" | "title" | "target"> & {
  total: number;
  urgent: number;
  mentions: number;
  items: Item[];
};

class Batch {
  private arrival = 0;
  total = 0;
  urgent = 0;
  first = Infinity;
  last = 0;
  private readonly totals = { snowluma: 0, telegram: 0 };
  private readonly ordinary = new Map<string, Conversation>();
  private readonly priority = new Map<string, Conversation>();

  get size() {
    return this.ordinary.size + this.priority.size;
  }

  get keys() {
    return [...this.priority.values(), ...this.ordinary.values()].map((chat) => chat.key);
  }

  add(card: Card, now: number) {
    this.total++;
    this.totals[card.platform]++;
    if (card.urgent) this.urgent++;
    this.first = Math.min(this.first, now);
    this.last = now;

    // 超长键只计数，截断键会把不同会话合并。
    if (card.key.length > keyLimit) return;
    // 按原始 UTF-16 复制，既不改写键，也不持有切片背后的大字符串。
    const key = Buffer.from(card.key, "utf16le").toString("utf16le");
    const id = card.platform + ":" + key;
    let chat = this.priority.get(id) ?? this.ordinary.get(id);
    if (!chat) {
      if (this.size >= digestCapacity) {
        if (!this.ordinary.size && !card.urgent) return;
        const victims = this.ordinary.size ? this.ordinary : this.priority;
        victims.delete(victims.keys().next().value!);
      }
      chat = {
        platform: card.platform,
        key,
        target: { ...card.target },
        title: "",
        total: 0,
        urgent: 0,
        mentions: 0,
        items: [],
      };
    }
    // 两张表各自按到达顺序排列。普通消息不会刷新旧提醒的优先级。
    if (card.urgent || !chat.urgent) {
      this.ordinary.delete(id);
      this.priority.delete(id);
      const target = card.urgent ? this.priority : this.ordinary;
      target.set(id, chat);
    }
    chat.title = line(card.title, 256);
    chat.total++;
    if (card.urgent) chat.urgent++;
    if (card.mentioned) chat.mentions++;
    const preview = excerpt(card.preview, 50);
    chat.items.push({
      arrival: ++this.arrival,
      sourceEvent: card.sourceEvent,
      senderId: card.senderId,
      senderChatId: card.senderChatId,
      replyTo: card.replyTo,
      updateId: card.updateId,
      chatName: excerpt(card.chatName, 40),
      senderName: excerpt(card.senderName, 32),
      contentTypes: card.contentTypes?.slice(),
      directTopicId: card.directTopicId,
      notice: card.notice && { ...card.notice },
      sequence: card.sequence,
      messageId: card.messageId,
      media: card.media?.slice(0, 4).map((ref) => ({ ...ref })),
      forward: card.forward && { ...card.forward, lines: card.forward.lines.slice(0, 4) },
      urgent: card.urgent,
      mentioned: card.mentioned,
      timestamp: line(card.timestamp, 64),
      reference: line(card.reference, 512),
      preview,
    });
    const chronological = timeline(chat.items);
    chat.items.sort(
      (a, b) =>
        Number(!!b.mentioned) - Number(!!a.mentioned) ||
        Number(b.urgent) - Number(a.urgent) ||
        -chronological(a, b),
    );
    if (chat.items.length > 3) chat.items.pop();
  }

  forget(platform: Card["platform"], key: string, keepMentions = false) {
    if (key.length > keyLimit) return 0;
    const id = platform + ":" + key;
    const chat = this.priority.get(id) ?? this.ordinary.get(id);
    if (!chat) return 0;
    if (keepMentions && chat.mentions) {
      const removed = chat.total - chat.mentions;
      this.total -= removed;
      this.totals[platform] -= removed;
      this.urgent -= chat.urgent - chat.mentions;
      chat.total = chat.urgent = chat.mentions;
      chat.items = chat.items.filter((item) => item.mentioned);
      return removed;
    }
    this.priority.delete(id);
    this.ordinary.delete(id);
    this.totals[platform] -= chat.total;
    this.total -= chat.total;
    this.urgent -= chat.urgent;
    return chat.total;
  }

  view(format: ReturnType<typeof digestTime>, timeZone: string) {
    const chats = [...this.priority.values()]
      .reverse()
      .concat([...this.ordinary.values()].reverse())
      .slice(0, displayLimit);
    const folded = this.total - chats.reduce((sum, chat) => sum + chat.items.length, 0);
    const summary = `${this.total} 条通知` + (this.urgent ? ` · ${this.urgent} 条优先` : "");
    const groups = Map.groupBy(chats, (chat) => chat.platform);
    for (const platform of ["snowluma", "telegram"] as const) {
      if (this.totals[platform] && !groups.has(platform)) groups.set(platform, []);
    }
    // Priority controls retention. Read the surviving conversation in chat order.
    return {
      summary,
      timeZone,
      total: this.total,
      urgent: this.urgent,
      folded,
      groups: Array.from(groups, ([platform, group]) => ({
        platform,
        total: this.totals[platform],
        chats: group.map(({ target, title, total, urgent, items }) => ({
          target,
          title,
          total,
          urgent,
          items: items.sort(timeline(items)).map((item) => ({
            ...item,
            ...format(item.timestamp),
            thumbnails: new Array<{ type: "image" | "video"; content: Buffer }>(),
          })),
        })),
      })),
    };
  }
}

// Mixing sequence and arrival comparisons in a single sort can create a cycle.
function timeline(items: Item[]) {
  const unordered = new Set(
    items.filter((item) => item.sequence === undefined).map((item) => item.timestamp),
  );
  return (a: Item, b: Item) =>
    Date.parse(a.timestamp) - Date.parse(b.timestamp) ||
    (a.timestamp === b.timestamp && !unordered.has(a.timestamp) ? a.sequence! - b.sequence! : 0) ||
    a.arrival - b.arrival;
}

export type DigestView = ReturnType<Batch["view"]>;

// batches 按入队的摘要计数，其余计数按通知条目统计。
export const digestCounters = () => ({
  received: 0,
  batches: 0,
  enqueued: 0,
  rejected: 0,
  folded: 0,
  forgotten: 0,
  dropped: 0,
  timedOut: 0,
});

export class NotificationDigest {
  private readonly format;
  private batch = new Batch();
  private timer?: { id: NodeJS.Timeout | number; at: number };
  private nextSend = -Infinity;
  private fullAt = -Infinity;
  private closed = false;
  private draining?: PromiseWithResolvers<void>;
  private deadline = Infinity;
  constructor(
    private readonly enqueue: (view: DigestView) => boolean,
    private readonly clock: Clock = systemClock,
    private readonly timeZone = defaultTimeZone,
    private readonly counts = digestCounters(),
  ) {
    this.format = digestTime(timeZone);
  }

  get status() {
    return {
      ...this.counts,
      pending: this.batch.total,
      pendingUrgent: this.batch.urgent,
      conversations: this.batch.size,
      capacity: digestCapacity,
    };
  }

  // 仅供重新校验静音规则，返回快照，遍历时可逐个 forget。
  get pendingKeys(): string[] {
    return this.batch.keys;
  }

  add(card: Card): void {
    if (this.closed || this.draining) return;
    this.counts.received++;
    this.batch.add(card, this.clock.now());
    this.schedule();
  }

  // 已淘汰的会话只剩匿名总数，没有键或正文可清理。
  forget(platform: Card["platform"], key: string, keepMentions = false): void {
    const removed = this.batch.forget(platform, key, keepMentions);
    if (!removed) return;
    this.counts.forgotten += removed;
    if (!this.batch.total) this.batch = new Batch();
    this.schedule(true);
  }

  drain(timeoutMs: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    const done = (this.draining ??= Promise.withResolvers<void>());
    this.deadline = Math.min(this.deadline, timeoutMs > 0 ? this.clock.now() + timeoutMs : -Infinity);
    this.schedule();
    return done.promise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelTimer();
    this.counts.dropped += this.batch.total;
    this.batch = new Batch();
    this.draining?.resolve();
  }

  private cancelTimer() {
    if (this.timer) this.clock.clearTimeout(this.timer.id);
    this.timer = undefined;
  }

  private schedule(afterForget = false) {
    const now = this.clock.now();
    const batch = this.batch;
    if (!batch.total) {
      this.cancelTimer();
      if (this.draining) this.close();
      return;
    }
    // 定时器已到期时也让它在本轮静音校验结束后再提交。
    if (afterForget && this.timer && this.timer.at <= now) return;
    const ready = batch.urgent || this.draining ? now : Math.min(batch.first + 30_000, batch.last + 1000);
    // 以回满 3 枚的时刻表示连续令牌桶，普通需 2 枚，紧急只需 1 枚。
    const quota = this.fullAt - (batch.urgent ? 2 : 1) * refillMs;
    const due = Math.max(ready, quota, this.nextSend);
    const wake = Math.min(due, this.deadline);
    if (this.timer?.at === wake && wake > now) return;
    this.cancelTimer();
    if (wake > now) {
      const id = this.clock.setTimeout(
        () => {
          this.timer = undefined;
          this.schedule();
        },
        Math.ceil(wake - now),
      );
      this.timer = { id, at: wake };
      return;
    }
    if (now > this.deadline || due > now) {
      this.counts.timedOut += batch.total;
      this.close();
      return;
    }

    const view = batch.view(this.format, this.timeZone);
    const { folded } = view;
    this.batch = new Batch();
    const attempt = this.clock.now();
    this.nextSend = attempt + 5000;
    this.fullAt = Math.max(attempt, this.fullAt) + refillMs;
    let accepted = false;
    try {
      accepted = this.enqueue(view);
    } catch {
      // 与返回 false 一样记为整批拒绝，不保留异常中的私有内容。
    }
    if (accepted) {
      this.counts.batches++;
      this.counts.enqueued += batch.total;
      this.counts.folded += folded;
    } else this.counts.rejected += batch.total;
    if (this.draining && !this.batch.total) this.close();
  }
}
