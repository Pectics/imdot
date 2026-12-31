import { z } from "zod";
import { excerpt } from "../notifications/display.js";
import { channel, type OwnerRules, type Coverage, type Mode } from "../notifications/policy.js";
import { qqMedia } from "./media.js";
import { forwardPreview } from "./preview.js";
import { noticeSummary } from "./notices.js";
import { qqId, type SnowEvent } from "./filters.js";

const group = channel("snowluma", z.strictObject({ group_id: qqId }), ["muted", "mentions_only"] as const);
const friend = channel("snowluma", z.strictObject({ user_id: qqId }), ["muted"]);
export const qqChannels = [group, friend] as const;
type Target = (z.output<typeof group.address> | z.output<typeof friend.address>)["target"];

export function qqCoverage(target: Target, rules: OwnerRules): Coverage {
  let result: Coverage = "none";
  for (const rule of rules) {
    if ("telegram" in rule) continue;
    if ("message_type" in rule) {
      if (rule.message_type === "group") {
        if (!("group_id" in target) || (rule.group_id !== undefined && rule.group_id !== target.group_id))
          continue;
        if (Object.keys(rule).every((k) => k === "message_type" || k === "group_id")) return "always";
      } else {
        if (!("user_id" in target) || (rule.user_id !== undefined && rule.user_id !== target.user_id))
          continue;
        if (Object.keys(rule).every((k) => k === "message_type" || k === "user_id")) return "always";
      }
    } else if ("group_id" in target) {
      if (rule.notice_type === "friend_recall" || (rule.notice_type === "notify" && rule.scope === "private"))
        continue;
      if (rule.group_id !== undefined && rule.group_id !== target.group_id) continue;
    } else {
      if (rule.notice_type !== "friend_recall" && rule.notice_type !== "notify") continue;
      if (rule.notice_type === "notify" && (rule.scope === "group" || rule.group_id !== undefined)) continue;
      if (rule.user_id !== undefined && rule.user_id !== target.user_id) continue;
    }
    result = "conditional";
  }
  return result;
}

const media: Record<string, string> = {
  image: "图片",
  record: "语音",
  video: "视频",
  file: "文件",
  face: "表情",
  forward: "合并转发",
  poke: "戳一戳",
  json: "卡片",
  xml: "卡片",
  share: "分享",
  music: "音乐",
  location: "位置",
  contact: "名片",
};

// A reply segment alone does not identify its author. Remember only verified
// outbound group message ids, never fetch message history for classification.
export class OwnGroupMessages {
  private readonly recent = new Map<string, number>();
  remember(group: number, id: number) {
    const key = group + "/" + id;
    this.recent.delete(key);
    this.recent.set(key, performance.now() + 24 * 3600000);
    if (this.recent.size > 2048) this.recent.delete(this.recent.keys().next().value!);
  }
  has(group: number, id: number) {
    return (this.recent.get(group + "/" + id) ?? 0) > performance.now();
  }
}

// Always derive the destination and actionable IDs from the validated event.
// A card/nickname can change between consecutive messages, including in one batch.
const source = z.object({
  self_id: qqId,
  user_id: qqId,
  group_id: qqId.optional(),
  message_id: z.number().optional(),
  group_name: z.unknown().optional(),
  message: z.unknown().optional(),
  sender: z
    .object({
      user_id: z.unknown().optional(),
      card: z.unknown().optional(),
      nickname: z.unknown().optional(),
    })
    .nullish()
    .catch(undefined),
});

export function qqNotification(
  event: SnowEvent,
  modeFor: (target: Target) => Mode,
  includeText: boolean,
  sent?: OwnGroupMessages,
  packet?: unknown,
  includeMedia = false,
) {
  const d = event.data;
  const groupId = "group_id" in d ? d.group_id : undefined;
  const target = groupId === undefined ? { user_id: d.user_id } : { group_id: groupId };
  const mode = modeFor(target);
  const mentioned = "at_self" in d && d.at_self;
  if (mode === "muted" || (mode === "mentions_only" && !mentioned)) return;
  const raw = includeText || includeMedia ? source.safeParse(packet).data : undefined;
  const matches =
    raw &&
    raw.self_id === d.self_id &&
    raw.user_id === d.user_id &&
    raw.group_id === groupId &&
    (!("message_id" in d) || d.message_id === raw.message_id);
  const sender =
    includeText && matches && (raw.sender?.user_id === undefined || raw.sender.user_id === d.user_id)
      ? raw.sender
      : undefined;
  const name =
    (groupId === undefined ? undefined : excerpt(sender?.card, 32)) ?? excerpt(sender?.nickname, 32);
  const title = groupId === undefined ? "私聊 QQ " + d.user_id : "群 " + groupId;
  const chatName =
    groupId === undefined ? name : includeText && matches ? excerpt(raw.group_name, 40) : undefined;
  const base = {
    target,
    title,
    chatName,
    timestamp: event.timestamp,
    messageId: "message_id" in d ? d.message_id : undefined,
  };
  if ("notice_type" in d) {
    const personal =
      d.notice_type === "notify"
        ? d.target_id === d.self_id
        : d.notice_type === "group_decrease"
          ? ["kick_me", "disband"].includes(d.sub_type)
          : d.user_id === d.self_id;
    const reference = [noticeSummary(d), "用户 " + d.user_id];
    if ("message_id" in d) reference.push("消息 ID " + d.message_id);
    if ("operator_id" in d && d.operator_id !== d.user_id) reference.push("操作者 " + d.operator_id);
    if ("target_id" in d) reference.push("目标 " + d.target_id);
    return {
      ...base,
      urgent: groupId === undefined || personal,
      notice: {
        user_id: d.user_id,
        operator_id: "operator_id" in d ? d.operator_id : undefined,
        target_id: "target_id" in d ? d.target_id : undefined,
      },
      reference: reference.join(" · "),
    };
  }
  const reply = groupId !== undefined && d.reply_to !== undefined && sent?.has(groupId, d.reply_to);
  const reference = ["消息 ID " + d.message_id];
  if (mentioned) reference.unshift("@本人");
  else if (reply) reference.unshift("回复本人");
  else if ("at_all" in d && d.at_all) reference.unshift("@全体");
  if (d.reply_to !== undefined) reference.push("回复 " + d.reply_to);
  const tags = d.segment_types.flatMap((t) => (media[t] ? ["[" + media[t] + "]"] : [])).join("");
  if (tags) reference.push(tags);
  return {
    ...base,
    senderName: groupId === undefined ? undefined : name,
    contentTypes: d.segment_types,
    sequence: d.message_seq,
    senderId: d.user_id,
    replyTo: d.reply_to,
    media:
      includeMedia && matches && (d.segment_types.includes("image") || d.segment_types.includes("video"))
        ? qqMedia(raw.message)
        : undefined,
    forward:
      includeText && matches && (d.segment_types.includes("forward") || d.segment_types.includes("json"))
        ? forwardPreview(raw.message)
        : undefined,
    urgent: groupId === undefined || mentioned || !!reply,
    mentioned,
    reference: reference.join(" · "),
    preview: includeText ? d.text : undefined,
  };
}
