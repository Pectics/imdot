import { decoderAvailable } from "./notifications/thumbnail.js";
import { secret, type Context } from "./config.js";
import { verifyEmail } from "./email.js";
import { PublicError, safeError } from "./errors.js";
import { type ClientMode, selectCustomClient } from "./oauth/probe.js";
import { grantHints } from "./snowluma/extended/index.js";
import { SnowLumaConnection } from "./snowluma/connection.js";
import { catalog } from "./catalog.js";
import { TelegramConnection } from "./telegram/connection.js";

export async function doctor(ctx: Context, offline: boolean, clientMode: ClientMode = "auto") {
  const { snowluma, telegram, mcp, mandatory } = ctx.config;
  const email = mandatory?.email;
  if (clientMode !== "auto" && !mcp.publicOrigin)
    throw new PublicError("选择 OAuth 客户端需要配置 ChatGPT 远程 OAuth 的 mcp.publicOrigin。");
  if (offline && clientMode === "provided")
    throw new PublicError("--offline 不读取凭据，请去掉 --offline 以检查 provided 客户端。");
  const { tools, events } = catalog(ctx.config);
  console.log("✓ 配置有效 · " + mcp.transport + " · " + tools.length + " 项工具");
  console.log(
    "  Mandatory Email " +
      (mandatory ? "已配置" : "关闭") +
      " · 自主通知 " +
      (ctx.config.notifications?.platforms.join("、") ?? "关闭") +
      " · MCP Events " +
      (events.length ? "已配置 " + events.length + " 项" : "关闭"),
  );
  if (events.length) console.log("  事件目录、订阅和回调排查 · imdot doctor --events");
  if (
    (snowluma || telegram || mcp.publicOrigin) &&
    (process.platform === "win32" || Buffer.byteLength(ctx.socket) > 100)
  ) {
    throw new PublicError("请在 Linux/macOS 上选择更短的配置目录（Unix socket 路径不超过 100 字节）。");
  }
  if (snowluma) for (const hint of grantHints(snowluma)) console.log("  提示 · " + hint);
  if (ctx.config.notifications?.includeMedia)
    console.log(
      decoderAvailable()
        ? "✓ 自主通知缩略图 · FFmpeg 可用"
        : "  提示 · 未找到可用的 FFmpeg，通知将保留图片、视频类型标记。",
    );
  if (offline) {
    console.log("✓ 离线检查完成，未读取凭据或连接服务。");
    return;
  }

  let failed = false;
  async function check(label: string, probe: () => Promise<void>) {
    try {
      await probe();
      console.log("✓ " + label);
    } catch (error) {
      failed = true;
      console.error("✗ " + label + " · " + safeError(error).message);
    }
  }
  if (mcp.publicOrigin)
    await check("ChatGPT OAuth 客户端", async () => {
      if (selectCustomClient(ctx, clientMode)) console.log("  已配置用户自定义 OAuth 客户端（provided）。");
      else {
        await (await import("./oauth/server.js")).checkClient();
        console.log("  已验证 ChatGPT 客户端元数据（cimd）。");
      }
    });
  else if (mcp.transport === "http")
    await check("HTTP Bearer 格式", async () => {
      secret(ctx.file, mcp.bearerEnv, true);
    });
  if (snowluma) {
    await check("SnowLuma 认证与在线状态", () =>
      new SnowLumaConnection(snowluma, () => {}, ctx.file).verify(),
    );
  }
  if (telegram) {
    await check("Telegram 机器人身份" + (telegram.polling ? "与 webhook 状态" : ""), async () => {
      const bot = new TelegramConnection(telegram, () => {}, ctx);
      try {
        await bot.verify();
      } finally {
        bot.close();
      }
    });
  }
  if (email)
    await check(
      {
        microsoft: "Microsoft 账号与发件授权",
        gmail: "Google 账号与 Gmail 发件授权",
        smtp: "SMTP 连接、TLS 与登录",
      }[email.provider],
      () => verifyEmail(ctx, email),
    );
  if (failed) throw new PublicError("连接检查未全部通过，配置文件未被改动。");
  console.log("✓ 检查完成。没有发送消息、邮件或创建订阅。");
}
