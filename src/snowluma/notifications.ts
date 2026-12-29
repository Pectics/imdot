import { z } from "zod";
import { channel, type OwnerRules, type Coverage, type Mode } from "../notifications/policy.js";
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

export function qqNotification(
  event: SnowEvent,
  modeFor: (target: Target) => Mode,
  includeText: boolean,
  sent?: OwnGroupMessages,
) {
  const d = event.data;
  const groupId = "group_id" in d ? d.group_id : undefined;
  const target = groupId === undefined ? { user_id: d.user_id } : { group_id: groupId };
  const mode = modeFor(target);
  const mentioned = "at_self" in d && d.at_self;
  if (mode === "muted" || (mode === "mentions_only" && !mentioned)) return;
  const title = groupId === undefined ? "私聊 " + d.user_id : "群 " + groupId;
  const base = { target, title, timestamp: event.timestamp };
  if ("notice_type" in d) {
    const personal =
      d.notice_type === "notify"
        ? d.target_id === d.self_id
        : d.notice_type === "group_decrease"
          ? ["kick_me", "disband"].includes(d.sub_type)
          : d.user_id === d.self_id;
    const reference = [noticeSummary(d), "用户 " + d.user_id];
    if ("message_id" in d) reference.push("消息 " + d.message_id);
    if ("operator_id" in d && d.operator_id !== d.user_id) reference.push("操作者 " + d.operator_id);
    if ("target_id" in d) reference.push("目标 " + d.target_id);
    return { ...base, urgent: groupId === undefined || personal, reference: reference.join(" · ") };
  }
  const reply = groupId !== undefined && d.reply_to !== undefined && sent?.has(groupId, d.reply_to);
  const reference = [...(groupId !== undefined ? ["发送者 " + d.user_id] : []), "消息 " + d.message_id];
  if (mentioned) reference.unshift("@本人");
  else if (reply) reference.unshift("回复本人");
  else if ("at_all" in d && d.at_all) reference.unshift("@全体");
  if (d.reply_to !== undefined) reference.push("回复 " + d.reply_to);
  const tags = d.segment_types.flatMap((t) => (media[t] ? ["[" + media[t] + "]"] : [])).join("");
  if (tags) reference.push(tags);
  return {
    ...base,
    urgent: groupId === undefined || mentioned || !!reply,
    mentioned,
    reference: reference.join(" · "),
    preview: includeText ? d.text : undefined,
  };
}
