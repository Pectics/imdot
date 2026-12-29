import { z } from "zod";
import { callbackUrl } from "../../events/webhook.js";
import { asSelf, body, digits, forward } from "../payloads.js";
import { type Args, count, groupId, msgId, read, resource, text, userId, write } from "./spec.js";

const sent = z.object({ message_id: msgId });
const target = { group_id: groupId.optional(), user_id: userId.optional() };
const singleTarget = { oneOf: [{ required: ["group_id"] }, { required: ["user_id"] }] };
const onlyOne = (p: Args) => (p.user_id === undefined) !== (p.group_id === undefined);
const route = {
  ...target,
  message_type: z
    .enum(["private", "group"])
    .optional()
    .describe("与目标匹配。只有群临时私聊需要显式 private 并同时指定群号和用户"),
};
function validTarget(p: Args) {
  return (
    onlyOne(p) &&
    (p.message_type === undefined || p.message_type === (p.group_id === undefined ? "private" : "group"))
  );
}

const send = z
  .strictObject({
    ...route,
    ...body(true, true),
    auto_escape: z.literal(true).optional().describe("字符串始终按字面发送，不解释 CQ 码"),
  })
  .refine(
    (p) => validTarget(p) || (p.message_type === "private" && !!p.user_id && !!p.group_id),
    "指定一个目标。群临时私聊同时提供双 ID 和 private",
  )
  .refine(
    ({ message, user_id }) =>
      !Array.isArray(message) ||
      message.every((part) => {
        if (part.type === "at") return !user_id;
        if (part.type === "video" || part.type === "record") return message.length === 1;
        return true;
      }),
    "私聊不可提及成员，语音和视频须单独发送",
  )
  .meta({
    anyOf: [{ required: ["group_id"] }, { required: ["user_id"] }],
    if: { required: ["group_id", "user_id"] },
    then: { properties: { message_type: { const: "private" } }, required: ["message_type"] },
  });

const forwardResult = z.object({ res_id: resource, forward_id: resource, message_id: msgId });
const prepareNodes = (p: Args, selfId: number) => ({
  ...p,
  messages: asSelf(p.messages as unknown[], selfId),
});
const upload = z.strictObject({
  group_id: groupId.optional().describe("可选的上传来源群号，不会向群里发消息"),
  ...forward,
});
const uploadOptions = {
  description: "只上传本人整理的合并转发节点。返回资源 res_id，message_id 为 0，未向会话发送。",
  prepare: prepareNodes,
  receipt: forwardResult.extend({ message_id: z.literal(0), group_id: groupId.optional() }),
};
const message = z.strictObject({ message_id: msgId });
const peer = z
  .strictObject({
    ...target,
    phone_number: z
      .string()
      .regex(/^\+?[0-9]{3,20}$/)
      .optional()
      .describe("仅限推荐好友时附带的电话号码"),
  })
  .refine(onlyOne, "指定一个群号或 QQ 号")
  .refine((p) => !p.phone_number || !!p.user_id, "群名片不可带电话号码")
  .meta(singleTarget);
const group = z.strictObject({ group_id: groupId });
const link = text(2048).refine((v) => {
  try {
    callbackUrl(v);
    return true;
  } catch {
    return false;
  }
}, "请传入合法的公网 HTTPS 链接");
const card = { title: text(128).describe("卡片标题"), desc: z.string().max(512).describe("卡片正文") };
const ai = {
  group_id: groupId,
  chat_type: z.int32().nonnegative().optional().describe("QQ 语音会话类型，默认 1"),
};
const voice = z.strictObject({
  ...ai,
  character: text(128).describe("get_ai_characters 返回的 character_id"),
  text: text(1000).describe("合成语音的文字"),
});

export const messagingActions = [
  write("send_msg", "发送群聊、私聊或群临时消息", "session", send, {
    description:
      "明确指定收件人。仅群临时会话需要 user_id、来源 group_id 和 message_type=private。支持文字、图片、语音、视频及安全消息段。",
    receipt: sent,
  }),
  write(
    "send_poke",
    "拍一拍指定用户",
    "session",
    z.strictObject({
      user_id: userId,
      group_id: groupId.optional().describe("提供群号时拍一拍该群成员，省略时拍一拍好友"),
    }),
  ),
  write(
    "mark_msg_as_read",
    "按消息 ID 将所属会话标为已读",
    "message",
    z.strictObject({
      message_id: msgId,
      target_id: userId.optional().describe("可选的会话 QQ 号或群号，必须与消息所属会话相符"),
    }),
    { idempotent: true },
  ),
  write("_mark_all_as_read", "将全部会话标为已读", "account", z.strictObject({}), {
    destructive: true,
    idempotent: true,
  }),
  write(
    "forward_friend_single_msg",
    "将原消息转发给一位好友",
    "forward",
    z.strictObject({ user_id: userId, message_id: msgId }),
    { receipt: sent },
  ),
  write(
    "forward_group_single_msg",
    "将原消息转发到指定群",
    "forward",
    z.strictObject({ group_id: groupId, message_id: msgId }),
    { receipt: sent },
  ),
  write("upload_forward_msg", "上传合并转发资源", "session", upload, uploadOptions),
  write("upload_foward_msg", "上传合并转发资源（旧拼写）", "session", upload, uploadOptions),
  write(
    "send_forward_msg",
    "向指定群或好友发送合并转发",
    "session",
    z
      .strictObject({
        ...route,
        ...forward,
        source: text(128).optional().describe("转发卡片来源标题"),
        summary: text(256).optional().describe("卡片底部摘要"),
        prompt: text(128).optional().describe("会话列表预览文案"),
        news: z.array(text(128)).min(1).max(4).optional().describe("卡片消息预览，最多四条"),
      })
      .refine(validTarget, "群号和用户二选一，消息类型须一致")
      .meta(singleTarget),
    {
      prepare: prepareNodes,
      receipt: forwardResult,
      description: "向单个收件人发送本人整理的转发节点。仅需上传时用 upload_forward_msg。",
    },
  ),
  read("fetch_ptt_text", "按消息 ID 获取语音转写", message),
  read("get_record_text", "获取语音转写（兼容名称）", message),
  read(
    "fetch_emoji_like",
    "分页读取表情回应用户",
    z.strictObject({
      message_id: msgId,
      emojiId: digits.describe("指定回应的数字字符串 ID"),
      count: count.optional().describe("每页条数，默认 10"),
      cookie: text(4096).optional().describe("同一消息上页返回的分页游标，首次省略，勿传登录 Cookie"),
    }),
  ),
  read("share_peer", "生成推荐好友或群名片", peer, { description: "生成 Ark 分享数据，不发送消息。" }),
  read("send_ark_share", "生成推荐名片（兼容名称）", peer, { description: "只返回 Ark 名片，不发送消息。" }),
  read("share_group_ex", "生成群推荐名片", group, { description: "只返回群推荐 Ark 字符串，不发送消息。" }),
  read("send_group_ark_share", "生成群推荐名片（兼容名称）", group, {
    description: "只返回群推荐 Ark 字符串，不发送消息。",
  }),
  read(
    "get_mini_app_ark",
    "生成小程序卡片数据",
    z.strictObject({
      type: z.enum(["bili", "weibo"]).describe("支持哔哩哔哩或微博"),
      ...card,
      pic_url: link.describe("封面 HTTPS 链接"),
      jump_url: link.describe("跳转 HTTPS 链接"),
    }),
    { description: "为哔哩哔哩或微博生成卡片数据，不发送消息。" },
  ),
  write(
    "send_tuwen_ark",
    "发送图文分享卡片",
    "session",
    z
      .strictObject({
        ...target,
        ...card,
        summary: text(128).optional().describe("卡片摘要"),
        preview_url: link.optional().describe("预览图片 HTTPS 链接"),
        jump_url: link.describe("点击后打开的 HTTPS 链接"),
      })
      .refine(onlyOne, "群号和 QQ 号必须二选一")
      .meta(singleTarget),
  ),
  read(
    "translate_en2zh",
    "将一组英文翻译为中文",
    z.strictObject({
      words: z.array(text(512)).min(1).max(50).describe("按顺序提交给 QQ 翻译服务的英文文本"),
    }),
  ),
  read("get_ai_characters", "查看群聊可用的 AI 语音角色", z.strictObject(ai)),
  write("get_ai_record", "生成 QQ AI 语音（不发送）", "group", voice, {
    description: "提交文本合成语音并返回临时链接，不会向群内发送。同键重试只返回生成状态，不缓存链接。",
    receipt: text(8192).transform(() => ({ generated: true, replayed: true, link_retained: false })),
  }),
  write("send_group_ai_record", "合成并发出群 AI 语音", "group", voice, { receipt: sent }),
  write(
    "click_inline_keyboard_button",
    "点击群内机器人消息按钮",
    "group",
    z.strictObject({
      group_id: groupId,
      bot_appid: userId.describe("按钮所属机器人应用 ID"),
      msg_seq: z.int().positive().describe("按钮所在的消息序号，不是 message_id"),
      button_id: text(256).describe("原消息中的按钮 ID"),
      callback_data: z.string().max(2048).optional().describe("同一按钮的原始回调数据"),
    }),
    {
      destructive: true,
      description:
        "可能触发外部操作。仅按所有者明确指示点击，参数须来自同一条机器人消息。检查 data.result 业务结果。",
      receipt: z.object({ result: z.number() }),
    },
  ),
] as const;
