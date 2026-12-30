import { defaultTimeZone } from "./notifications/display.js";
import { Draft } from "./wizard-draft.js";
import { emailSetup, mailboxSetup, setupRules } from "./wizard-email.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { styleText } from "node:util";
import { z } from "zod";
import {
  bearerPattern,
  digestIncludesText,
  hostName,
  loadConfig,
  notificationEmail,
  parseConfig,
  publicOrigin,
  snowTokenPattern,
  timeZone,
  wsUrl,
  type Config,
  type EmailConfig,
  type NotificationPlatform,
} from "./config.js";
import { envPath } from "./credentials.js";
import { doctor } from "./doctor.js";
import { PublicError, safeError } from "./errors.js";
import { httpEndpoint } from "./mcp.js";
import { toPort, Questions } from "./prompts.js";
import { reads } from "./snowluma/actions.js";
import { qqChoices } from "./wizard-qq.js";
import {
  allReads,
  allReadLabels,
  allWrites,
  allWriteNames,
  effectiveGrants,
  grantHints,
} from "./snowluma/extended/index.js";
import {
  telegramReadLabels,
  telegramReads,
  telegramTokenPattern,
  telegramWriteNames,
  telegramWrites,
} from "./telegram/config.js";
import { idList, toId } from "./wizard-rules.js";

function heading(title: string) {
  console.log("\n" + styleText(["bold", "cyan"], title));
}

async function setupMcp(q: Questions, draft: Draft) {
  const { mcp } = draft.config;
  const mode = await q.choose(
    "MCP 接入方式",
    [
      { value: "stdio", name: "stdio", description: "由本机 MCP 客户端启动。" },
      {
        value: "http",
        name: "Streamable HTTP",
        description: "pnpm start 自动监听 127.0.0.1，使用独立 Bearer。",
      },
      {
        value: "chatgpt",
        name: "ChatGPT · 远程 OAuth",
        description: "使用独立 HTTPS 域名和本机配对码，需反向代理。",
      },
    ],
    mcp.publicOrigin ? "chatgpt" : mcp.transport,
  );
  mcp.transport = mode === "stdio" ? "stdio" : "http";
  mcp.publicOrigin =
    mode === "chatgpt"
      ? await q.ask(
          "公网 HTTPS 域名",
          publicOrigin,
          "例如 https://dot.example.com，不含 /mcp 或查询参数。",
          mcp.publicOrigin,
        )
      : undefined;
  if (mcp.transport === "http") {
    mcp.port = await q.ask("本机监听端口", toPort, "范围 1–65535。", String(mcp.port));
    if (mcp.publicOrigin) return;
    await draft.credential(
      q,
      "HTTP Bearer",
      mcp.bearerEnv,
      bearerPattern,
      "请粘贴至少 32 个随机字符，不含 Bearer 前缀。",
      true,
    );
  }
}

function accountChanged(draft: Draft, platform: NotificationPlatform) {
  console.log("  账号变更，请重新选择写权限，并核对保留的强制通知规则和目标。");
  const { notifications } = draft.config;
  if (!notifications?.platforms.includes(platform)) return;
  draft.setNotifications(notificationEmail(draft.config)!, {
    platforms: notifications.platforms.filter((name) => name !== platform),
  });
  console.log("  已关闭该平台的自主通知。可在核对配置时为新账号重新开启。");
}

async function setupQQ(q: Questions, draft: Draft) {
  const old = draft.config.snowluma;
  heading("SnowLuma · 正向 WebSocket");
  const url = await q.ask(
    "WS 地址",
    wsUrl,
    "本机可用 ws://127.0.0.1:3001/，远程使用 wss://域名/ws，不含密码、查询参数或片段。",
    old?.url ?? "ws://127.0.0.1:3001/",
  );
  const selfId = await q.ask(
    "SnowLuma 登录的 QQ 号",
    toId,
    "用于核对登录账号及识别 @本人。",
    old?.selfId?.toString(),
  );
  const tokenEnv = old?.tokenEnv ?? "IMDOT_SNOWLUMA_TOKEN";
  const tokenFile =
    old?.tokenFile && (await q.yes("继续使用原有令牌文件？", true)) ? old.tokenFile : undefined;
  if (!tokenFile)
    await draft.credential(
      q,
      "SnowLuma 访问令牌",
      tokenEnv,
      snowTokenPattern,
      "请粘贴不含 Bearer 前缀的访问令牌，长度不超过 4096 个可见 ASCII 字符。",
    );
  const changed = old && old.selfId !== selfId;
  if (changed) accountChanged(draft, "snowluma");
  const enabled = await qqChoices(
    q,
    "允许的写操作（不选即只读）",
    allWrites.map((value, i) => ({ value, name: allWriteNames[i]! })),
    changed ? [] : (old?.writes ?? []),
  );
  draft.config.snowluma = {
    url,
    selfId,
    ...(tokenFile ? { tokenFile } : { tokenEnv }),
    reads: old?.reads,
    writes: enabled,
    writeTargets: old?.writeTargets,
    timeoutMs: old?.timeoutMs ?? 10_000,
    events: old?.events ?? true,
    callbackHosts: old?.callbackHosts,
  };
}

async function setupEvents(q: Questions, platform: NonNullable<Config["snowluma"] | Config["telegram"]>) {
  platform.events = await q.yes("允许 Agent 使用 MCP Events？", platform.events);
  if (!platform.events) return;
  const hosts = await q.ask(
    "限制回调域名",
    z
      .string()
      .transform((v) => (v ? v.split(",").map((h) => h.trim()) : []))
      .pipe(z.array(hostName).max(32)),
    "用半角逗号分隔完整域名，留空允许通过验证的公网 HTTPS 回调。",
    platform.callbackHosts?.join(",") ?? "",
  );
  platform.callbackHosts = hosts.length ? hosts : undefined;
}

async function selectReads<T extends string>(
  q: Questions,
  names: T[],
  labels: Record<T, string>,
  current?: T[],
  defaults?: T[],
) {
  const mode = await q.choose(
    "可查询的原生动作",
    [
      defaults
        ? {
            value: "all",
            name: "基础只读工具",
            description: "保留原有 " + defaults.length + " 项，不开放扩展读取。",
          }
        : { value: "all", name: "全部只读工具", description: "包括升级后新增的只读工具。" },
      { value: "select", name: "逐项选择", description: "仅公开勾选的工具，升级时保持范围。" },
      { value: "none", name: "不公开读取工具", description: "平台核验、已授权的写操作和通知仍独立运行。" },
      ...(defaults
        ? [
            {
              value: "extended" as const,
              name: "全部当前只读工具",
              description: "包含申请、媒体和空间等扩展读取，升级时保持范围。",
            },
          ]
        : []),
    ],
    current === undefined ? "all" : current.length ? "select" : "none",
  );
  if (mode === "all") return undefined;
  if (mode === "none") return [];
  if (mode === "extended") return [...names];
  const choices = names.map((value) => ({ value, name: labels[value] + " · " + value }));
  return defaults
    ? qqChoices(q, "允许读取的内容", choices, current ?? defaults)
    : q.multi("允许读取的内容", choices, current ?? []);
}

async function qqTargets(q: Questions, config: Config) {
  const qq = config.snowluma!;
  const old = qq.writeTargets;
  if (!(await q.yes("将写操作限制在指定群聊或私聊？", true))) {
    qq.writeTargets = undefined;
    return;
  }
  const groups = await q.ask(
    "可写入的群号",
    idList(),
    "用半角逗号分隔，留空禁止群写入。",
    old?.groups.join(",") ?? "",
  );
  const users = await q.ask(
    "可写入的私聊 QQ 号",
    idList(),
    "用半角逗号分隔，留空禁止私聊写入。",
    old?.users.join(",") ?? "",
  );
  qq.writeTargets = { groups, users };
}

async function setupTelegram(q: Questions, draft: Draft) {
  const old = draft.config.telegram;
  heading("Telegram · Bot API");
  const tokenEnv = old?.tokenEnv ?? "IMDOT_TELEGRAM_TOKEN";
  const credential = await draft.credential(
    q,
    "BotFather 签发的机器人令牌",
    tokenEnv,
    telegramTokenPattern,
    "请粘贴完整的数字 ID:令牌，不带 bot 前缀。",
  );
  const botId = Number(credential.split(":")[0]);
  if (!Number.isSafeInteger(botId) || botId <= 0 || botId >= 2 ** 52)
    throw new PublicError("无法从 Telegram 令牌确认机器人 ID，请核对凭据及进程环境。");
  console.log("  机器人 ID  " + botId);
  const changed = old && old.botId !== botId;
  if (changed) accountChanged(draft, "telegram");
  const enabled = await q.multi(
    "允许的写操作（不选即只读）",
    telegramWrites.map((value, i) => ({ value, name: telegramWriteNames[i]! })),
    changed ? [] : (old?.writes ?? []),
  );
  const ids = enabled.length
    ? await q.ask(
        "限制可写入的聊天 ID",
        idList(true),
        "用半角逗号分隔，保留负号，留空不限制目标。",
        old?.writeChatIds?.join(",") ?? "",
      )
    : old?.writeChatIds;
  console.log("  长轮询会消费此机器人的更新。仅在没有其他消费者或 webhook 时启用。");
  const required =
    draft.config.mandatory?.rules.some((rule) => "telegram" in rule) ||
    draft.config.notifications?.platforms.includes("telegram");
  if (required) console.log("  需保持长轮询。停用前请先移除 Telegram 强制规则并关闭该平台的自主通知。");
  const polling = required || (await q.yes("独占接收 Telegram 更新？", old?.polling));
  draft.config.telegram = {
    botId,
    tokenEnv,
    reads: old?.reads,
    writes: enabled,
    writeChatIds: ids?.length ? ids : undefined,
    polling,
    events: polling && !!old?.events,
    callbackHosts: old?.callbackHosts,
  };
  if (polling) await setupEvents(q, draft.config.telegram);
}

async function firstSetup(q: Questions, draft: Draft) {
  heading("接入方式");
  const platform = await q.choose("IM 平台", [
    { value: "qq", name: "QQ · SnowLuma", description: "通过已授权的正向 WebSocket 连接。" },
    { value: "none", name: "暂不接入平台", description: "先验证空 MCP 服务。" },
    { value: "telegram", name: "Telegram · Bot API" },
    { value: "both", name: "QQ 和 Telegram" },
  ]);
  await setupMcp(q, draft);
  if (platform === "none") return;
  if (platform !== "telegram") {
    await setupQQ(q, draft);
    if (q.interactive && draft.config.snowluma!.writes.length) await qqTargets(q, draft.config);
    await setupEvents(q, draft.config.snowluma!);
  }
  if (platform !== "qq") await setupTelegram(q, draft);
  if (draft.config.snowluma || draft.config.telegram?.polling) {
    heading("独立通知");
    if (q.interactive) console.log("  仅需 Dot 自主通知时，请在下项选「否」，再到核对菜单末项选择平台。");
    if (await q.yes("启用所有者指定的邮件通知？")) await emailSetup(q, draft);
  }
}

const notificationScope = "  仅管理 imdot 邮件通知，不更改 QQ、Telegram 的原生通知设置或 MCP Events。";

function mailPrivacy(email: EmailConfig) {
  const preview = email.includeText ? "已开启 · 邮件含聊天内容片段" : "关闭 · 邮件仍含来源、时间等信息";
  const copy = email.sentCopy === "bcc-owner" ? "额外密送给自己" : "由服务商管理";
  return "邮箱默认正文预览  " + preview + " · 发件副本" + copy;
}

async function setupNotifications(q: Questions, draft: Draft) {
  const { snowluma, telegram, notifications } = draft.config;
  const current = notificationEmail(draft.config);
  heading("Dot 自主通知");
  console.log("  默认范围为所选平台所有会话的全部入站消息。Dot 可设置免打扰。");
  console.log(notificationScope);
  if (draft.config.mcp.publicOrigin) console.log("  改变自主通知平台或收件 Dot 后，远端连接需要重新配对。");
  if (draft.config.mandatory) console.log("  自主通知独立于强制规则，关闭后强制规则仍有效。");
  if (current) console.log("  沿用当前邮箱。" + mailPrivacy(current));
  if (!snowluma?.selfId) console.log("  QQ 需先配置登录 QQ 号。");
  if (!telegram?.polling) console.log("  Telegram 需先开启长轮询。");
  const platforms = await q.multi(
    "开启自主通知的平台（全不选即关闭）",
    [
      ...(snowluma?.selfId ? [{ value: "snowluma" as const, name: "QQ · " + snowluma.selfId }] : []),
      ...(telegram?.polling ? [{ value: "telegram" as const, name: "Telegram · " + telegram.botId }] : []),
    ],
    notifications?.platforms ?? [],
  );
  if (!platforms.length && !notifications) return;
  const email = current ?? (await mailboxSetup(q, draft));
  if (email) draft.setNotifications(email, { platforms });
}

async function review(q: Questions, draft: Draft): Promise<boolean> {
  const config = draft.config;
  let editing = !!draft.original;
  for (;;) {
    const qq = config.snowluma;
    const active = qq && effectiveGrants(qq);
    const email = notificationEmail(config);
    heading("核对配置");
    console.log(
      "  MCP    " +
        config.mcp.transport +
        (config.mcp.transport === "http" ? " · 127.0.0.1:" + config.mcp.port : ""),
    );
    console.log(
      "  QQ     " +
        (qq
          ? (qq.selfId ?? "自动识别") +
            " · " +
            (active?.writes.length ? active.writes.length + " 项写权限" : "只读")
          : "未接入"),
    );
    if (active) console.log("  QQ 读取  " + active.reads.length + " 项");
    if (qq) for (const hint of grantHints(qq)) console.log("  提示 · " + hint);
    if (config.mcp.publicOrigin) console.log("  OAuth  " + config.mcp.publicOrigin + "/mcp");
    if (qq?.writeTargets)
      console.log(
        "  写入   限定 " +
          qq.writeTargets.groups.length +
          " 个群和 " +
          qq.writeTargets.users.length +
          " 位好友",
      );
    const bot = config.telegram;
    const unavailable = qq?.selfId || bot?.polling ? undefined : "请先设置登录 QQ 号或开启 Telegram 长轮询";
    console.log(
      "  Telegram  " +
        (bot
          ? bot.botId +
            " · 读取 " +
            (bot.reads?.length ?? telegramReads.length) +
            " 项 · " +
            (bot.writes.length ? bot.writes.length + " 项写权限" : "只读") +
            (bot.polling ? " · 长轮询" : "")
          : "未接入"),
    );
    console.log(
      "  事件   " + ([qq?.events && "QQ", bot?.events && "Telegram"].filter(Boolean).join("、") || "关闭"),
    );
    console.log("  邮件   " + (email ? email.provider + " · " + email.owner + " → " + email.dot : "关闭"));
    if (email) console.log("  " + mailPrivacy(email));
    console.log(
      "  强制通知  " + (config.mandatory ? config.mandatory.rules.length + " 条所有者规则" : "关闭"),
    );
    const platforms = config.notifications?.platforms.map((name) =>
      name === "snowluma" ? "QQ" : "Telegram",
    );
    console.log(
      "  自主通知  " +
        (platforms
          ? "已开启 · " + platforms.join("、") + " · 默认通知所有会话的全部入站消息"
          : "关闭 · " + (unavailable ?? "可在菜单末项选择平台")),
    );
    if (config.notifications) {
      const mode = digestIncludesText(config) ? "已开启 · 每条最多 50 字" : "关闭 · 仍显示消息类型和来源";
      const inherited = config.notifications.includeText === undefined;
      console.log("  自主通知正文预览  " + mode + (inherited ? "（沿用邮箱设置）" : "（单独设置）"));
      if (digestIncludesText(config)) console.log("  正文预览包含昵称、会话名称和合并转发卡片的前 4 行。");
      console.log(
        "  自主通知缩略图  " +
          (config.notifications.includeMedia ? "已开启 · 每封最多 4 张" : "关闭") +
          " · 显示时区 " +
          (config.notifications.timeZone ?? defaultTimeZone),
      );
      console.log(notificationScope);
    }
    const action = await q.choose(
      "下一步",
      [
        { value: "check", name: "保存并检查连接", description: "校验授权，不发消息或邮件。" },
        { value: "save", name: "仅保存配置" },
        { value: "mcp", name: "修改 MCP 接入方式" },
        { value: "qq", name: qq ? "修改 QQ 连接与权限" : "接入 QQ" },
        { value: "telegram", name: bot ? "修改 Telegram 连接与权限" : "接入 Telegram" },
        ...(qq ? [{ value: "reads" as const, name: "选择 QQ 只读工具" }] : []),
        ...(bot ? [{ value: "botReads" as const, name: "选择 Telegram 只读工具" }] : []),
        ...(qq ? [{ value: "events" as const, name: "修改 QQ 事件订阅设置" }] : []),
        ...(qq?.writes.length ? [{ value: "targets" as const, name: "限制 QQ 写入目标" }] : []),
        ...(qq || bot?.polling
          ? [
              {
                value: "email" as const,
                name: email ? "配置邮件或重新授权" : "配置邮件和强制通知规则",
                description: "设置共用发件邮箱、默认正文预览和发件副本。自主通知可以单独设置预览。",
                disabled: unavailable,
              },
            ]
          : []),
        ...(qq || bot
          ? [
              {
                value: "remove" as const,
                name: "移除平台",
                description: "同时移除该平台的强制规则和自主通知。保留凭证和私有状态文件。",
              },
            ]
          : []),
        ...(email
          ? [
              {
                value: "rules" as const,
                name: config.mandatory ? "重新设置强制通知规则" : "添加强制通知规则",
              },
            ]
          : []),
        ...(config.mandatory ? [{ value: "disable" as const, name: "关闭强制通知并移除规则" }] : []),
        { value: "cancel", name: "放弃修改并退出" },
        ...(config.notifications
          ? [
              {
                value: "digestPreview" as const,
                name: "单独设置自主通知正文预览",
                description: "控制昵称、会话名称、聊天片段和转发卡片。强制邮件保持原有设置。",
              },
              {
                value: "digestMedia" as const,
                name: "设置自主通知图片和视频缩略图",
                description: "独立于正文预览。开启后，邮件和发件副本会带小图，需安装 FFmpeg。",
              },
              {
                value: "digestTimeZone" as const,
                name: "设置自主通知显示时区",
              },
            ]
          : []),
        {
          value: "notifications",
          name: "开启或关闭 Dot 自主通知（多选平台）",
          disabled: unavailable,
        },
      ],
      editing ? "mcp" : "save",
    );
    editing = false;
    switch (action) {
      case "save":
      case "check":
        try {
          parseConfig(config);
          return action === "check";
        } catch (error) {
          console.error("✗ " + safeError(error).message);
          break;
        }
      case "mcp":
        await setupMcp(q, draft);
        break;
      case "qq":
        await setupQQ(q, draft);
        break;
      case "telegram":
        await setupTelegram(q, draft);
        break;
      case "reads":
        if (qq) qq.reads = await selectReads(q, allReads, allReadLabels, qq.reads, reads);
        break;
      case "botReads":
        if (bot) bot.reads = await selectReads(q, telegramReads, telegramReadLabels, bot.reads);
        break;
      case "targets":
        await qqTargets(q, config);
        break;
      case "remove": {
        const which = await q.choose(
          "移除哪个平台？",
          [
            ...(qq ? [{ value: "snowluma" as const, name: "QQ" }] : []),
            ...(bot ? [{ value: "telegram" as const, name: "Telegram" }] : []),
            { value: "back", name: "返回" },
          ],
          "back",
        );
        if (which === "back" || !(await q.yes("确认停用该平台并移除对应的强制规则和自主通知？"))) break;
        delete config[which];
        if (email)
          draft.setNotifications(email, {
            rules: config.mandatory?.rules.filter((rule) =>
              which === "telegram" ? !("telegram" in rule) : "telegram" in rule,
            ),
            platforms: config.notifications?.platforms.filter((platform) => platform !== which),
          });
        break;
      }
      case "events":
        await setupEvents(q, config.snowluma!);
        break;
      case "email":
        await emailSetup(q, draft);
        break;
      case "rules":
        await setupRules(q, draft, email!);
        break;
      case "disable":
        draft.setNotifications(email!, { rules: [] });
        break;
      case "notifications":
        await setupNotifications(q, draft);
        break;
      case "digestMedia": {
        const settings = config.notifications!;
        console.log("  会从启用的平台读取图片和视频预览，转成小图附在发往 Dot 的邮件中。");
        console.log("  即使关闭正文预览，缩略图也可能含有文字。服务商或密送收件人可能保留副本。");
        settings.includeMedia = await q.yes("附带图片缩略图和视频封面？", settings.includeMedia ?? false);
        break;
      }
      case "digestTimeZone": {
        const settings = config.notifications!;
        settings.timeZone = await q.ask(
          "自主通知显示时区",
          timeZone,
          "输入时区名，例如 Asia/Shanghai、Asia/Tokyo 或 UTC。",
          settings.timeZone ?? defaultTimeZone,
        );
        break;
      }
      case "digestPreview": {
        const settings = config.notifications!;
        const value = await q.choose(
          "自主通知正文预览",
          [
            { value: "inherit", name: "沿用邮箱设置" },
            {
              value: "on",
              name: "开启 · 每条最多 50 字",
              description: "通知和发件副本会带会话名称、昵称、聊天片段及转发卡片的前 4 行。",
            },
            { value: "off", name: "关闭 · 隐藏名称、正文和转发卡片，缩略图单独设置" },
          ],
          settings.includeText === undefined ? "inherit" : settings.includeText ? "on" : "off",
        );
        if (value === "inherit") delete settings.includeText;
        else settings.includeText = value === "on";
        break;
      }
      case "cancel":
        throw new PublicError("已取消，当前修改未保存。");
    }
  }
}

export async function wizard(filename: string) {
  const file = resolve(filename);
  if (file === envPath(file)) throw new PublicError("配置文件不能与 .env 同名。");
  heading("imdot  ·  I'm Dot. Everywhere.");
  console.log("  凭证可直接粘贴，输入时隐藏。文本项输入 ? 查看帮助，Ctrl+C 取消。");
  const q = new Questions();
  try {
    let draft = new Draft(file);
    if (draft.original !== undefined) {
      if (!q.interactive || !(await q.yes("配置已存在，进入修改模式？")))
        throw new PublicError("配置已存在，未覆盖。");
    } else await firstSetup(q, draft);
    for (;;) {
      const probe = q.interactive ? await review(q, draft) : await q.yes("保存后检查连接？");
      draft.save();
      const ctx = loadConfig(file);
      const { snowluma, telegram, mcp } = ctx.config;
      const path = "'" + file.replaceAll("'", "'\\''") + "'";
      const configArg = file === resolve("imdot.json") ? "" : " -c " + path;
      const source = resolve("dist") === import.meta.dirname && existsSync("src/cli.ts");
      const command = (name: string) =>
        source
          ? name === "start"
            ? "pnpm start"
            : "pnpm run " + name
          : resolve("dist") === import.meta.dirname
            ? "node dist/cli.js " + name
            : "imdot " + name;
      if (snowluma || telegram || mcp.transport === "http")
        console.log("启动服务  " + command("start") + configArg);
      if (mcp.publicOrigin) {
        console.log("ChatGPT MCP 地址  " + mcp.publicOrigin + "/mcp");
        console.log(
          "请将该域名通过 HTTPS 反向代理到 http://127.0.0.1:" + mcp.port + "，配置见 docs/chatgpt.md。",
        );
        console.log(
          "保持服务运行，另开终端检查公网入口  " +
            command("doctor") +
            configArg +
            " --remote --client-mode cimd",
        );
        console.log(
          "在 ChatGPT 添加上述 MCP 地址，等待自动发现，选择 OAuth 和 CIMD。基础授权范围填 imdot，默认长期有效，直到撤销。",
        );
        console.log("在自己的域名打开授权页后再生成配对码  " + command("pair") + configArg);
      } else if (mcp.transport === "http") {
        console.log("MCP 地址  " + httpEndpoint(mcp.port));
        console.log("客户端认证  Bearer 令牌取自 " + mcp.bearerEnv);
      } else {
        console.log(
          "MCP 客户端启动命令  " + (source ? "node dist/cli.js mcp" : command("mcp")) + " -c " + path,
        );
      }
      if (snowluma || telegram) console.log("查看状态  " + command("status") + configArg);
      console.log("连接检查  " + command("doctor") + configArg);
      console.log("图文配置见 docs/setup.md，客户端接入和常驻部署见 docs/deployment.md。\n");
      for (;;) {
        try {
          await doctor(ctx, !probe);
          return;
        } catch (error) {
          if (!q.interactive) throw error;
          const action = await q.choose("连接检查未通过，配置已保存", [
            { value: "edit", name: "返回修改" },
            { value: "retry", name: "重试检查" },
            { value: "exit", name: "保留配置并退出" },
          ]);
          if (action === "exit") throw error;
          if (action === "edit") break;
        }
      }
      draft = new Draft(file);
    }
  } catch (error) {
    if (error instanceof Error && error.name === "ExitPromptError")
      throw new PublicError("已取消，当前修改未保存。");
    throw error;
  } finally {
    q.close();
  }
}
