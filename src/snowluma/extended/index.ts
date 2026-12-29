import type { SnowLumaConfig } from "../../config.js";
import { reads, writes, readLabels, writeNames } from "../actions.js";
import { filesActions } from "./files.js";
import { groupsActions } from "./groups.js";
import { messagingActions } from "./messaging.js";
import { profileActions } from "./profile.js";
import { requestActions } from "./requests.js";
import { spaceActions } from "./space.js";
import { streamsActions } from "./streams.js";

// This is the only list of additional routes. The same entries supply MCP
// schemas, operator grant choices and the connection's independent access check.
const sections = [
  ["好友与群申请", requestActions],
  ["消息、名片与语音", messagingActions],
  ["好友与账号", profileActions],
  ["群管理", groupsActions],
  ["文件、闪传与相册", filesActions],
  ["QQ 空间", spaceActions],
  ["流式传输", streamsActions],
] as const;
export const extendedActions = sections.map(([, entries]) => entries).flat();
const sectionNames = new Map<string, string>();
for (const [section, actions] of sections)
  for (const { action } of actions) sectionNames.set(action, section);
export const sectionOf = (name: string) => sectionNames.get(name) ?? "基础工具";
type Action = (typeof extendedActions)[number];
const extraReads = extendedActions.filter((a) => a.access === "read");
const extraWrites = extendedActions.filter((a) => a.access === "write");
export const allReads = [...reads, ...extraReads.map((a) => a.action)];
export const allWrites = [...writes, ...extraWrites.map((a) => a.action)];
export const allReadLabels = {
  ...readLabels,
  ...Object.fromEntries(extraReads.map((a) => [a.action, a.title])),
} as Record<(typeof allReads)[number], string>;
export const allWriteNames = [...writeNames, ...extraWrites.map((a) => a.title + " · " + a.action)];
const extraByName = new Map<string, Action>(extendedActions.map((a) => [a.action, a]));
const writeSet = new Set<string>(allWrites);
const readSet = new Set<string>(allReads);

export const writeAction = (name: string) => writeSet.has(name);
export const scopeOf = (name: string) => extraByName.get(name)?.scope;
export function granted(config: SnowLumaConfig, name: string) {
  if (writeSet.has(name)) {
    if (!config.selfId || (config.writeTargets && scopeOf(name) === "account")) return false;
    return config.writes.some((action) => action === name);
  }
  // Preserve the original read surface until an operator selects the extra
  // data sources, including the short-lived request inbox and media downloads.
  return readSet.has(name) && (config.reads ?? reads).some((action) => action === name);
}

export function toolName(action: string) {
  // Some MCP hosts reject dots, including the leading dot in .ocr_image.
  return "snowluma_" + action.replaceAll(".", "_");
}

const approvalSources: Record<string, string[]> = {
  set_friend_add_request: ["list_pending_requests"],
  set_doubt_friends_add_request: ["get_doubt_friends_add_request"],
  set_group_add_request: ["get_group_system_msg", "get_group_ignored_notifies", "list_pending_requests"],
};

export function missingPrerequisite(config: SnowLumaConfig, action: string) {
  const sources = approvalSources[action];
  if (sources && !sources.some((name) => granted(config, name)))
    return action + " 需要读取申请编号，请在 reads 中选择 " + sources.join(" 或 ") + "。";
  if (
    (action === "upload_video_to_qun_album" || action === "create_flash_task") &&
    !granted(config, "upload_file_stream") &&
    !granted(config, "download_file")
  ) {
    return action + " 需要上传引用。当前缺少可用的 upload_file_stream 或 download_file 权限。";
  }
}

export function effectiveGrants(config: SnowLumaConfig) {
  return {
    reads: allReads.filter((name) => granted(config, name)),
    writes: allWrites.filter((name) => granted(config, name)),
  };
}

export function grantHints(config: SnowLumaConfig) {
  const notes: string[] = [];
  const hidden = config.writes.filter((a) => scopeOf(a) === "account" && config.writeTargets);
  if (hidden.length)
    notes.push(
      "会话白名单已隐藏 " + hidden.length + " 项账号级写操作，含 " + hidden.slice(0, 3).join("、") + "。",
    );
  for (const action of config.writes) {
    if (!granted(config, action)) continue;
    const issue = missingPrerequisite(config, action);
    if (issue) notes.push(issue);
  }
  return notes;
}
