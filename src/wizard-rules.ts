import { z } from "zod";
import type { Config } from "./config.js";
import type { Questions } from "./prompts.js";
import { qqId, noticeDefinitions, type Rule } from "./snowluma/filters.js";
import { telegramChatId } from "./telegram/config.js";
import { type TelegramRule } from "./telegram/events.js";

export const toId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(qqId);
const chatId = z
  .string()
  .regex(/^-?[1-9]\d*$/)
  .transform(Number)
  .pipe(telegramChatId);

export function idList(telegram = false) {
  return z
    .string()
    .transform((s) => (s ? s.split(",").map((item) => item.trim()) : []))
    .pipe(z.array(telegram ? chatId : toId).max(telegram ? 256 : 1024))
    .transform((ids) => [...new Set(ids)]);
}

const keyword = (q: Questions) =>
  q.ask("正文须包含", z.string().max(200), "按字面匹配，区分大小写，留空不限正文。", "");

async function qqRule(q: Questions): Promise<Rule> {
  const scope = await q.choose(
    "哪些消息需要通知 Dot？",
    [
      { value: "private", name: "私聊" },
      { value: "mention", name: "指定群内 @我" },
      { value: "group", name: "指定群所有消息", description: "可能产生大量邮件。" },
      { value: "notice", name: "QQ 通知", description: "撤回、戳一戳、成员变动、精华和表态等。" },
    ],
    "mention",
  );
  if (scope === "notice") {
    const name = await q.choose(
      "通知类型",
      noticeDefinitions.map((d) => ({
        value: d.name,
        name: d.description.split("。")[0]!,
        description: d.name,
      })),
    );
    const definition = noticeDefinitions.find((d) => d.name === name)!;
    const args: Record<string, unknown> = {};
    if ("group_id" in definition.filter.shape) {
      const group = await q.ask("限定群号", z.union([toId, z.literal("")]), "留空不限群号。", "");
      if (group) args.group_id = group;
    }
    const user = await q.ask(
      "限定相关成员 QQ 号",
      z.union([toId, z.literal("")]),
      "对应通知中的 user_id，留空不限。",
      "",
    );
    if (user) args.user_id = user;
    if (name === "snowluma.poke" && (await q.yes("只通知戳到我的事件？", true))) args.target_self = true;
    return definition.rule.parse({ ...definition.tag, ...args });
  }
  const groupId = scope === "private" ? undefined : await q.ask("群号", toId, "请输入正整数群号。");
  const userId = await q.ask("限定发送者 QQ 号", z.union([toId, z.literal("")]), "留空不限发送者。", "");
  const contains = await keyword(q);
  const common = { ...(userId && { user_id: userId }), ...(contains && { contains }) };
  if (groupId)
    return {
      message_type: "group",
      group_id: groupId,
      ...(scope === "mention" && { at_self: true }),
      ...common,
    };
  return { message_type: "private", ...common };
}

async function botRule(q: Questions): Promise<TelegramRule> {
  const telegram = await q.choose("Telegram 通知类型", [
    { value: "message", name: "新消息" },
    { value: "edited_message", name: "编辑消息" },
    { value: "channel_post", name: "频道新帖" },
    { value: "edited_channel_post", name: "编辑频道帖" },
  ]);
  const chat_id = await q.ask("Telegram 聊天 ID", chatId, "填写目标聊天或频道的数字 ID，保留负号。");
  const sender = await q.ask(
    "限定发送者 ID",
    z.union([toId, z.literal("")]),
    "留空不限发送者，匿名或频道代发时无用户 ID。",
    "",
  );
  const contains = await keyword(q);
  const fields = { chat_id, ...(sender && { from_id: sender }), ...(contains && { contains }) };
  if (telegram === "message" || telegram === "edited_message") {
    const replies = await q.yes("只通知回复此机器人的消息？");
    return { telegram, ...fields, ...(replies && { reply_to_bot: true }) };
  }
  return { telegram, ...fields };
}

export async function ownerRules(q: Questions, config: Config) {
  const rules: NonNullable<Config["mandatory"]>["rules"] = [];
  do {
    const bot =
      config.telegram?.polling &&
      (!config.snowluma ||
        (await q.choose("规则所属平台", [
          { value: "qq", name: "QQ · SnowLuma" },
          { value: "telegram", name: "Telegram Bot API" },
        ])) === "telegram");
    rules.push(bot ? await botRule(q) : await qqRule(q));
  } while (rules.length < 128 && (await q.yes("继续添加规则？")));
  return rules;
}
