import { z } from "zod";
import { count, fileRef, read, resource, text, userId, write } from "./spec.js";

const profile = z
  .strictObject({
    name: z
      .union([text(256), z.literal("")])
      .optional()
      .describe("空间名称，空串清空，省略保留"),
    description: z
      .union([text(), z.literal("")])
      .optional()
      .describe("空间说明，空串清空，省略保留"),
  })
  .refine((p) => p.name !== undefined || p.description !== undefined, "至少填写 name 或 description")
  .meta({ anyOf: [{ required: ["name"] }, { required: ["description"] }] });

const tid = resource.max(512).describe("get_qzone_msg_list 或 send_qzone_msg 的 tid");
// Leave room for text, the audience list and the envelope in the 512 KiB request.
const images = z
  .array(fileRef)
  .min(1)
  .max(9)
  .refine(
    (refs) => refs.reduce((size, ref) => size + ref.length, 0) <= 384 * 1024,
    "图片引用合计超过 384 KiB，请先上传大图",
  )
  .optional()
  .describe("1–9 张图片，按顺序自动上传。仅传 upload:// 引用或 base64:// 小图，合计最多 384 KiB");
// SnowLuma publishes to everyone if ugc_right is missing. Never infer the audience.
const right = z.literal([1, 4, 16, 64, 128]).meta({ type: "integer" });
const audience = {
  ugc_right: right.describe(
    "必须明确选择。1 所有人可见，4 好友可见，16 仅名单好友可见，64 仅自己，128 排除名单好友",
  ),
  target_uins: z
    .array(userId)
    .min(1)
    .max(1000)
    .optional()
    .describe("仅 16 和 128 必填，分别为可见和不可见的好友 QQ 号名单"),
};
function withAudience(fields: z.ZodRawShape) {
  return z
    .strictObject({ ...fields, ...audience })
    .refine(
      (p) => (p.ugc_right === 16 || p.ugc_right === 128) === (p.target_uins !== undefined),
      "ugc_right 为 16 或 128 时必须提供 target_uins，其他范围请省略名单",
    )
    .meta({
      if: { properties: { ugc_right: { enum: [16, 128] } } },
      then: { required: ["target_uins"] },
      else: { not: { required: ["target_uins"] } },
    });
}

const owner = userId.optional().describe("说说所属 QQ 号，省略时为当前账号");
const like = z.strictObject({
  tid,
  target_uin: owner,
  abstime: z.int().nonnegative().default(0).describe("说说发表时间，优先使用原始 Unix 秒数"),
});
const postComment = z
  .strictObject({
    tid,
    content: text().describe("评论或回复正文"),
    target_uin: owner,
    comment_id: resource.max(512).optional().describe('一级父评论 ID，字符串 "0" 有效，与 comment_uin 同传'),
    comment_uin: userId.optional().describe("一级父评论作者的 QQ 号"),
    reply_uin: userId.optional().describe("楼中楼内要回复的 QQ 号，须同时指定父评论和 reply_name"),
    reply_name: text(256).optional().describe("要回复的用户在评论详情中的昵称，与 reply_uin 同传"),
    images,
  })
  .refine((p) => (p.comment_id === undefined) === (p.comment_uin === undefined), "父评论 ID 与作者须同时填写")
  .refine(
    (p) => (p.reply_uin === undefined) === (p.reply_name === undefined),
    "回复对象的 QQ 号与昵称须同时填写",
  )
  .refine((p) => p.reply_uin === undefined || p.comment_id !== undefined, "指定回复对象时须提供一级父评论")
  .refine((p) => p.comment_id === undefined || !p.images, "楼中楼只支持文字")
  .meta({
    dependencies: {
      comment_id: ["comment_uin"],
      comment_uin: ["comment_id"],
      reply_uin: ["reply_name", "comment_id"],
      reply_name: ["reply_uin"],
    },
    not: { required: ["comment_id", "images"] },
  });

const forbiddenKeys = ["__proto__", "constructor", "prototype"];
const nativeObject = {
  minProperties: 1,
  maxProperties: 512,
  propertyNames: { not: { enum: forbiddenKeys } },
};

// Inspect the original JSON before Zod can discard a dangerous property. Bound
// traversal and string lengths before measuring the exact serialized byte size.
function safeNativeJson(raw: unknown, maxBytes: number) {
  let remaining = 8192;
  let characters = maxBytes;
  function validString(s: string) {
    characters -= s.length;
    return characters >= 0 && s.isWellFormed() && !s.includes("\0");
  }
  function visit(value: unknown, depth: number): boolean {
    if (depth > 16 || --remaining < 0) return false;
    if (typeof value === "string") return validString(value);
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) return true;
    if (typeof value !== "object") return false;
    const proto = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (array) {
      if (proto !== Array.prototype || value.length > 1024) return false;
    } else if (proto !== Object.prototype && proto !== null) return false;
    const keys = Reflect.ownKeys(value);
    if (array ? keys.length !== value.length + 1 : keys.length > nativeObject.maxProperties) return false;
    for (const [index, key] of keys.entries()) {
      if (array) {
        if (key === "length") continue;
        if (key !== String(index)) return false;
      } else if (typeof key !== "string" || forbiddenKeys.includes(key) || !validString(key)) return false;
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field?.enumerable || !("value" in field) || !visit(field.value, depth + 1)) return false;
    }
    return true;
  }
  return visit(raw, 0) && Buffer.byteLength(JSON.stringify(raw)) <= maxBytes;
}

function native<T extends z.ZodType>(schema: T, maxBytes = 256 * 1024) {
  return z.preprocess((value, ctx) => {
    if (safeNativeJson(value, maxBytes)) return value;
    ctx.addIssue({
      code: "custom",
      message: "请提供安全的原始 JSON，最多 16 层、" + maxBytes / 1024 + " KiB",
    });
    return z.NEVER;
  }, schema);
}

const originalFeed = native(
  z
    .looseObject({})
    .refine((v) => Object.keys(v).some((k) => k.startsWith("cell_")), "请传含原始 cell 字段的完整动态")
    // At least one property must be a cell, without enumerating future cell types.
    .meta({ ...nativeObject, not: { propertyNames: { not: { pattern: "^cell_" } } } }),
);
const feed = originalFeed.describe("原样传 get_qzone_public_feeds 的完整条目（含 cell），勿用 tid 拼造");
const itemId = z.union([text(1024), z.int().nonnegative()]);
const threadItem = native(z.looseObject({ id: itemId.describe("原始评论或回复编号") }).meta(nativeObject));
const comment = threadItem.describe("原样传详情或评论页的一级评论，含 user");
const reply = threadItem.describe("该评论下的完整回复，保留 user 等原始字段");
const cursor = text(65536);
const publicText = text(12000);
const richItem = z
  .looseObject({ type: z.int().nonnegative().describe("原生 RichItem 数字类型，文字为 0") })
  .refine((v) => v.type !== 0 || publicText.safeParse(v.content).success, "文字条目须含非空 content")
  .meta({
    ...nativeObject,
    if: { properties: { type: { const: 0 } } },
    then: {
      required: ["content"],
      properties: { content: { type: "string", minLength: 1, maxLength: 12000, pattern: "\\S" } },
    },
  });
const content = native(z.union([publicText, z.array(richItem).min(1).max(64)]), 64 * 1024).describe(
  "原样发送非空文本，或传 1–64 个空间 RichItem，合计最多 64 KiB。请勿使用 OneBot 消息段",
);

// Public writes return free-form upstream objects. Exclude their contents from replay.
const publicReceipt = z.object({});
const interaction = { idempotent: true, receipt: publicReceipt };
const enableLike = z.boolean().default(true).describe("默认 true 点赞，false 取消赞");
const likeTarget = z.object({ like: z.object({ id: itemId }) });
const requiresLike = { required: ["like"], properties: { like: { type: "object", required: ["id"] } } };
const commentLike = z
  .strictObject({
    feed,
    comment,
    enable: enableLike,
    reply: reply.optional().describe("点赞回复时传完整回复，省略则操作一级评论。目标须保留 like.id"),
  })
  .refine((p) => likeTarget.safeParse(p.reply ?? p.comment).success, "目标评论或回复须保留原始 like.id")
  .meta({
    if: { required: ["reply"] },
    then: { properties: { reply: requiresLike } },
    else: { properties: { comment: requiresLike } },
  });
const authorFeed = native(
  z
    .looseObject({
      cell_user_info: z
        .looseObject({ user: z.looseObject({}).describe("原始作者信息") })
        .describe("原始作者字段"),
    })
    .meta(nativeObject),
).describe("get_qzone_public_feeds 返回的完整动态，须保留作者 cell_user_info.user");

export const spaceActions = [
  write("set_qzone_profile", "修改空间资料", "account", profile, {
    description: "修改本人空间名称或说明，空串清空对应字段",
    idempotent: true,
    receipt: z.null(),
  }),
  write(
    "send_qzone_msg",
    "发表空间说说",
    "account",
    withAudience({
      content: text(12000).describe("说说正文"),
      images,
    }),
    {
      description: "发说说前确认受众，1 公开、64 仅自己。返回 tid、time",
      receipt: z.object({ tid, time: z.int().nonnegative() }),
    },
  ),
  write("delete_qzone_msg", "删除空间说说", "account", z.strictObject({ tid }), {
    description: "按 tid 删除本人说说，先核对原文",
    destructive: true,
    receipt: z.null(),
  }),
  write("set_qzone_msg_right", "修改说说可见范围", "account", withAudience({ tid }), {
    description: "改本人说说权限，先确认受众，1 公开。返回 ugc_right",
    idempotent: true,
    destructive: true,
    receipt: z.object({ ugc_right: right }),
  }),
  write("like_qzone", "点赞空间说说", "account", like, {
    description: "按 tid 赞说说，先核对所属账号",
    receipt: z.null(),
  }),
  write("unlike_qzone", "取消说说点赞", "account", like, {
    description: "取消说说点赞，接口待真机核实",
    receipt: z.null(),
  }),
  write("comment_qzone", "评论或回复空间说说", "account", postComment, {
    description:
      "评论可带图，楼中楼仅文字。从 get_qzone_msg_detail 取父评论编号和作者，保留说说所属账号。返回 comment_id，可为空串",
    receipt: z.object({
      comment_id: z.string().max(512),
      parent_comment_id: z.string().max(512).optional(),
      parent_comment_uin: userId.optional(),
    }),
  }),
  write(
    "set_qzone_ban",
    "设置空间黑名单",
    "user",
    z.strictObject({
      user_id: userId,
      enable: z.boolean().describe("明确传 true 拉黑，false 解除拉黑"),
    }),
    {
      description: "按 user_id 修改本人空间黑名单",
      destructive: true,
      idempotent: true,
      receipt: z.null(),
    },
  ),
  write(
    "get_qzone_share_ark",
    "生成空间分享卡片",
    "account",
    z.strictObject({
      feed: originalFeed.describe("get_qzone_feed_detail 的 feed，或空间主页、推荐列表的完整 feeds 条目"),
    }),
    {
      description:
        "仅生成 ark。链接可能对未登录者开放并含作者 QQ 号。requires_confirmation=true 时发送前须展示 notice 并获确认",
      // Do not cache a potentially public share link in the replay receipt.
      receipt: z.object({ requires_confirmation: z.boolean() }),
    },
  ),
  read("get_qzone_public_feed_detail", "查看推荐动态详情", z.strictObject({ feed }), {
    description: "查推荐动态及首批评论 feed.feed.cell_comment.comments，续页用 attach_info",
  }),
  read(
    "get_qzone_public_comments",
    "续读推荐动态评论",
    z.strictObject({
      feed,
      cursor: cursor.describe("原样传入同一动态详情或上一评论页的 attach_info"),
    }),
    {
      description: "续读推荐动态评论，首批用 get_qzone_public_feed_detail",
    },
  ),
  read(
    "get_qzone_public_replies",
    "续读推荐动态回复",
    z.strictObject({
      feed,
      comment,
      cursor: z
        .union([cursor, z.literal("")])
        .default("")
        .describe("上一回复页的 reply_attach_info，省略时用评论自带游标"),
      page_size: count.default(20).describe("本次请求 1–100 条回复，默认 20"),
    }),
    {
      description: "用独立回复游标续读同一一级评论的楼中楼",
    },
  ),
  write(
    "set_qzone_public_upvote",
    "推或取消推推荐动态",
    "account",
    z.strictObject({
      feed,
      enable: z.boolean().default(true).describe("默认 true 推，false 取消推"),
    }),
    {
      ...interaction,
      description: "在空友爱看推或取消推动态，独立于点赞",
    },
  ),
  write(
    "set_qzone_public_like",
    "设置推荐动态点赞",
    "account",
    z.strictObject({ feed, enable: enableLike }),
    {
      ...interaction,
      description: "赞或取消赞推荐动态。推动态用 set_qzone_public_upvote",
    },
  ),
  write("set_qzone_public_comment_like", "设置推荐动态评论点赞", "account", commentLike, {
    ...interaction,
    description: "赞或取消赞推荐动态评论或回复，保留目标原始 like.id",
  }),
  write("comment_qzone_public_feed", "评论推荐动态", "account", z.strictObject({ feed, content }), {
    description: "发布推荐动态一级评论，可能公开，返回新评论",
    receipt: publicReceipt,
  }),
  write(
    "reply_qzone_public_feed",
    "回复推荐动态评论",
    "account",
    z.strictObject({
      feed,
      comment,
      content,
      reply: reply.optional().describe("定向回复时传该评论下的完整回复，省略则回复一级评论"),
    }),
    {
      description: "回复推荐动态评论，可能公开，返回新回复",
      receipt: publicReceipt,
    },
  ),
  write("delete_qzone_public_comment", "删除推荐动态评论", "account", z.strictObject({ feed, comment }), {
    description: "删除一级评论需权限，先核对动态及评论作者",
    destructive: true,
    receipt: publicReceipt,
  }),
  write(
    "delete_qzone_public_reply",
    "删除推荐动态回复",
    "account",
    z.strictObject({ feed, comment, reply }),
    {
      description: "删除回复需权限，先核对父评论和回复作者",
      destructive: true,
      receipt: publicReceipt,
    },
  ),
  write(
    "set_qzone_public_follow",
    "蹲或取消蹲推荐动态作者",
    "account",
    z.strictObject({
      feed: authorFeed,
      enable: z.boolean().default(true).describe("默认 true 蹲作者，false 取消蹲"),
    }),
    {
      ...interaction,
      description: "按推荐动态作者信息蹲或取消蹲，先核对身份",
    },
  ),
  write(
    "forward_qzone_public_feed",
    "转发推荐动态到空间",
    "account",
    z.strictObject({
      feed,
      reason: z
        .union([text(), z.literal("")])
        .default("")
        .describe("转发附言，省略时不附言"),
    }),
    {
      description: "转发到本人空间可能公开，无法指定可见范围。须确认允许转发，不同时评论或私发",
      receipt: publicReceipt,
    },
  ),
] as const;
