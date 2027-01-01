import { nativeId, qqConversation } from "../conversation.js";

type Row = Record<string, unknown>;
function object(row: unknown): row is Row {
  return !!row && typeof row === "object" && !Array.isArray(row);
}

// Keep native fields and array shapes. The routing label is ours, including
// when an untrusted result contains a field of the same name.
function label(row: Row, id: string | undefined) {
  const { conversation_id, ...fields } = row;
  return id ? { ...fields, conversation_id: id } : fields;
}

function recent(row: Row) {
  const type = row.chat_type ?? row.chatType ?? row.message_type;
  const peer = row.peer_id ?? row.peerId ?? row.peerUin;
  if (type === 1 || type === "1" || type === "private") return qqConversation("dm", peer ?? row.user_id);
  if (type === 2 || type === "2" || type === "group") return qqConversation("group", peer ?? row.group_id);
  if (type === undefined && row.group_id !== undefined) return qqConversation("group", row.group_id);
  if (type === undefined) return qqConversation("dm", row.user_id);
}

function friend(row: unknown) {
  return object(row) ? label(row, qqConversation("dm", row.user_id ?? row.uin)) : row;
}

export function conversationResult(action: string, args: Row, result: Row, selfId?: number): Row {
  const data = result.data;
  if (action === "get_group_msg_history" || action === "get_friend_msg_history") {
    // The sender of an outgoing message is not the other end of the chat.
    const id =
      action === "get_group_msg_history"
        ? qqConversation("group", args.group_id)
        : qqConversation("dm", args.user_id);
    const message = (row: unknown) => (object(row) ? label(row, id) : row);
    if (Array.isArray(data)) return { ...result, conversation_id: id, data: data.map(message) };
    if (!object(data)) return { ...result, conversation_id: id };
    const history = label(data, id);
    if (Array.isArray(data.messages)) history.messages = data.messages.map(message);
    return { ...result, conversation_id: id, data: history };
  }
  if (action === "get_msg" && object(data)) {
    const self = nativeId(selfId ?? data.self_id);
    const sender = nativeId(data.user_id);
    const id =
      data.message_type === "group"
        ? qqConversation("group", data.group_id)
        : data.message_type === "private" && sender && self
          ? qqConversation("dm", sender === self ? data.target_id : sender)
          : undefined;
    return { ...result, data: label(data, id) };
  }
  if (!Array.isArray(data)) return result;
  switch (action) {
    case "get_recent_contact":
      return { ...result, data: data.map((row) => (object(row) ? label(row, recent(row)) : row)) };
    case "get_group_list":
      return {
        ...result,
        data: data.map((row) => (object(row) ? label(row, qqConversation("group", row.group_id)) : row)),
      };
    case "get_friend_list":
      return { ...result, data: data.map(friend) };
    case "get_friends_with_category":
      return {
        ...result,
        data: data.map((row) =>
          object(row) && Array.isArray(row.buddyList)
            ? { ...row, buddyList: row.buddyList.map(friend) }
            : row,
        ),
      };
    default:
      return result;
  }
}
