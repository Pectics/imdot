import { telegramConversation } from "../conversation.js";
import { WriteReceipts, type Reserve } from "../idempotency.js";
import type { Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import { invalid, PublicError, safeError } from "../errors.js";
import { type TelegramMethod, unknownWrite, writeReceipt } from "./api.js";
import { telegramChatId, telegramWrites, telegramLabels, type TelegramConfig } from "./config.js";

const chat = {
  chat_id: z
    .union([telegramChatId, z.string().regex(/^@[a-zA-Z0-9_]{1,32}$/)])
    .describe("聊天 ID，保留负号。公开超级群或频道可用 @username"),
};
const user = {
  user_id: z
    .int()
    .positive()
    .max(2 ** 52 - 1)
    .describe("Telegram 用户数字 ID"),
};
const messageId = z
  .int()
  .positive()
  .max(2 ** 31 - 1)
  .describe("该聊天中的消息 ID");
const message = { chat_id: telegramChatId, message_id: messageId };
const text = {
  text: z
    .string()
    .min(1)
    .refine((v) => v.isWellFormed() && !!v.trim() && [...v].length <= 4096)
    .meta({ maxLength: 4096, description: "纯文本，最多 4096 个字符。不会按 Markdown 或 HTML 解析" }),
  link_preview_options: z
    .strictObject({ is_disabled: z.boolean() })
    .optional()
    .describe("设置 is_disabled 控制链接预览"),
};
const idempotencyKey = z
  .string()
  .regex(/^[a-zA-Z0-9:_-]{1,100}$/)
  .optional()
  .describe("同一写入意图使用同一个键。15 分钟防重，重启后同键拒绝重发，结果未知时先核实");
const segmenter = new Intl.Segmenter();
const reaction = z.union([
  z.strictObject({
    type: z.literal("emoji"),
    emoji: z
      .string()
      .min(1)
      .max(16)
      .refine((v) => z.emoji().safeParse(v).success && [...segmenter.segment(v)].length === 1),
  }),
  z.strictObject({ type: z.literal("custom_emoji"), custom_emoji_id: z.string().regex(/^[1-9]\d{0,19}$/) }),
]);

function tool(method: TelegramMethod, description: string, fields: z.ZodRawShape) {
  const write = telegramWrites.find((w) => w === method);
  const schema = z.strictObject(write ? { ...fields, idempotency_key: idempotencyKey } : fields);
  const definition: Tool = {
    name: "telegram_" + method,
    title: "Telegram · " + telegramLabels[method],
    outputSchema: {
      type: "object",
      properties: {
        ok: { const: true },
        result: { description: "Bot API 原生结果，同键重试写操作时仅返回必要回执" },
      },
      required: ["ok", "result"],
    },
    description: "Telegram · " + description,
    inputSchema: z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Tool["inputSchema"],
    annotations: {
      readOnlyHint: !write,
      destructiveHint: write === "editMessageText" || write === "deleteMessage",
      openWorldHint: true,
      idempotentHint: !write || write === "setMessageReaction",
    },
  };
  return { method, schema, write, definition };
}

// getUpdates and getWebhookInfo belong exclusively to the connection.
const tools = [
  tool("getMe", "核验并查询当前机器人。", {}),
  tool("getChat", "查询聊天资料，含 conversation_id。只读查询也可使用公开超级群或频道的 @username。", chat),
  tool("getChatAdministrators", "查询聊天管理员，return_bots 可包含其他机器人。", {
    ...chat,
    return_bots: z.boolean().optional().describe("是否包含具有管理员权限的其他机器人"),
  }),
  tool("getChatMemberCount", "查询聊天成员数。", chat),
  tool("getChatMember", "查询指定成员。查询他人可能需要管理员权限。", { ...chat, ...user }),
  tool("getUserProfilePhotos", "查询用户头像的原生文件信息，不生成下载链接。", {
    ...user,
    offset: z.int().nonnegative().optional().describe("从第几张头像开始，0 表示最近一张"),
    limit: z.int().min(1).max(100).optional().describe("最多返回的头像数量"),
  }),
  tool("getMyCommands", "查询机器人的默认作用域命令。", {
    language_code: z
      .string()
      .regex(/^[a-z]{2}$/)
      .optional()
      .describe("两位 ISO 639-1 语言代码"),
  }),
  tool("sendMessage", "向指定聊天发送文本，可在同一聊天回复或指定话题。结果未知时勿重发。", {
    chat_id: telegramChatId,
    ...text,
    message_thread_id: messageId.optional().describe("论坛话题 ID"),
    direct_messages_topic_id: user.user_id.optional().describe("频道私信话题 ID"),
    reply_parameters: z
      .strictObject({ message_id: messageId })
      .optional()
      .describe("回复同一聊天中的指定消息"),
    disable_notification: z.boolean().optional().describe("静默发送"),
    protect_content: z.boolean().optional().describe("限制转发和保存"),
  }),
  tool("setMessageReaction", "设置一个免费表态，传空数组撤销机器人的表态。", {
    ...message,
    reaction: z.array(reaction).max(1).describe("指定一个表态，空数组撤销"),
    is_big: z.boolean().optional().describe("是否使用大动画"),
  }),
  tool("editMessageText", "编辑指定聊天中机器人的文本消息。", { ...message, ...text }),
  tool("deleteMessage", "删除一条消息，受管理员权限和时限约束，可能删除他人消息。", message),
];

function enabled(entry: (typeof tools)[number], config: TelegramConfig) {
  if (entry.write) return config.writes.includes(entry.write);
  return !config.reads || config.reads.some((name) => name === entry.method);
}

export function telegramCatalog(config?: TelegramConfig): Tool[] {
  return config ? tools.filter((t) => enabled(t, config)).map((t) => t.definition) : [];
}

// Enforce the same allowlist and strict wire parameters on both sides of invoke.
export function telegramCall(config: TelegramConfig, method: string, params: unknown) {
  const entry = tools.find((t) => t.method === method);
  if (!entry || !enabled(entry, config)) return invalid("工具不存在或未授权。");
  const parsed = entry.schema.safeParse(params);
  if (!parsed.success)
    return invalid(
      "请检查参数 " + parsed.error.issues.map((i) => i.path.join(".") || "字段").join("、") + "。",
    );
  const { idempotency_key, ...data } = parsed.data;
  if (entry.write && config.writeChatIds && !config.writeChatIds.includes(data.chat_id as number))
    return invalid("此聊天未获 Telegram 写入授权。");
  if (data.message_thread_id !== undefined && data.direct_messages_topic_id !== undefined)
    return invalid("论坛话题与频道私信话题不能同时指定。");
  const key = typeof idempotency_key === "string" ? idempotency_key : undefined;
  return { method: entry.method, write: entry.write, data, key };
}

type Result = Record<string, unknown>;
type Invoke = (method: string, params: Result) => Promise<Result>;

export class TelegramTools {
  private readonly receipts: WriteReceipts;

  constructor(
    private readonly config: TelegramConfig,
    private readonly invoke: Invoke,
    reserve?: Reserve,
  ) {
    this.receipts = new WriteReceipts(reserve);
  }

  async call(params: unknown): Promise<Result> {
    const input = z
      .strictObject({ name: z.string().startsWith("telegram_"), arguments: z.unknown() })
      .safeParse(params);
    if (!input.success) return invalid("工具调用格式错误。");
    const { method, write, data, key } = telegramCall(
      this.config,
      input.data.name.slice("telegram_".length),
      input.data.arguments,
    );
    if (!write) {
      const response = await this.invoke(method, data).catch((error) => {
        throw safeError(error);
      });
      const result = response.result;
      if (method !== "getChat" || !result || typeof result !== "object" || Array.isArray(result))
        return response;
      const { conversation_id, ...chat } = result as Result;
      const id = telegramConversation(chat.id);
      return { ...response, result: id ? { ...chat, conversation_id: id } : chat };
    }
    return this.receipts.execute(key, method, data, async () => {
      try {
        const value = await this.invoke(method, data);
        return { value, receipt: writeReceipt(method, data, value) };
      } catch (error) {
        if (error instanceof PublicError) throw error;
        throw unknownWrite();
      }
    });
  }
}
