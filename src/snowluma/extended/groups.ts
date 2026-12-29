import { z } from "zod";
import { fileRef, groupId, msgId, read, resource, text, userId, write } from "./spec.js";

const group = { group_id: groupId };
const message = { message_id: msgId };
const todo = { ...group, ...message };
const member = { ...group, user_id: userId.describe("目标群成员的 QQ 号") };
const admin = { ...group, user_id: userId.describe("目标群管理员的 QQ 号") };
const rejectAdd = z.boolean().optional().describe("是否拒绝被移除成员再次申请加群，默认 false");
const groupClass = z.uint32().describe("群分类编号，可用 0，区别于群号");
const tag = { group_class: groupClass, name: text().describe("该分类下的资料标签名") };
const clearable = text().or(z.literal(""));
const destructive = { destructive: true, receipt: z.null() };
const signReceipt = z.strictObject({});
const switchValue = z.int().min(0).max(1);

// A partial change must name a setting. Both false and 0 are meaningful values.
function groupSettings<T extends z.ZodRawShape>(fields: T) {
  const keys = Object.keys(fields);
  return z
    .strictObject({ ...group, ...fields })
    .refine(
      (args: Record<string, unknown>) => keys.some((key) => args[key] !== undefined),
      "至少提供一项要修改的群设置",
    )
    .meta({ anyOf: keys.map((key) => ({ required: [key] })) });
}

export const groupsActions = [
  read(
    "get_group_share_link",
    "获取群分享链接",
    z.strictObject({
      ...group,
      need_short_url: z.boolean().optional().describe("是否生成短链接，默认 true"),
      src_id: z.uint32().optional().describe("分享来源标识，默认 73"),
      additional_param: clearable.optional().describe("附加分享参数，默认空字符串"),
    }),
    { description: "返回可用于邀请加群或生成二维码的 url。" },
  ),
  read("get_group_admin_settings", "查看群管理设置", z.strictObject(group), {
    description: "查看加群方式与问答、搜索开关、机器人设置、成员权限及历史消息可见性。",
  }),
  read("get_group_tags", "查看群分类标签", z.strictObject({ group_class: groupClass }), {
    description: "返回指定群分类下的 tags，每项含 id、name 和 type。",
  }),
  write("add_group_tag", "添加群分类标签", "account", z.strictObject(tag), {
    description: "向指定群分类添加资料标签，需有该分类的管理权限。",
    receipt: z.null(),
  }),
  write("delete_group_tag", "移除群分类标签", "account", z.strictObject(tag), {
    ...destructive,
    description: "按分类编号和标签名移除资料标签。先用 get_group_tags 核实名称。",
  }),
  read("get_group_admin_permissions", "查看群管理员权限", z.strictObject(admin), {
    description: "查看撤回、移除成员、每日上限及接收验证消息的权限。null 表示未返回，上限 0 表示不限。",
  }),
  read("get_group_shut_list", "查看群禁言列表", z.strictObject(group), {
    description: "列出仍在禁言中的成员，含 QQ 号、昵称及禁言到期时间戳 shut_up_time（秒）。",
  }),
  read("get_group_at_all_remain", "查看群内 @全体成员 余量", z.strictObject(group), {
    description: "查看能否 @全体成员，以及本群和当前账号今天各自的剩余次数。",
  }),

  write(
    "set_group_kick",
    "移除群成员",
    "group",
    z.strictObject({ ...member, reject_add_request: rejectAdd }),
    {
      ...destructive,
      description: "将指定成员移出群聊。请先核实群号和成员 QQ 号。",
    },
  ),
  write(
    "set_group_kick_members",
    "批量移除群成员",
    "group",
    z.strictObject({
      ...group,
      user_id: z
        .array(userId)
        .min(1)
        .max(100)
        .refine((ids) => new Set(ids).size === ids.length, "成员 QQ 号不能重复")
        .meta({ uniqueItems: true })
        .describe("要移出同一群聊的成员 QQ 号列表，1–100 人且不重复"),
      reject_add_request: rejectAdd,
    }),
    { ...destructive, description: "一次移出多名成员，再次加群限制适用于名单中的所有人。" },
  ),
  write(
    "set_group_ban",
    "禁言或解除成员禁言",
    "group",
    z.strictObject({ ...member, duration: z.int().nonnegative().describe("禁言秒数，0 表示解除禁言") }),
    { ...destructive, description: "对群内指定成员设置禁言时长或解除禁言。" },
  ),
  write(
    "set_group_whole_ban",
    "设置全员禁言",
    "group",
    z.strictObject({ ...group, enable: z.boolean().describe("true 开启全员禁言，false 解除") }),
    { ...destructive, description: "修改整个群的禁言状态，请先核实群号和开关方向。" },
  ),
  write(
    "set_group_admin",
    "设置群管理员身份",
    "group",
    z.strictObject({ ...member, enable: z.boolean().describe("true 授予管理员身份，false 撤销") }),
    { ...destructive, description: "由群主任命或撤销指定成员的管理员身份。" },
  ),
  write(
    "set_group_admin_permissions",
    "修改群管理员权限",
    "group",
    z
      .strictObject({
        ...admin,
        recall_member_message: z.boolean().optional().describe("是否允许撤回群成员的消息"),
        kick_member: z.boolean().optional().describe("是否允许移除群成员，开启时必须指定每日上限"),
        kick_member_per_day: z
          .literal([0, 5, 10, 20, 50, 100, 200])
          .meta({ type: "integer" })
          .optional()
          .describe("每日可移除人数，0 表示不限。仅在 kick_member 为 true 时提供"),
      })
      .refine(
        (p) => p.recall_member_message !== undefined || p.kick_member !== undefined,
        "至少指定撤回消息或移除成员中的一项权限",
      )
      .refine(
        (p) => (p.kick_member === true) === (p.kick_member_per_day !== undefined),
        "仅当 kick_member 为 true 时必须同时提供 kick_member_per_day",
      )
      .meta({
        anyOf: [{ required: ["recall_member_message"] }, { required: ["kick_member"] }],
        if: { required: ["kick_member"], properties: { kick_member: { const: true } } },
        then: { required: ["kick_member_per_day"] },
        else: { not: { required: ["kick_member_per_day"] } },
      }),
    {
      ...destructive,
      description: "仅修改现有管理员的指定权限，至少提供一项。用 get_group_admin_permissions 回读核实。",
    },
  ),
  write(
    "set_group_admin_receive_verify",
    "设置管理员接收加群验证消息",
    "group",
    z.strictObject({ ...admin, enable: z.boolean().describe("true 接收加群验证消息，false 停止接收") }),
    { ...destructive, description: "修改指定管理员接收加群验证消息的开关，保留其撤回和移除权限。" },
  ),

  write(
    "set_group_add_option",
    "设置加群方式",
    "group",
    z.strictObject({
      ...group,
      add_type: z.int().nonnegative().describe("加群方式的原生编号，请先用 get_group_admin_settings 核对"),
      group_question: clearable.optional().describe("加群验证问题"),
      group_answer: clearable.optional().describe("加群验证答案"),
    }),
    { ...destructive, description: "修改群的加入条件及相关验证问答，需显式指定加群方式。" },
  ),
  write(
    "set_group_search",
    "设置群搜索方式",
    "group",
    groupSettings({
      no_finger_open: switchValue.optional().describe("群指纹或关键词搜索，0 开启，1 关闭"),
      no_code_finger_open: switchValue.optional().describe("按群号搜索，0 开启，1 关闭"),
    }),
    { ...destructive, description: "更改他人能否搜索到该群，至少指定一种搜索方式。" },
  ),
  write(
    "set_group_member_invite_policy",
    "设置群成员邀请策略",
    "group",
    z.strictObject({
      ...group,
      policy: z
        .enum(["disabled", "require_approval", "no_approval", "no_approval_under_100"])
        .describe("依次为禁止邀请、需审核、免审核、群人数不足 100 时免审核"),
    }),
    { ...destructive, description: "设置普通成员能否邀请他人入群以及是否需要审核。" },
  ),
  write(
    "set_group_new_member_history_visibility",
    "设置新成员历史消息可见性",
    "group",
    z.strictObject({ ...group, visible: z.boolean().describe("true 允许新成员查看历史消息，false 禁止") }),
    { ...destructive, description: "修改新入群成员对群历史消息的查看权限，开启前请核实分享范围。" },
  ),
  write(
    "set_group_member_permissions",
    "修改群成员权限",
    "group",
    groupSettings({
      allow_member_upload_album: z.boolean().optional().describe("是否允许成员向群相册上传内容"),
      allow_member_temporary_session: z.boolean().optional().describe("是否允许成员发起临时会话"),
      allow_member_create_group: z.boolean().optional().describe("是否允许成员创建群聊"),
    }),
    { ...destructive, description: "仅群主可修改群成员权限，至少指定一项，未提供的权限保持原样。" },
  ),
  write(
    "set_group_robot_add_option",
    "设置机器人加群选项",
    "group",
    groupSettings({
      robot_member_switch: z.int().nonnegative().optional().describe("机器人加群开关的原生值"),
      robot_member_examine: z.int().nonnegative().optional().describe("机器人加群审核的原生值"),
    }),
    {
      ...destructive,
      description: "先用 get_group_admin_settings 核实机器人加群设置，再指定至少一项要修改的值。",
    },
  ),

  write(
    "set_group_card",
    "修改群名片",
    "group",
    z.strictObject({ ...member, card: clearable.describe("新群名片，传空字符串清除") }),
    { ...destructive, description: "设置或清除指定成员在本群显示的名片。" },
  ),
  write(
    "set_group_name",
    "修改群名",
    "group",
    z.strictObject({ ...group, group_name: text().describe("群内显示的新名称，不能为空") }),
    { ...destructive, description: "更改所有成员可见的群名。" },
  ),
  write("set_group_leave", "退出群聊", "group", z.strictObject(group), {
    ...destructive,
    description: "当前登录账号将退出指定群聊，重新加入可能需要审核。请先确认群号。",
  }),
  write(
    "set_group_special_title",
    "修改群专属头衔",
    "group",
    z.strictObject({ ...member, special_title: clearable.describe("成员的新专属头衔，可显式传空字符串") }),
    { ...destructive, description: "修改指定成员在本群的专属头衔。" },
  ),
  write("set_group_portrait", "更换群头像", "group", z.strictObject({ ...group, file: fileRef }), {
    ...destructive,
    description: "用已上传的图片或小型 base64 图片替换当前群头像。",
  }),

  write("set_essence_msg", "设置群精华消息", "message", z.strictObject(message), {
    description: "将当前账号可查到的一条群消息加入该群的精华列表。",
    receipt: z.null(),
  }),
  write("delete_essence_msg", "移除群精华消息", "message", z.strictObject(message), {
    ...destructive,
    description: "从群精华列表移除指定消息，原消息保留。",
  }),
  write(
    "set_group_reaction",
    "添加或取消群消息表态",
    "message",
    z.strictObject({
      ...message,
      group_id: groupId.optional().describe("可选的群号，必须与原消息所属群一致"),
      code: text().describe("表态的表情编码字符串，如 128077"),
      is_set: z.boolean().optional().describe("true 添加表态，false 取消，默认 true"),
    }),
    {
      description: "对一条群消息添加或取消表情回应。原消息须有可核实的 QQ 消息序号。",
      idempotent: true,
      receipt: z.null(),
    },
  ),
  write("set_group_sign", "群签到", "group", z.strictObject(group), {
    description: "以当前账号在指定群签到，和 send_group_sign 只需调用一个。",
    receipt: signReceipt,
  }),
  write("send_group_sign", "群签到（别名）", "group", z.strictObject(group), {
    description: "set_group_sign 的别名，以当前账号在指定群签到，请勿重复调用。",
    receipt: signReceipt,
  }),
  write("set_group_todo", "设置群待办", "group", z.strictObject(todo), {
    description: "将本群一条有可核实 QQ 消息序号的消息设为群待办。",
    receipt: z.null(),
  }),
  write("complete_group_todo", "完成群待办", "group", z.strictObject(todo), {
    ...destructive,
    description: "将本群指定消息对应的待办标记为已完成。",
  }),
  write("cancel_group_todo", "取消群待办", "group", z.strictObject(todo), {
    ...destructive,
    description: "取消本群指定消息上的群待办，先核实群号和原消息。",
  }),

  write(
    "_send_group_notice",
    "发布群公告",
    "group",
    z
      .strictObject({
        ...group,
        content: text().describe("将公开发布的公告正文"),
        image: fileRef.optional().describe("可选公告图片，使用本次上传的 upload:// 引用或 base64:// 小图"),
        pinned: switchValue.optional().describe("是否置顶，1 置顶，0 不置顶，默认 0"),
        type: z
          .literal([1, 20])
          .meta({ type: "integer" })
          .optional()
          .describe("公告类型，1 普通公告，20 新成员公告"),
        send_to_new_members: z
          .boolean()
          .optional()
          .describe("是否在新成员入群时发送，与 type 同时提供时须一致"),
        // SnowLuma otherwise asks every recipient to edit their card and acknowledge the notice.
        is_show_edit_card: switchValue.default(0).describe("引导修改群昵称，1 开启，0 关闭，默认 0"),
        tip_window_type: switchValue.optional().describe("弹窗开关，0 开启，1 关闭，默认 1"),
        confirm_required: switchValue.default(0).describe("要求成员确认收到，1 开启，0 关闭，默认 0"),
      })
      .refine(
        ({ type, send_to_new_members }) =>
          type === undefined || send_to_new_members === undefined || (type === 20) === send_to_new_members,
        "普通公告对应 send_to_new_members=false，新成员公告对应 true",
      )
      .meta({
        anyOf: [
          { properties: { type: { const: 1 }, send_to_new_members: { const: false } } },
          { properties: { type: { const: 20 }, send_to_new_members: { const: true } } },
        ],
      }),
    {
      ...destructive,
      description: "向指定群发布普通公告或新成员公告。默认不置顶、不弹窗、不引导改名、不要求确认。",
    },
  ),
  write(
    "_del_group_notice",
    "删除群公告",
    "group",
    z
      .strictObject({
        ...group,
        fid: resource.optional().describe("公告原生标识，与 notice_id 二选一"),
        notice_id: resource.optional().describe("_get_group_notice 返回的公告 ID，与 fid 二选一"),
      })
      .refine(
        ({ fid, notice_id }) => (fid === undefined) !== (notice_id === undefined),
        "fid 和 notice_id 必须二选一",
      )
      .meta({ oneOf: [{ required: ["fid"] }, { required: ["notice_id"] }] }),
    { ...destructive, description: "从指定群删除一条公告。请先用 _get_group_notice 核实目标公告。" },
  ),
] as const;
