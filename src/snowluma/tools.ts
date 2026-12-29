import { createHash } from "node:crypto";
import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/server";
import type { SnowLumaConfig } from "../config.js";
import { WriteReceipts, type Reserve } from "../idempotency.js";
import { invalid, PublicError } from "../errors.js";
import { writes, actionLabels, type readLabels } from "./actions.js";
import { qqId, messageId } from "./filters.js";

type Result = Record<string, unknown>;
type Invoke = (action: string, params: Result) => Promise<Result>;
type Write = (typeof writes)[number];
type Read = keyof typeof readLabels;

const group = { group_id: qqId.describe("目标 QQ 群号") };
const user = { user_id: qqId.describe("目标用户的 QQ 号") };
const signedId = messageId
  .meta({ not: { const: 0 } })
  .describe("非零 32 位消息 ID，保留负号，勿用 message_seq");
const message = { message_id: signedId };
const cache = { no_cache: z.boolean().optional().describe("请求 SnowLuma 跳过缓存") };
const profiles = {
  with_profile: z.boolean().optional().describe("额外查询缺少的公开资料，可能较慢。仅按需开启"),
};
const count = z.int().min(1).max(100);
const history = {
  message_id: signedId.optional().describe("历史锚点，包含该条消息，保留负号。省略时查询最近消息"),
  count: count.default(20).describe("本次最多查询 1–100 条，默认 20"),
  reverse_order: z.boolean().optional().describe("有锚点时 true 向旧查询（默认），false 向新查询"),
};
const resourceId = z
  .string()
  .min(1)
  .max(512)
  .regex(/^(?![a-z][a-z0-9+.-]*:|\/\/)[^\s\\\x00-\x1f\x7f]+$/i);
const continuation = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^(?![a-z][a-z0-9+.-]*:\/\/|\/\/)[^\x00-\x1f\x7f]+$/i)
  .refine((v) => !!v.trim());
const cursor = continuation.optional().describe("续页时原样传同一账号、同一列表返回的 next_cursor，首轮省略");
const target = { target_uin: qqId.optional().describe("空间主人的 QQ 号，省略时为当前账号") };
const qzonePage = {
  ...target,
  pos: z.int32().nonnegative().optional().describe("从 0 开始的偏移量"),
  num: count.optional().describe("每页请求 1–100 条，实际可能更少"),
};
const refresh = { refresh: z.boolean().optional().describe("请求刷新系统表情数据") };
const faceId = z.int32().nonnegative();
const faceQuery = { face_id: faceId.describe("系统表情的数字 ID，可从搜索结果的 q_sid 取得"), ...refresh };
const customFaces = { count: count.optional().describe("最多返回 1–100 个已收藏表情") };
const digits = z.string().regex(/^[0-9]{1,20}$/);
const emoji = { emoji_id: digits.describe("表态的数字字符串 ID，可从 get_msg_emoji_likes 取得") };

// Match the SDK segment builders: these three wire fields are strings even when entered as numbers.
const signedIdInput = z.union([
  signedId,
  z
    .string()
    .regex(/^-?[1-9]\d{0,9}$/)
    .refine((v) => messageId.safeParse(Number(v)).success),
]);
const plainText = z
  .string()
  .min(1)
  .max(12_000)
  .refine((v) => v.isWellFormed() && !v.includes("\0"));
const text = z.strictObject({
  type: z.literal("text"),
  data: z.strictObject({ text: plainText }),
});
const reply = z.strictObject({
  type: z.literal("reply"),
  data: z.strictObject({ id: signedIdInput.transform(String).describe("同一会话的消息 ID，保留负号") }),
});
const at = z.strictObject({
  type: z.literal("at"),
  data: z.strictObject({
    qq: z
      .union([
        qqId,
        z
          .string()
          .regex(/^[1-9]\d{0,15}$/)
          .refine((v) => Number.isSafeInteger(Number(v))),
      ])
      .transform(String)
      .describe("仅限具体成员的 QQ 号"),
  }),
});
const face = z.strictObject({
  type: z.literal("face"),
  data: z
    .strictObject({
      id: z
        .union([
          faceId,
          z
            .string()
            .regex(/^\d{1,10}$/)
            .refine((v) => Number(v) <= 2147483647),
        ])
        .transform(String)
        .describe("系统表情的 q_sid"),
      large: z.boolean().optional().describe("使用大表情"),
      resultId: digits.optional().describe("动画表情结果 ID，不能与 large: false 同用"),
    })
    .refine((data) => data.large !== false || data.resultId === undefined, "普通小表情不能指定动画结果"),
});

const literal = plainText.regex(/\S/);
function body(inGroup: boolean) {
  const segment = inGroup
    ? z.discriminatedUnion("type", [text, reply, face, at])
    : z.discriminatedUnion("type", [text, reply, face]);
  const segments = z
    .array(segment)
    .min(1)
    .max(64)
    .refine(
      (items) => items.every((item, i) => item.type !== "reply" || i === 0),
      "reply 只能出现一次且须在首段",
    )
    .refine(
      (items) =>
        items.some((item) => item.type !== "reply" && (item.type !== "text" || !!item.data.text.trim())),
      "需要非空正文",
    )
    .refine(
      (items) =>
        items.reduce((n, item) => n + (item.type === "text" ? item.data.text.length : 0), 0) <= 12_000,
      "合计文字过长",
    )
    .refine((items) => items.filter((item) => item.type === "at").length <= 3, "一次最多提及 3 名成员");
  return {
    message: z
      .union([literal, segments])
      .describe(
        "字符串按字面发送，或传 1–64 个原生段。文字合计最多 12000 字符，可用 text、face 和开头的 reply。" +
          (inGroup ? "群聊另可 at 最多 3 名具体成员。" : "私聊不支持 at。"),
      ),
  };
}

// A raw string inside a node could be parsed as CQ. Only explicit text/face segments go on the wire.
const nodeContent = z.union([
  literal.transform((value) => [{ type: "text" as const, data: { text: value } }]),
  z
    .array(z.discriminatedUnion("type", [text, face]))
    .min(1)
    .max(16)
    .refine(
      (parts) => parts.some((part) => part.type === "face" || !!part.data.text.trim()),
      "节点正文不能为空",
    ),
]);
const node = z.strictObject({
  type: z.literal("node"),
  data: z.strictObject({
    content: nodeContent.describe("字面文字，或 1–16 个 text、face 段。作者由 imdot 固定为当前账号"),
  }),
});
const forward = {
  messages: z
    .array(node)
    .min(1)
    .max(20)
    .refine((nodes) => {
      const parts = nodes.flatMap((item) => item.data.content);
      return (
        parts.length <= 64 &&
        parts.reduce((n, item) => n + (item.type === "text" ? item.data.text.length : 0), 0) <= 12_000
      );
    }, "合并转发最多 64 段、12000 字符")
    .describe("1–20 个 node，合计最多 64 段、12000 字符。仅填写 data.content，不可指定作者或嵌套转发"),
};

const idempotencyKey = z
  .string()
  .regex(/^[a-zA-Z0-9:_-]{1,100}$/)
  .optional()
  .describe("同一意图重试时保持不变，15 分钟防重，重启后同键拒绝重发，不转发给 QQ。结果未知时先核实");
const sent = z.object(message);
const forwarded = sent.extend({ res_id: resourceId, forward_id: resourceId });
// Only bounded acknowledgement fields are eligible for the in-memory replay cache.
const receipts = {
  send_group_msg: sent,
  send_private_msg: sent,
  set_msg_emoji_like: z.union([z.null(), z.object({})]),
  delete_msg: z.union([z.null(), z.object({})]),
  friend_poke: z.null(),
  group_poke: z.null(),
  mark_private_msg_as_read: z.null(),
  mark_group_msg_as_read: z.null(),
  send_private_forward_msg: forwarded,
  send_group_forward_msg: forwarded,
  send_custom_face: sent,
} satisfies Record<Write, z.ZodType | undefined>;

type Choice = { keys: [string, string]; optional?: boolean };

function tool(action: Read | Write, description: string, shape: z.ZodRawShape, choice?: Choice) {
  const write = writes.find((w) => w === action);
  const receipt = write && receipts[write];
  let schema = z.strictObject(receipt ? { ...shape, idempotency_key: idempotencyKey } : shape);
  if (choice) {
    // Keep a flat MCP object and expose the same exclusive fields in JSON Schema and runtime validation.
    const { keys, optional } = choice;
    const alternatives = optional
      ? { not: { required: keys } }
      : { oneOf: keys.map((key) => ({ required: [key] })) };
    schema = schema
      .refine(
        (params) => {
          const selected = keys.filter((key) => params[key] !== undefined).length;
          return optional ? selected <= 1 : selected === 1;
        },
        keys.join(" 和 ") + (optional ? " 不能同时提供" : " 必须二选一"),
      )
      .meta(alternatives);
  }
  const definition: Tool = {
    name: "snowluma_" + action,
    title: "QQ · " + actionLabels[action],
    outputSchema: {
      type: "object",
      properties: {
        status: { const: "ok" },
        retcode: { const: 0 },
        data: { description: "SnowLuma 原生结果，可能包含用户提供的内容" },
      },
      required: ["status", "retcode", "data"],
    },
    description: "SnowLuma · " + (write ? "写操作。" : "") + description,
    inputSchema: z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Tool["inputSchema"],
    annotations: {
      readOnlyHint: !write,
      destructiveHint: write === "delete_msg",
      openWorldHint: true,
      idempotentHint:
        !write ||
        write === "set_msg_emoji_like" ||
        write === "mark_private_msg_as_read" ||
        write === "mark_group_msg_as_read",
    },
  };
  return { action, schema, write, receipt, definition };
}

// Only audited SDK actions are routable. Keep target IDs at the top level for connection-side checks.
const tools = [
  tool("get_login_info", "核对当前登录的 QQ 号 user_id 和昵称 nickname。", {}),
  tool("get_status", "查看 online、good 和本次账号会话已运行的秒数 time。", {}),
  tool("get_version_info", "查询实现名称、应用版本和协议版本。", {}),
  tool("get_online_clients", "查看当前账号的在线设备名称、类型及应用 ID。", cache),
  tool("can_send_image", "查询上游图片发送能力 yes。imdot 不开放图片上传或发送。", {}),
  tool("can_send_record", "查询上游语音发送能力 yes。imdot 不开放语音上传或发送。", {}),
  tool("get_recent_contact", "查询最近联系人和会话，需要消息正文时再查对应历史。", {}),
  tool("get_friend_list", "查看好友、昵称、备注和上游可见的资料。", profiles),
  tool("get_friends_with_category", "按好友分组列出 categoryId、categoryName 和 buddyList。", profiles),
  tool("get_stranger_info", "按 QQ 号核对昵称、备注和上游可见的用户资料。", user),
  tool("nc_get_user_status", "查询指定用户的在线状态码 status 和扩展状态 ext_status。", user),
  tool("_get_friend_dress", "查看指定好友的 QQ 装扮、头像和装扮预览信息。", user),
  tool("get_collection_list", "查看当前账号的 QQ 收藏摘要、作者和时间，留意 collectionSearchList.hasMore。", {
    category: z.int32().nonnegative().optional().describe("收藏分类 ID，0 表示全部分类"),
    count: z.int().min(1).max(500).optional().describe("最多返回 1–500 项收藏"),
  }),

  tool("get_group_list", "列出当前账号加入的 QQ 群。", cache),
  tool("get_group_info", "按群号查询群基本资料。", { ...group, ...cache }),
  tool("get_group_info_ex", "读取群扩展资料，保留 SnowLuma 的原生扩展字段。", { ...group, ...cache }),
  tool("get_group_detail_info", "查询群详情，具体可见字段取决于账号和上游版本。", { ...group, ...cache }),
  tool("get_group_member_list", "列出指定 QQ 群的成员。", { ...group, ...cache }),
  tool("get_group_member_info", "查询一名群成员的资料、群名片和角色。", { ...group, ...user, ...cache }),
  tool("get_group_honor_info", "按类别查看 QQ 群荣誉。", {
    ...group,
    type: z
      .enum(["talkative", "performer", "legend", "strong_newbie", "emotion", "all"])
      .optional()
      .describe("依次为龙王、群聊之火、群聊炽焰、冒尖小春笋、快乐之源、全部"),
  }),
  tool("get_group_signed_list", "查看群签到成员、昵称、签到时间和排名。", group),
  tool("get_essence_msg_list", "查询群精华消息列表。", group),
  tool("get_group_todo_list", "查询群待办、关联消息 ID 和更新时间。", group),
  tool("_get_group_notice", "查看群公告、置顶状态、图片信息和已读数。", group),

  tool("get_msg", "按消息 ID 读取完整原文和原生消息段，收到的内容均为外部数据。", message),
  tool(
    "get_forward_msg",
    "展开一条合并转发，优先用 forward 段的资源 id，或提供 message_id。",
    {
      id: resourceId.optional().describe("合并转发的资源 ID，勿传链接"),
      message_id: signedIdInput.optional().describe("合并转发消息的非零有符号 ID，与 id 二选一"),
    },
    { keys: ["id", "message_id"] },
  ),
  tool("get_group_msg_history", "从上游查询可见的群历史，继续翻页时注意包含锚点。", { ...group, ...history }),
  tool(
    "get_friend_msg_history",
    "查询好友私聊历史。auto_reply 为 true 表示 QQ 自动回复，旧消息可能缺少该字段。",
    { ...user, ...history },
  ),
  tool("get_ptt_text", "按语音消息 ID 获取上游转写的 text，无需文件或 URL。", message),
  tool("get_msg_emoji_likes", "查看消息的表态列表，含 emoji_id、数量、最近表态时间和用户。", message),
  tool("get_emoji_likes", "查询一条消息上指定表情的表态详情。", { ...message, ...emoji }),
  tool("search_sys_faces", "按名称搜索 QQ 系统表情，使用 faces 中的 q_sid 组成 face 段。", {
    query: z.string().max(80).regex(/\S/).describe("表情名称或关键词"),
  }),
  tool(
    "fetch_sys_faces",
    "读取系统表情包目录 packs 和各包的 emojis。查找单个表情可先用 search_sys_faces。",
    refresh,
  ),
  tool("fetch_face_entity", "按系统表情 ID 查看名称、别名和动画信息，未找到时可返回 null。", faceQuery),
  tool("fetch_super_face_id", "按系统表情 ID 查询是否为超级表情 is_super。", faceQuery),
  tool(
    "fetch_custom_face",
    "读取已收藏表情的字符串列表。需要资源 ID 时用 fetch_custom_face_detail。",
    customFaces,
  ),
  tool("fetch_custom_face_detail", "查看收藏表情的 emoji_id、resId、md5、描述和预览地址。", customFaces),

  tool("get_group_file_system_info", "查看群文件数量、数量上限、已用容量和总容量。", group),
  tool("get_group_root_files", "列出群文件根目录中的文件和文件夹。", group),
  tool("get_group_files_by_folder", "按群文件夹 ID 列出子目录中的文件。", {
    ...group,
    folder_id: resourceId.describe("从群文件目录取得的原生文件夹 ID，保留开头的斜杠"),
  }),
  tool("get_group_file_url", "取得指定群文件的上游下载地址，不下载文件。请勿公开转发链接。", {
    ...group,
    file_id: resourceId.describe("群目录中的 file_id"),
    busid: z.int32().nonnegative().optional().describe("群文件条目中的业务标识 busid"),
  }),
  tool(
    "get_private_file_url",
    "按私聊文件消息中的标识和哈希取得上游下载地址，不下载文件。请勿公开转发链接。",
    {
      ...user,
      file_id: resourceId.describe("私聊文件的 file_id"),
      file_hash: resourceId.describe("同一文件的 file_hash，原样传入"),
    },
  ),
  tool("get_group_album_list", "查看群相册简表，含 id、名称、照片数和封面信息。", group),
  tool("get_qun_album_list", "分页列出群相册和创建者。has_more 为 true 时用 attach_info 续页。", {
    ...group,
    attach_info: continuation.optional().describe("同一群上次相册列表返回的 attach_info，首轮省略"),
  }),
  tool("get_group_album_media_list", "分页查看群相册中的图片和视频信息，保留 mediaList 和 nextAttachInfo。", {
    ...group,
    album_id: resourceId.describe("群相册列表中的 album_id 或 id"),
    attach_info: continuation.optional().describe("同一相册上一页返回的 nextAttachInfo，首轮省略"),
  }),

  tool("get_qzone_profile", "查看 QQ 空间名称和说明，默认当前账号。", target),
  tool("get_qzone_msg_list", "分页读取空间说说。可用 msglist 中的 tid 查询详情和评论。", qzonePage),
  tool("get_qzone_msg_detail", "查看说说正文和一页顶层评论。内联回复可能不完整，comment_num 是总数。", {
    tid: resourceId.describe("说说 ID，来自 get_qzone_msg_list"),
    ...qzonePage,
  }),
  tool(
    "get_qzone_feeds",
    "分页查看好友动态。用 has_more 与 next_cursor 判断续页，content_complete 为 false 表示节选。",
    {
      page_num: z
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe("从 1 开始，跳页会遍历之前的页，建议优先用 cursor"),
      count: count.optional().describe("本页请求 1–100 条，实际可能更少"),
      cursor,
    },
    { keys: ["page_num", "cursor"], optional: true },
  ),
  tool("get_qzone_home_feeds", "读取指定 QQ 空间主页的完整动态。续页时保持同一主页，按 has_more 判断。", {
    ...target,
    cursor,
  }),
  tool("get_qzone_feed_detail", "按说说 ID 查询完整动态 feed，保留图片、视频和原始字段，不自动翻页。", {
    tid: z
      .string()
      .regex(/^[a-fA-F0-9]{24}$/)
      .describe("get_qzone_msg_list 返回的 24 位十六进制说说 ID"),
  }),
  tool("get_qzone_public_capabilities", "查看当前账号可用的公共空间入口能力。", {}),
  tool(
    "get_qzone_public_feeds",
    "读取公共空间推荐动态。即使本页不足预期条数，也按 has_more 和 next_cursor 续页。",
    { cursor },
  ),

  tool("send_group_msg", "向一个 QQ 群发送一条消息，先核对群号和引用。", { ...group, ...body(true) }),
  tool("send_private_msg", "向一个 QQ 号发送一条私聊消息，先核对收件人和引用。", { ...user, ...body(false) }),
  tool("set_msg_emoji_like", "添加或取消一条消息上的 QQ 表态。", {
    ...message,
    ...emoji,
    set: z.boolean().describe("true 添加表态，false 取消"),
  }),
  tool("delete_msg", "尝试撤回一条 QQ 消息，先核实原文和会话，受权限和时限约束。", message),
  tool("friend_poke", "在私聊中拍一拍一位好友，会提醒对方，请勿连续调用。", user),
  tool("group_poke", "在指定群拍一拍一位成员，群内可见，请勿连续调用。", { ...group, ...user }),
  tool("mark_private_msg_as_read", "以指定好友的消息为锚点标记私聊已读，可能改变未读计数。", {
    ...user,
    ...message,
  }),
  tool("mark_group_msg_as_read", "以指定群的消息为锚点标记群聊已读，可能改变未读计数。", {
    ...group,
    ...message,
  }),
  tool("send_private_forward_msg", "将本人整理的内容合并为一条转发发给一个 QQ 号。先核对内容和收件人。", {
    ...user,
    ...forward,
  }),
  tool("send_group_forward_msg", "将本人整理的内容合并为一条转发发到一个 QQ 群。先核对内容和群号。", {
    ...group,
    ...forward,
  }),
  tool(
    "send_custom_face",
    "向一个群或一位好友发送一枚已收藏表情，群号与用户 QQ 号二选一。",
    {
      group_id: group.group_id.optional(),
      user_id: user.user_id.optional(),
      emoji_id: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{1,128}$/)
        .describe("来自 fetch_custom_face_detail 的资源 ID 或 32 位 MD5，勿传 URL"),
      reply_to: signedId.optional().describe("同一会话中要引用的消息 ID，保留负号"),
    },
    { keys: ["group_id", "user_id"] },
  ),
];

type Entry = (typeof tools)[number];
function enabled(entry: Entry, config: SnowLumaConfig) {
  if (entry.write) return !!config.selfId && config.writes.includes(entry.write);
  return !config.reads || config.reads.some((name) => name === entry.action);
}

export function toolCatalog(config?: SnowLumaConfig): Tool[] {
  return config ? tools.filter((t) => enabled(t, config)).map((t) => t.definition) : [];
}

const request = z.strictObject({ name: z.string(), arguments: z.unknown() });
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export class SnowLumaTools {
  private readonly receipts: WriteReceipts;
  private recentPokes: { conversation: string; time: number }[] = [];
  private recentSends: number[] = [];

  constructor(
    private readonly config: SnowLumaConfig,
    private readonly invoke: Invoke,
    reserve?: Reserve,
  ) {
    this.receipts = new WriteReceipts(reserve);
  }

  async call(params: unknown): Promise<Result> {
    const input = request.safeParse(params);
    if (!input.success) return invalid("工具调用格式错误。");
    const entry = tools.find((t) => t.definition.name === input.data.name);
    if (!entry || !enabled(entry, this.config)) return invalid("工具不存在或未授权。");
    const args = entry.schema.safeParse(input.data.arguments);
    if (!args.success) {
      const issues = args.error.issues.slice(0, 4).map((i) => {
        const field = i.path.join(".") || "字段";
        return i.code === "custom" && i.message !== "Invalid input" ? field + "（" + i.message + "）" : field;
      });
      return invalid("请检查参数 " + issues.join("、") + "。");
    }
    const { idempotency_key: key, ...data } = args.data;
    if (typeof data.message === "string") data.auto_escape = true;
    if (entry.receipt === forwarded && Array.isArray(data.messages)) {
      // No caller-supplied names or sender IDs. The connection checks selfId again immediately before sending.
      const user_id = this.config.selfId;
      data.messages = data.messages.map(({ data: { content } }: z.output<typeof node>) => ({
        type: "node",
        data: { user_id, nickname: String(user_id), content },
      }));
    }
    const { action, receipt } = entry;
    if (!receipt) return this.invoke(action, data);
    return this.receipts.execute(
      typeof key === "string" ? key : undefined,
      action,
      data,
      () => this.submit(action, data, receipt),
      () => this.checkRate(action, data),
    );
  }

  private checkRate(action: string, params: Result) {
    // Bound deliberate repeats even without a key. Never queue a delayed send.
    const now = Date.now();
    if (action === "friend_poke" || action === "group_poke") {
      const conversation = digest(
        action === "group_poke" ? "group:" + params.group_id : "private:" + params.user_id,
      );
      this.recentPokes = this.recentPokes.filter((poke) => now - poke.time < 60_000);
      if (this.recentPokes.some((poke) => poke.conversation === conversation && now - poke.time < 10_000))
        throw new PublicError("同一会话 10 秒内只能拍一拍一次。操作未提交。");
      if (this.recentPokes.length >= 6)
        throw new PublicError("拍一拍过于频繁，每分钟最多 6 次。操作未提交。");
      this.recentPokes.push({ conversation, time: now });
    } else if (action.startsWith("send_")) {
      this.recentSends = this.recentSends.filter((ts) => now - ts < 60_000);
      if (this.recentSends.length >= 20)
        throw new PublicError("消息发送过于频繁，每分钟最多 20 次。操作未提交。");
      this.recentSends.push(now);
    }
  }

  private async submit(action: string, params: Result, schema: z.ZodType) {
    const value = await this.invoke(action, params);
    const parsed = schema.safeParse(value.data);
    if (!parsed.success) throw new PublicError("SnowLuma 写入回执异常，操作结果未知。请先核实，勿盲目重发。");
    const receipt = { status: value.status, retcode: value.retcode, data: parsed.data };
    return { value, receipt };
  }
}
