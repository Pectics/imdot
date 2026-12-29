import { z } from "zod";
import { count, fileRef, groupId, read, text, userId, write } from "./spec.js";

const remark = z
  .string()
  .max(128)
  .refine((v) => v.isWellFormed() && !v.includes("\0"))
  .describe("新备注，空字符串清除");
const editable = { idempotent: true, destructive: true };

export const profileActions = [
  read("get_unidirectional_friend_list", "查看单向好友", z.strictObject({})),
  read(
    "get_profile_like",
    "查看资料卡点赞记录",
    z.strictObject({
      user_id: userId.optional().describe("目标 QQ 号，省略查询自己的资料卡"),
      start: z.int32().nonnegative().optional().describe("从零开始的偏移量"),
      count: count.optional().describe("本页条数，默认 10"),
    }),
  ),
  write("set_friend_remark", "修改好友备注", "user", z.strictObject({ user_id: userId, remark }), editable),
  write(
    "set_group_remark",
    "修改自己的群备注",
    "group",
    z.strictObject({ group_id: groupId, remark }),
    editable,
  ),
  write(
    "set_friends_category",
    "移动好友到指定分组",
    "user",
    z
      .strictObject({
        uin: userId.describe("要移动的好友 QQ 号"),
        categoryId: z.int32().nonnegative().optional().describe("目标分组 ID，与名称二选一"),
        categoryName: text(128).optional().describe("目标分组的完整唯一名称，与 ID 二选一"),
      })
      .refine(
        (p) => (p.categoryId === undefined) !== (p.categoryName === undefined),
        "分组 ID 和名称必须二选一",
      )
      .meta({ oneOf: [{ required: ["categoryId"] }, { required: ["categoryName"] }] }),
    editable,
  ),
  write(
    "delete_friend",
    "删除好友",
    "user",
    z.strictObject({
      user_id: userId,
      block: z.boolean().default(false).describe("同时拉黑该用户，默认不拉黑"),
    }),
    { destructive: true, description: "仅在所有者明确指定该好友并授权删除后执行。拉黑需要单独确认。" },
  ),
  write(
    "send_like",
    "点赞 QQ 资料卡",
    "user",
    z.strictObject({
      user_id: userId,
      times: z.int().min(1).max(10).optional().describe("次数，默认 1，最多 10"),
    }),
  ),
  write(
    "set_input_status",
    "设置对好友显示的输入状态",
    "user",
    z.strictObject({
      user_id: userId,
      event_type: z.int32().nonnegative().optional().describe("QQ 原生输入状态码，默认 0"),
    }),
  ),
  write(
    "set_qq_profile",
    "修改当前 QQ 账号资料",
    "account",
    z
      .strictObject({
        nickname: text(64).optional().describe("新昵称"),
        personal_note: z.string().max(512).optional().describe("新个人说明，空字符串清除"),
        sex: z.int().min(0).max(2).optional().describe("性别，0 未知、1 男、2 女"),
      })
      .refine((p) => Object.values(p).some((v) => v !== undefined), "至少提供一项修改")
      .meta({ anyOf: ["nickname", "personal_note", "sex"].map((key) => ({ required: [key] })) }),
    editable,
  ),
  write(
    "set_self_longnick",
    "修改当前账号个性签名",
    "account",
    z.strictObject({
      long_nick: z.string().max(512).describe("新签名，空字符串清除"),
    }),
    editable,
  ),
  write("set_qq_avatar", "更换当前账号头像", "account", z.strictObject({ file: fileRef }), {
    destructive: true,
  }),
  write(
    "set_online_status",
    "修改 QQ 在线状态",
    "account",
    z.strictObject({
      status: z.int32().positive().describe("QQ 基础在线状态码"),
      ext_status: z.int32().nonnegative().optional().describe("扩展状态码，默认 0"),
      battery_status: z.int().min(0).max(100).optional().describe("展示电量百分比，默认 100"),
    }),
    editable,
  ),
  write(
    "set_diy_online_status",
    "设置自定义在线状态",
    "account",
    z.strictObject({
      face_id: z.int32().nonnegative().describe("QQ 状态表情 ID"),
      face_type: z.int32().nonnegative().optional().describe("表情类型，默认 1"),
      wording: z.string().max(128).optional().describe("自定义状态文案"),
    }),
    editable,
  ),
  write(
    "bot_exit",
    "退出 SnowLuma 进程",
    "account",
    z.strictObject({
      confirm: z
        .literal("EXIT_SNOWLUMA")
        .describe("仅在所有者明确要求退出当前 SnowLuma 进程时填写 EXIT_SNOWLUMA"),
    }),
    {
      destructive: true,
      description: "退出当前上游进程，所有使用该服务的连接会中断。不会停止 imdot。",
      prepare: () => ({}),
    },
  ),
] as const;
