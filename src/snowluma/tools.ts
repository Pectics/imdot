import { createHash } from "node:crypto";
import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { type SnowLumaConfig, writes } from "../config.js";
import { invalid, PublicError } from "../errors.js";
import { qqId, messageId } from "./filters.js";

const group = { group_id: qqId };
const user = { user_id: qqId };
const message = { message_id: messageId };
const cache = { no_cache: z.boolean().optional().describe("请求上游跳过缓存") };
const history = {
  message_id: messageId.optional().describe("可选锚点（含该消息），保留负号"),
  count: z.int().min(1).max(100).default(20),
  reverse_order: z.boolean().optional().describe("有锚点时 true 往旧消息查，false 往新消息查"),
};
const shortId = z.string().min(1).max(512);
const digits = z.string().regex(/^[0-9]{1,20}$/);
const text = z.strictObject({
  type: z.literal("text"),
  data: z.strictObject({ text: z.string().min(1).max(12_000) }),
});
const reply = z.strictObject({
  type: z.literal("reply"),
  data: z.strictObject({
    id: z.union([
      messageId,
      z
        .string()
        .regex(/^-?[1-9]\d{0,9}$/)
        .refine((v) => messageId.safeParse(Number(v)).success),
    ]),
  }),
});
const at = z.strictObject({
  type: z.literal("at"),
  data: z.strictObject({ qq: z.union([qqId, z.string().regex(/^[1-9]\d{0,14}$/)]) }),
});
const face = z.strictObject({
  type: z.literal("face"),
  data: z.strictObject({ id: z.union([z.int().nonnegative(), digits]) }),
});
function body(inGroup: boolean) {
  const segment = inGroup ? z.union([text, reply, face, at]) : z.union([text, reply, face]);
  return {
    message: z
      .union([
        z.string().min(1).max(12_000),
        z
          .array(segment)
          .min(1)
          .max(64)
          .refine((items) => items.every((item, i) => item.type !== "reply" || i === 0)),
      ])
      .describe("字符串按字面发送。也可使用原生消息段数组，reply 仅能放开头，群聊可 at 指定 QQ"),
    idempotency_key: z
      .string()
      .regex(/^[a-zA-Z0-9:_-]{1,100}$/)
      .optional()
      .describe("同一发送意图重试时保持不变，imdot 进程内 15 分钟防重，不转发给 QQ"),
  };
}

function tool(action: string, description: string, shape: z.ZodRawShape) {
  const schema = z.strictObject(shape);
  const write = writes.find((w) => w === action);
  const definition: Tool = {
    name: "snowluma_" + action,
    description: "SnowLuma · " + description,
    inputSchema: z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Tool["inputSchema"],
    annotations: {
      readOnlyHint: !write,
      destructiveHint: write === "delete_msg",
      openWorldHint: true,
      idempotentHint: !write || write === "set_msg_emoji_like",
    },
  };
  return { action, schema, write, definition };
}

// Only audited actions are routable. There is no generic command, file path or credential API.
const tools = [
  tool("get_login_info", "查询当前登录的 QQ 号与昵称。", {}),
  tool("get_status", "读取 QQ 在线状态。", {}),
  tool("get_version_info", "读取实现与协议版本。", {}),
  tool("get_recent_contact", "实时读取最近联系人和会话。", {}),
  tool("get_friend_list", "读取好友列表，with_profile 额外查询公开资料。", {
    with_profile: z.boolean().optional(),
  }),
  tool("get_stranger_info", "按指定 QQ 号查询上游可见的用户资料和身份。", user),
  tool("get_group_list", "读取群列表。", cache),
  tool("get_group_info", "读取群资料。", { ...group, ...cache }),
  tool("get_group_member_list", "读取指定群的成员列表。", { ...group, ...cache }),
  tool("get_group_member_info", "读取群成员资料、名片及角色。", { ...group, ...user, ...cache }),
  tool("get_msg", "按原始消息 ID 取回完整消息和原生消息段。", message),
  tool("get_forward_msg", "按合并转发资源 ID 展开消息。", { id: shortId }),
  tool("get_group_msg_history", "从上游实时查询群历史消息。仅返回上游可见范围。", { ...group, ...history }),
  tool("get_friend_msg_history", "从上游实时查询好友历史消息。仅返回上游可见范围。", { ...user, ...history }),
  tool("get_msg_emoji_likes", "读取一条消息的 QQ 表态明细。", message),
  tool("get_essence_msg_list", "读取群精华消息。", group),
  tool("get_group_todo_list", "读取群待办。", group),
  tool("_get_group_notice", "读取群公告。", group),
  tool("get_group_root_files", "列出群文件根目录。", group),
  tool("get_group_files_by_folder", "列出群文件子目录。", { ...group, folder_id: shortId }),
  tool("get_group_file_url", "按群文件 ID 取得上游下载地址，不下载文件。", {
    ...group,
    file_id: shortId,
    busid: z.int().optional(),
  }),
  tool("get_qzone_profile", "读取 QQ 空间名称和说明，默认当前账号。", { target_uin: qqId.optional() }),
  tool("get_qzone_msg_detail", "按说说 ID 读取 QQ 空间评论。", {
    tid: shortId,
    target_uin: qqId.optional(),
    pos: z.int().nonnegative().optional(),
    num: z.int().min(1).max(100).optional(),
  }),
  tool("send_group_msg", "向指定 QQ 群发送消息。写操作，超时勿盲目重发。", { ...group, ...body(true) }),
  tool("send_private_msg", "向指定 QQ 账号发私聊。写操作，超时勿盲目重发。", { ...user, ...body(false) }),
  tool("set_msg_emoji_like", "按消息 ID 添加或取消 QQ 表态。", {
    ...message,
    emoji_id: digits,
    set: z.boolean(),
  }),
  tool("delete_msg", "尝试撤回一条 QQ 消息，受权限和时限约束。", message),
];

export function toolCatalog(config?: SnowLumaConfig): Tool[] {
  return config
    ? tools.filter((t) => !t.write || config.writes.includes(t.write)).map((t) => t.definition)
    : [];
}

type Result = Record<string, unknown>;
type Invoke = (action: string, params: Result) => Promise<Result>;

export class SnowLumaTools {
  private readonly receipts = new Map<string, { hash: string; expires: number; result: Promise<Result> }>();

  constructor(
    private readonly config: SnowLumaConfig,
    private readonly invoke: Invoke,
  ) {}

  async call(params: unknown): Promise<Result> {
    const input = z.strictObject({ name: z.string(), arguments: z.unknown() }).safeParse(params);
    if (!input.success) return invalid("工具调用格式错误。");
    const entry = tools.find((t) => t.definition.name === input.data.name);
    if (!entry || (entry.write && !this.config.writes.includes(entry.write)))
      return invalid("工具不存在或未授权。");
    const args = entry.schema.safeParse(input.data.arguments);
    if (!args.success) {
      return invalid(
        "请检查参数 " + args.error.issues.map((i) => i.path.join(".") || "字段").join("、") + "。",
      );
    }
    const { idempotency_key: key, ...data } = args.data;
    if (typeof data.message === "string") data.auto_escape = true;
    if (typeof key !== "string") return this.invoke(entry.action, data);

    // Cache only a digest and the send receipt, including ambiguous failures. Never retry writes automatically.
    const now = Date.now();
    for (const [id, row] of this.receipts) if (row.expires <= now) this.receipts.delete(id);
    const hash = createHash("sha256")
      .update(JSON.stringify([entry.action, data]))
      .digest("hex");
    const cacheKey = createHash("sha256").update(key).digest("hex");
    const cached = this.receipts.get(cacheKey);
    if (cached) {
      if (cached.hash !== hash) return invalid("同一防重键不能用于不同发送内容或收件人。");
      return cached.result;
    }
    if (this.receipts.size >= 2048) throw new PublicError("发送过于频繁，请稍后重试。");
    const result = this.invoke(entry.action, data);
    const receipt = result.then((value) => {
      const data = value.data as { message_id: number };
      return { status: value.status, retcode: value.retcode, data: { message_id: data.message_id } };
    });
    // A rejected receipt is intentional for an ambiguous write. The original
    // invocation still rejects the caller, and repeats must not send again.
    void receipt.catch(() => {});
    const record = { hash, expires: now + 900_000, result: receipt };
    this.receipts.set(cacheKey, record);
    setTimeout(() => {
      if (this.receipts.get(cacheKey) === record) this.receipts.delete(cacheKey);
    }, 900_000).unref();
    return result;
  }
}
