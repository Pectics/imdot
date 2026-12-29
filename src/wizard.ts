import { Draft } from "./wizard-draft.js";
import { emailSetup } from "./wizard-email.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { styleText } from "node:util";
import { z } from "zod";
import {
  bearerPattern,
  hostName,
  loadConfig,
  parseConfig,
  publicOrigin,
  snowTokenPattern,
  wsUrl,
  writes,
  type Config,
} from "./config.js";
import { envPath } from "./credentials.js";
import { doctor } from "./doctor.js";
import { PublicError, safeError } from "./errors.js";
import { httpEndpoint } from "./mcp.js";
import { toPort, Questions } from "./prompts.js";
import { readLabels, reads, writeNames } from "./snowluma/actions.js";
import {
  telegramReadLabels,
  telegramReads,
  telegramTokenPattern,
  telegramWriteNames,
  telegramWrites,
} from "./telegram/config.js";
import { idList, ownerRules, toId } from "./wizard-rules.js";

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
  if (changed) console.log("  登录账号变更，请重新选择写权限，并核对通知规则和目标。");
  const enabled = await q.multi(
    "允许的写操作（不选即只读）",
    writes.map((value, i) => ({ value, name: writeNames[i]! })),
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
) {
  const mode = await q.choose(
    "可查询的原生动作",
    [
      { value: "all", name: "全部只读工具", description: "包括升级后新增的只读工具。" },
      { value: "select", name: "逐项选择", description: "仅公开勾选的工具，升级时保持范围。" },
      { value: "none", name: "不公开读取工具", description: "平台核验、已授权的写操作和通知仍独立运行。" },
    ],
    current === undefined ? "all" : current.length ? "select" : "none",
  );
  if (mode === "all") return undefined;
  if (mode === "none") return [];
  return q.multi(
    "允许读取的内容",
    names.map((value) => ({ value, name: labels[value] + " · " + value })),
    current ?? [],
  );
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
  if (changed) console.log("  机器人变更，请重新选择写权限，并核对通知规则和目标。");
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
  const required = draft.config.mandatory?.rules.some((rule) => "telegram" in rule);
  if (required) console.log("  已有 Telegram 邮件规则，需保持长轮询。可在重新设置规则或关闭邮件后停用。");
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
    if (await q.yes("启用所有者指定的邮件通知？")) await emailSetup(q, draft);
  }
}

async function review(q: Questions, draft: Draft): Promise<boolean> {
  const config = draft.config;
  let editing = !!draft.original;
  for (;;) {
    const qq = config.snowluma;
    const email = config.mandatory?.email;
    heading("核对配置");
    console.log(
      "  MCP    " +
        config.mcp.transport +
        (config.mcp.transport === "http" ? " · 127.0.0.1:" + config.mcp.port : ""),
    );
    console.log(
      "  QQ     " +
        (qq
          ? (qq.selfId ?? "自动识别") + " · " + (qq.writes.length ? qq.writes.length + " 项写权限" : "只读")
          : "未接入"),
    );
    if (qq) console.log("  QQ 读取  " + (qq.reads?.length ?? reads.length) + " 项");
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
        ...(qq || bot?.polling ? [{ value: "email" as const, name: "配置邮件或重新授权" }] : []),
        ...(qq || bot
          ? [
              {
                value: "remove" as const,
                name: "移除平台",
                description: "同时移除对应邮件规则。保留凭证和私有状态文件。",
              },
            ]
          : []),
        ...(email
          ? [
              { value: "rules" as const, name: "重新设置邮件规则" },
              { value: "disable" as const, name: "关闭邮件通知" },
            ]
          : []),
        { value: "cancel", name: "放弃修改并退出" },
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
        if (qq) qq.reads = await selectReads(q, reads, readLabels, qq.reads);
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
        if (which === "back" || !(await q.yes("确认停用该平台并移除相关邮件规则？"))) break;
        delete config[which];
        if (config.mandatory) {
          config.mandatory.rules = config.mandatory.rules.filter((rule) =>
            which === "telegram" ? !("telegram" in rule) : "telegram" in rule,
          );
          if (!config.mandatory.rules.length) {
            config.mandatory = undefined;
            draft.login = undefined;
          }
        }
        break;
      }
      case "events":
        await setupEvents(q, config.snowluma!);
        break;
      case "email":
        await emailSetup(q, draft);
        break;
      case "rules":
        config.mandatory!.rules = await ownerRules(q, config);
        break;
      case "disable":
        config.mandatory = undefined;
        draft.login = undefined;
        break;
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
          "在 ChatGPT 添加上述 MCP 地址，等待自动发现，选择 OAuth 和 CIMD。基础权限范围分两行填 imdot 和 offline_access。",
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
