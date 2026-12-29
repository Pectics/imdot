import { z } from "zod";
import type { SnowLumaConfig } from "../config.js";
import { PublicError } from "../errors.js";
import type { Scope } from "./extended/spec.js";
import { messageId, qqId } from "./filters.js";

const referenced = z.object({
  message_id: messageId,
  self_id: qqId.optional(),
  message_type: z.enum(["group", "private"]),
  group_id: qqId.optional(),
  user_id: qqId,
  target_id: qqId.optional(),
});
const deny = () => new PublicError("写入目标不在授权范围内，或无法核实消息所属会话。操作未提交。");

// group_poke has both IDs. It affects a group, not a private conversation.
// For message-only operations and quotes, never trust an extra caller-supplied
// target. Require a live, matching get_msg from the same authenticated socket.
export async function checkWriteTarget(
  config: SnowLumaConfig,
  params: Record<string, unknown>,
  getMessage: (id: number) => Promise<unknown>,
  scope?: Scope,
) {
  const targets = config.writeTargets;
  if (!targets) return;
  if (scope === "account") throw deny();
  const group = params.group_id;
  const user = params.user_id ?? (scope === "user" ? params.uin : undefined);
  const explicit = group !== undefined || user !== undefined;
  const groupAllowed = typeof group === "number" && targets.groups.includes(group);
  const userAllowed = typeof user === "number" && targets.users.includes(user);
  const temporary = params.message_type === "private" && group !== undefined;
  if (scope === "group" && !groupAllowed) throw deny();
  if (scope === "user" && (!userAllowed || group !== undefined)) throw deny();
  if (temporary && (!groupAllowed || !userAllowed)) throw deny();
  if (explicit && !(group === undefined ? userAllowed : groupAllowed)) throw deny();
  if (!explicit && scope && scope !== "message") throw deny();

  const first = Array.isArray(params.message) ? params.message[0] : undefined;
  const id =
    params.message_id ?? params.reply_to ?? (first?.type === "reply" ? Number(first.data.id) : undefined);
  if (id === undefined && explicit && scope !== "message" && scope !== "forward") return;
  if (!messageId.safeParse(id).success) throw deny();
  const result = referenced.safeParse(await getMessage(id as number));
  if (!result.success) throw deny();
  const data = result.data;
  if (data.message_id !== id || (data.self_id !== undefined && data.self_id !== config.selfId)) throw deny();
  // A single-message forward intentionally crosses conversations. Check the
  // source independently, but require quotes and read anchors to stay local.
  const sameSession = explicit && scope !== "forward";
  if (data.message_type === "group") {
    if (
      !data.group_id ||
      !targets.groups.includes(data.group_id) ||
      (sameSession && (temporary || group !== data.group_id)) ||
      (params.target_id !== undefined && params.target_id !== data.group_id)
    )
      throw deny();
  } else {
    const peer = data.user_id === config.selfId ? data.target_id : data.user_id;
    if (
      (temporary ? data.group_id !== group : data.group_id !== undefined) ||
      !peer ||
      !targets.users.includes(peer) ||
      (params.target_id !== undefined && params.target_id !== peer) ||
      (sameSession && ((!temporary && group !== undefined) || user !== peer))
    )
      throw deny();
    if (data.user_id !== config.selfId && data.target_id !== undefined && data.target_id !== config.selfId)
      throw deny();
  }
}
