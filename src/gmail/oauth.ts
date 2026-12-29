import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { z } from "zod";
import { PublicError } from "../errors.js";
import { withMailTimeout } from "../mail-transport.js";
import { exchange, scopes } from "./api.js";
import { clientId, secretField, type GmailLogin } from "./cache.js";

type Launch = (url: string) => void | Promise<void>;
const installed = z.object({ installed: z.object({ client_id: clientId, client_secret: secretField }) });

function readClient(path: string) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size < 1 || info.size > 64 * 1024) throw new Error();
      // 下载文件中的 auth_uri、token_uri 和 redirect_uris 均不参与请求。
      const { client_id, client_secret } = installed.parse(JSON.parse(readFileSync(fd, "utf8"))).installed;
      return { clientId: client_id, clientSecret: client_secret };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new PublicError(
      "请提供从 Google 下载的桌面应用客户端 JSON 普通文件，须包含 installed 下的客户端 ID 和密钥。",
    );
  }
}

function openBrowser(url: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
      stdio: "ignore",
      detached: true,
    });
    // 部分桌面环境直到浏览器退出才会结束启动器。
    const timer = setTimeout(() => {
      child.unref();
      resolve();
    }, 1500);
    timer.unref();
    child.once("error", () => {
      clearTimeout(timer);
      reject();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject();
    });
  });
}

function page(returned: boolean) {
  const title = returned ? "可以关闭此标签页了" : "登录未完成";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · imdot</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, sans-serif }
    body { display: grid; place-items: center; margin: 0; min-height: 100vh }
    main { margin: 1rem; padding: 2rem; border: 1px solid #80979866; border-radius: 1rem }
    h1 { font-size: 1.5rem }
  </style>
</head>
<body><main><strong>imdot · Google 登录</strong><h1>${title}</h1><p>请返回终端查看授权结果并继续设置。</p></main></body>
</html>`;
}

async function browser(id: string, launch: Launch, signal: AbortSignal) {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const reply = Promise.withResolvers<string>();
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    signal.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error();
    const host = "127.0.0.1:" + address.port;
    const redirect = "http://" + host + "/";
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: id,
      redirect_uri: redirect,
      response_type: "code",
      scope: scopes.join(" "),
      access_type: "offline",
      prompt: "consent select_account",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();

    let used = false;
    server.on("request", (req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      );
      res.setHeader("Connection", "close");
      const params = new URLSearchParams(req.url?.slice(2));
      const codes = params.getAll("code");
      const errors = params.getAll("error");
      const validCode = codes.length === 1 && /^[!-~]{1,4096}$/.test(codes[0]!) && !errors.length;
      const denied = errors.length === 1 && !codes.length;
      if (
        used ||
        req.method !== "GET" ||
        req.headers.host !== host ||
        !req.url?.startsWith("/?") ||
        params.getAll("state").length !== 1 ||
        params.get("state") !== state ||
        (!validCode && !denied)
      ) {
        res.statusCode = 400;
        res.end(page(false));
        return;
      }
      used = true;
      res.end(page(validCode));
      reply.resolve(validCode ? codes[0]! : "");
    });

    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const opened = Promise.resolve()
        .then(() => launch(url.href))
        .catch(() => {
          throw new PublicError("无法打开浏览器，请在有桌面浏览器的本机重新运行 setup。");
        });
      const [code] = await Promise.race([Promise.all([reply.promise, opened]), cancelled.promise]);
      if (!code) throw new PublicError("Google 授权被拒绝，请检查账号或组织的授权策略。");
      return { code, code_verifier: verifier, redirect_uri: redirect };
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function authorizeGmail(
  path: string,
  signal: AbortSignal = new AbortController().signal,
  launch: Launch = openBrowser,
): Promise<GmailLogin> {
  try {
    signal.throwIfAborted();
    const client = readClient(path);
    const code = await withMailTimeout(signal, 5 * 60_000, (deadline) =>
      browser(client.clientId, launch, deadline),
    );
    const grant = await withMailTimeout(signal, 30_000, (deadline) =>
      exchange({ ...client, ...code }, deadline),
    );
    signal.throwIfAborted();
    return { provider: "gmail", clientId: client.clientId, owner: grant.owner, cache: JSON.stringify(grant) };
  } catch (error) {
    if (signal.aborted) throw new PublicError("已取消本次 Google 登录，其他设置已保留。");
    if (error instanceof PublicError) throw error;
    if (error instanceof Error && error.name === "TimeoutError")
      throw new PublicError("Google 登录超时，请重新运行 setup 授权。");
    throw new PublicError("无法完成 Google 登录，请检查本机回环端口及网络。");
  }
}
