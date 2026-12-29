import { z } from "zod";
import { eventTime, noticeData, qqId, type Message, type SnowEvent } from "./filters.js";

type Notice = Exclude<SnowEvent, Message>;
const header = z.object({
  post_type: z.literal("notice"),
  time: eventTime,
  self_id: qqId,
  echo: z.null().optional(),
  operator_id: qqId.optional(),
  sender_id: qqId.optional(),
});

// 2.4.2 的 friend_recall 无论哪一方撤回，都只提供会话对方的 user_id。
// 仅记录实际收到的私聊标识，不保留正文或原包，也不依赖本人的 message_sent 回显。
const received = new Map<string, number>();
const recallWindow = 10 * 60_000;
let cleanup: NodeJS.Timeout | undefined;
type PrivateId = Pick<Message["data"], "self_id" | "user_id" | "message_id">;

function privateKey(data: PrivateId) {
  return [data.self_id, data.user_id, data.message_id].join("/");
}

function pruneReceived() {
  const now = performance.now();
  for (const [key, expires] of received) {
    if (expires > now) {
      cleanup = setTimeout(pruneReceived, Math.ceil(expires - now)).unref();
      return;
    }
    received.delete(key);
  }
  cleanup = undefined;
}

export function rememberPrivate(data: PrivateId) {
  const key = privateKey(data);
  cleanup ??= setTimeout(pruneReceived, recallWindow).unref();
  received.delete(key);
  received.set(key, performance.now() + recallWindow);
  if (received.size > 2048) received.delete(received.keys().next().value!);
}

export function decodeNotice(packet: unknown, self: number): Notice | undefined {
  const head = header.safeParse(packet);
  if (!head.success || head.data.self_id !== self || head.data.operator_id === self) return;
  // 用各类通知的字段白名单构造新对象，绝不透传原包、请求 flag 或自由文本。
  const parsed = noticeData.safeParse(packet);
  if (!parsed.success) return;
  const data = parsed.data;
  switch (data.notice_type) {
    case "group_increase":
      if (data.user_id === self || data.invitor_id === self) return;
      if (data.invitor_status === "known" && !data.invitor_id) return;
      if (data.invitor_status === "unknown" && data.invitor_id) return;
      break;
    case "group_decrease":
      if (data.sub_type === "kick_me" && data.user_id !== self) return;
      if ((data.sub_type === "leave" || data.sub_type === "kick") && data.user_id === self) return;
      break;
    case "group_ban":
      if ((data.sub_type === "lift_ban") !== (data.duration === 0)) return;
      break;
    case "notify":
      // 私聊的 user_id 是会话对方，本人发起的戳一戳也可能携带对方的 user_id。
      if (data.user_id === self || data.sender_id === self) return;
      if (data.group_id === undefined) {
        if (data.sender_id !== data.user_id || (data.target_id !== self && data.target_id !== data.user_id))
          return;
      } else if (data.sender_id !== undefined && data.sender_id !== data.user_id) return;
      break;
    case "friend_recall": {
      if (data.user_id === self || head.data.sender_id === self) return;
      const key = privateKey(data);
      const expires = received.get(key);
      received.delete(key);
      if (expires === undefined || expires <= performance.now()) return;
      break;
    }
    case "group_msg_emoji_like":
      if (data.user_id !== data.operator_id) return;
      break;
  }
  return { timestamp: new Date(head.data.time * 1000).toISOString(), data };
}

function masked(id: number) {
  const digits = String(Math.abs(id));
  return digits.length > 4 ? "尾号 " + digits.slice(-3) : "（已隐藏）";
}

export function noticeSummary(data: Notice["data"]) {
  switch (data.notice_type) {
    case "group_recall":
      return "群消息撤回";
    case "friend_recall":
      return "私聊消息撤回";
    case "group_increase":
      return data.sub_type === "invite" ? "成员受邀入群" : "成员获准入群";
    case "group_decrease":
      return { leave: "成员退群", kick: "成员被移出群", kick_me: "本人被移出群", disband: "群解散" }[
        data.sub_type
      ];
    case "group_ban":
      return data.sub_type === "ban" ? "群成员被禁言" : "群成员解除禁言";
    case "notify":
      return data.group_id === undefined ? "私聊戳一戳" : "群内戳一戳";
    case "essence":
      return data.sub_type === "add" ? "群消息设为精华" : "群消息取消精华";
    case "group_msg_emoji_like":
      return data.sub_type === "add" ? "群消息收到表态" : "群消息表态取消";
  }
}

export function noticeMail(event: Exclude<SnowEvent, Message>): { subject: string; text: string } {
  const { data, timestamp } = event;
  const title = noticeSummary(data);
  const person = (id: number) => (id === data.self_id ? "本人" : "QQ " + masked(id));
  const lines = ["SnowLuma · QQ " + title, "时间 " + timestamp];
  if ("group_id" in data && data.group_id !== undefined) lines.push("群号" + masked(data.group_id));
  if (data.notice_type === "notify") {
    lines.push(person(data.user_id) + " 戳了戳 " + person(data.target_id));
  } else {
    const author = data.notice_type === "group_recall" || data.notice_type === "essence";
    lines.push((author ? "原作者 " : "相关用户 ") + person(data.user_id));
    if ("operator_id" in data && data.operator_id !== data.user_id)
      lines.push("操作者 " + person(data.operator_id));
    if (data.notice_type === "group_increase" && data.invitor_id)
      lines.push("邀请人 " + person(data.invitor_id));
    if (data.notice_type === "group_ban" && data.duration) lines.push("禁言时长 " + data.duration + " 秒");
    if ("message_id" in data) lines.push("消息 ID " + masked(data.message_id));
  }
  return { subject: "[imdot] QQ " + title, text: lines.join("\n") };
}
