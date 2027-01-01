import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { Readable } from "node:stream";
import { createConnection } from "node:net";
import { once } from "node:events";
import { z } from "zod";
import type { Context } from "./config.js";
import { PublicError, safeError } from "./errors.js";

export const MAX_REQUEST = 512 * 1024;
export const configMismatch = "常驻进程和 MCP 配置不一致，请检查配置路径并按需重启常驻进程。";
const method = z.enum(["status", "tools/call", "events/subscribe", "events/unsubscribe"]);
const call = z.strictObject({
  method,
  params: z.unknown(),
  // Only the combined HTTP front end assigns a local sequence. Keep it outside MCP params.
  httpSeq: z.int().positive().optional(),
  grant: z
    .string()
    .regex(/^[\w-]{43}$/)
    .optional(),
});
type RemoteCall = z.infer<typeof call>;
type Result = Record<string, unknown>;

export async function readText(req: Readable, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new PublicError("请求或响应过大。", -32600, "size");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readJson(req: Readable, limit: number): Promise<unknown> {
  const text = await readText(req, limit);
  try {
    return JSON.parse(text);
  } catch {
    throw new PublicError("JSON 解析失败。", -32700);
  }
}

export function prepareDir({ dir, socket }: Pick<Context, "dir" | "socket">): void {
  if (process.platform === "win32" || Buffer.byteLength(socket) > 100) {
    throw new PublicError("请在 Linux/macOS 上使用更短的配置目录路径（Unix socket 路径不超过 100 字节）。");
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertPrivateDirectory(dir);
  } catch {
    throw new PublicError("配置旁的 .imdot 必须是当前用户独占的目录（权限 0700），不能是符号链接。");
  }
}

function assertPrivateDirectory(dir: string): void {
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) {
    throw new PublicError("拒绝向非私有的 .imdot 目录发送请求。");
  }
}

async function releaseStaleSocket(socket: string): Promise<void> {
  const stat = lstatSync(socket, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isSocket()) throw new PublicError("daemon.sock 路径已被其他文件占用。");
  const probe = createConnection(socket);
  try {
    await once(probe, "connect");
    throw new PublicError("本目录已有常驻进程，请勿重复启动。");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
    const current = lstatSync(socket, { throwIfNoEntry: false });
    if (current?.isSocket() && current.ino === stat.ino) unlinkSync(socket);
  } finally {
    probe.destroy();
  }
}

export async function listenIpc(
  ctx: Context,
  dispatch: (rpc: RemoteCall, signal: AbortSignal) => Promise<Result>,
): Promise<Server> {
  prepareDir(ctx);
  await releaseStaleSocket(ctx.socket);
  const server = createServer({ requestTimeout: 15_000 }, async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    try {
      if (req.method !== "POST" || req.url !== "/" || req.headers["x-imdot-config"] !== ctx.fingerprint) {
        throw new PublicError(configMismatch);
      }
      const input = call.safeParse(await readJson(req, MAX_REQUEST));
      if (!input.success) throw new PublicError("本地请求无效。", -32600);
      const controller = new AbortController();
      if (res.destroyed) controller.abort();
      else res.once("close", () => controller.abort());
      const result = await dispatch(input.data, controller.signal);
      res.end(JSON.stringify({ result }));
    } catch (error) {
      const { code, message, reason } = safeError(error);
      res.end(JSON.stringify({ error: { code, message, reason } }));
    }
  });
  try {
    server.listen(ctx.socket);
    await once(server, "listening");
    chmodSync(ctx.socket, 0o600);
    return server;
  } catch {
    server.close();
    throw new PublicError("无法监听本地 socket，请检查权限及重复进程。");
  }
}

const envelope = z.union([
  z.object({ result: z.record(z.string(), z.unknown()) }),
  z.object({ error: z.object({ code: z.int(), message: z.string(), reason: z.string().optional() }) }),
]);

export async function rpc(
  ctx: Context,
  method: RemoteCall["method"],
  params: unknown = {},
  grant?: string,
  httpSeq?: number,
  wait?: { signal: AbortSignal; timeoutMs: number },
): Promise<Result> {
  try {
    assertPrivateDirectory(ctx.dir);
    const socket = lstatSync(ctx.socket);
    if (!socket.isSocket() || socket.uid !== process.getuid?.() || socket.mode & 0o077) {
      throw new PublicError("拒绝连接权限或类型异常的 daemon.sock。");
    }
    const timeout = Math.max(15_000, (ctx.config.snowluma?.timeoutMs ?? 0) + 2000);
    const req = request({
      method: "POST",
      socketPath: ctx.socket,
      path: "/",
      agent: false,
      signal: wait
        ? AbortSignal.any([AbortSignal.timeout(wait.timeoutMs), wait.signal])
        : AbortSignal.timeout(timeout),
      headers: { "Content-Type": "application/json", "X-Imdot-Config": ctx.fingerprint },
    });
    // A deadline can fire after the response headers were received.
    req.on("error", () => {});
    const response = once(req, "response");
    req.end(JSON.stringify({ method, params, grant, httpSeq }));
    const [res] = await response;
    const data = envelope.parse(await readJson(res, 8 * 1024 * 1024));
    if ("result" in data) return data.result;
    throw new PublicError(data.error.message, data.error.code, data.error.reason);
  } catch (error) {
    if (error instanceof PublicError) throw error;
    throw new PublicError(
      "daemon 没有响应。请用同一配置运行 pnpm start，再用 pnpm run status 检查。已提交的写操作结果可能未知。",
    );
  }
}
