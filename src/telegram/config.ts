import { z } from "zod";
import { callbackHosts, envName } from "../config-fields.js";

export const telegramReadLabels = {
  getMe: "查看机器人身份",
  getChat: "查询聊天资料",
  getChatAdministrators: "查看管理员",
  getChatMemberCount: "查询成员数",
  getChatMember: "查询成员资料",
  getUserProfilePhotos: "查询用户头像",
  getMyCommands: "查询机器人命令",
};
export const telegramReads = Object.keys(telegramReadLabels) as (keyof typeof telegramReadLabels)[];
export const telegramWrites = [
  "sendMessage",
  "setMessageReaction",
  "editMessageText",
  "deleteMessage",
] as const;
export const telegramLabels = {
  ...telegramReadLabels,
  sendMessage: "发送文本（含回复、话题）",
  setMessageReaction: "设置或取消表态",
  editMessageText: "编辑文本",
  deleteMessage: "删除消息",
};
export const telegramWriteNames = telegramWrites.map((method) => telegramLabels[method]);

// The token is part of a URL path segment. Identity is checked separately via getMe.
export const telegramTokenPattern = /^[1-9]\d{0,15}:[A-Za-z0-9_-]{1,256}$/;
export const telegramChatId = z
  .union([
    z
      .int()
      .min(-(2 ** 52 - 1))
      .negative(),
    z
      .int()
      .positive()
      .max(2 ** 52 - 1),
  ])
  .describe("聊天数字 ID，保留负号");
export const telegramSchema = z
  .strictObject({
    botId: z
      .int()
      .positive()
      .max(2 ** 52 - 1),
    tokenEnv: envName.default("IMDOT_TELEGRAM_TOKEN"),
    reads: z
      .array(z.enum(telegramReads))
      .max(telegramReads.length)
      .optional()
      .describe("公开的原生查询，省略时全部，空数组关闭"),
    writes: z.array(z.enum(telegramWrites)).max(telegramWrites.length).default([]),
    writeChatIds: z.array(telegramChatId).min(1).max(256).optional(),
    polling: z
      .boolean()
      .default(false)
      .describe("独占消费机器人的 getUpdates 更新。若已配置 webhook 请勿开启"),
    events: z.boolean().default(false),
    callbackHosts,
  })
  .refine((config) => !config.events || config.polling, {
    path: ["events"],
    message: "Telegram 事件需要先启用 polling",
  });

export type TelegramConfig = z.infer<typeof telegramSchema>;
