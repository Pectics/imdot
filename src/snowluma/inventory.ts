import { reads } from "./actions.js";
import { allReads, allWrites, sectionOf, scopeOf } from "./extended/index.js";
import { registeredTools } from "./tools.js";

// Keep the omissions reviewable. None of these names should enter the
// operator grant schema or become callable via an untyped passthrough.
const excluded = [
  {
    reason: "SnowLuma 2.4.2 未实现或固定返回失败。",
    actions: ["set_restart", ".get_word_slices", "create_collection"],
  },
  {
    reason: "上游返回占位值或成功空回执，没有相应效果。check_url_safely 固定返回 1，无法判断链接是否安全。",
    actions: [
      "set_group_anonymous",
      "set_group_anonymous_ban",
      "clean_cache",
      "check_url_safely",
      "_get_model_show",
      "_set_model_show",
      "nc_get_packet_status",
    ],
  },
  {
    reason: "会导出登录凭据、下载密钥或数据库密钥。",
    actions: [
      "get_credentials",
      "get_cookies",
      "get_csrf_token",
      "get_clientkey",
      "get_rkey",
      "nc_get_rkey",
      "get_rkey_server",
      "request_decrypt_key",
    ],
  },
  { reason: "原始协议发包无法按具体动作核对授权和目标。", actions: ["send_packet", ".send_packet"] },
  {
    reason: "上游只组合回复、撤回、禁言、移人和申请处理，并丢弃子操作回执。请逐项调用下列工具。",
    actions: [".handle_quick_operation", ".handle_quick_operation_async"],
    alternatives: [
      "send_group_msg",
      "send_private_msg",
      "delete_msg",
      "set_group_ban",
      "set_group_kick",
      "set_friend_add_request",
      "set_group_add_request",
    ],
  },
];

const aliases = {
  get_ptt_text: "fetch_ptt_text",
  get_record_text: "fetch_ptt_text",
  nc_get_rkey: "get_rkey",
  ".ocr_image": "ocr_image",
  send_group_sign: "set_group_sign",
  ".send_packet": "send_packet",
};

export function snowLumaInventory() {
  const local = ["list_pending_requests"];
  const tools = registeredTools().map(({ action, definition }) => ({
    action,
    category: sectionOf(action),
    access: definition.annotations?.readOnlyHint ? "read" : "write",
    scope: scopeOf(action),
    ...definition,
  }));
  return {
    sdk: "@snowluma/sdk@2.4.2",
    description:
      "离线能力表。此处列出所有可配置的 QQ 工具，不代表当前实例的授权。普通 catalog 只列出已启用项。",
    counts: {
      sdk: tools.length - local.length + excluded.flatMap((x) => x.actions).length,
      mapped: tools.length - local.length,
      local: local.length,
      reads: allReads.length,
      writes: allWrites.length,
    },
    defaultReads: reads,
    reads: allReads,
    writes: allWrites,
    local,
    aliases,
    excluded,
    tools,
  };
}
