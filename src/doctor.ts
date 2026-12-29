import { secret, type Context } from "./config.js";
import { verifyEmail } from "./email.js";
import { PublicError, safeError } from "./errors.js";
import { SnowLumaConnection } from "./snowluma/connection.js";
import { toolCatalog } from "./snowluma/tools.js";

export async function doctor(ctx: Context, offline: boolean) {
  const { snowluma, mcp, mandatory } = ctx.config;
  console.log("✓ 配置有效 · " + mcp.transport + " · " + toolCatalog(snowluma).length + " 项工具");
  console.log(
    "  Mandatory Email " +
      (mandatory ? "已配置" : "关闭") +
      " · MCP Events " +
      (snowluma?.events ? "已配置" : "关闭"),
  );
  if (snowluma && (process.platform === "win32" || Buffer.byteLength(ctx.socket) > 100)) {
    throw new PublicError("请在 Linux/macOS 上选择更短的配置目录（Unix socket 路径不超过 100 字节）。");
  }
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
  if (mcp.transport === "http")
    await check("HTTP Bearer 格式", async () => {
      secret(ctx.file, mcp.bearerEnv, true);
    });
  if (snowluma) {
    await check("SnowLuma 认证与在线状态", () =>
      new SnowLumaConnection(snowluma, () => {}, ctx.file).verify(),
    );
  }
  if (mandatory)
    await check(
      mandatory.email.provider === "microsoft" ? "Microsoft 账号与发件授权" : "SMTP 连接、TLS 与登录",
      () => verifyEmail(ctx, mandatory.email),
    );
  if (failed) throw new PublicError("连接检查未全部通过，配置文件未被改动。");
  console.log("✓ 检查完成。没有发送消息、邮件或创建订阅。");
}
