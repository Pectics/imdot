import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { PublicClientApplication, type AuthenticationResult } from "@azure/msal-node";
import { z } from "zod";
import type { Context, MicrosoftConfig } from "./config.js";
import { commit, readLocal, setting, type Update } from "./credentials.js";
import { PublicError } from "./errors.js";
import { prepareDir } from "./ipc.js";
import { microsoftPage } from "./microsoft-page.js";

// imdot's public Entra registration. Desktop and device flows use no client secret.
export const bundledClientId = "0b28f062-9306-47f7-ac8d-34cc3f3d947c";
export const cacheKeyName = "IMDOT_MICROSOFT_CACHE_KEY";
const scopes = ["Mail.Send", "offline_access", "email"];
const reauthorize = () => new PublicError("Microsoft 授权失效或缓存不可用，请重新运行 setup 授权。");

function client(clientId: string) {
  return new PublicClientApplication({
    auth: { clientId, authority: "https://login.microsoftonline.com/common" },
  });
}

function openBrowser(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
      stdio: "ignore",
      detached: true,
    });
    const failed = () => reject(new PublicError("无法打开浏览器，请改用设备码登录。"));
    child.once("error", failed);
    child.once("exit", (code) => (code === 0 ? resolve() : failed()));
    // Some desktop openers live until the entire browser exits.
    const timer = setTimeout(() => {
      child.unref();
      resolve();
    }, 1500);
    timer.unref();
  });
}

function checkGrant(result: AuthenticationResult | null) {
  if (!result?.account || !result.accessToken) throw reauthorize();
  if (
    !result.scopes.some((s) =>
      ["mail.send", "https://graph.microsoft.com/mail.send"].includes(s.toLowerCase()),
    )
  )
    throw new PublicError("Microsoft 未授予 Mail.Send 发件权限，请重新授权或联系组织管理员。");
  return result.account;
}

function authError(error: unknown): PublicError {
  if (error instanceof PublicError) return error;
  const code = (error as { errorCode?: string })?.errorCode;
  switch (code) {
    case "invalid_client":
    case "unauthorized_client":
      return new PublicError("请检查 Microsoft 应用 ID、支持的账号类型及公共客户端设置。");
    case "authorization_declined":
    case "access_denied":
      return new PublicError("Microsoft 授权被拒绝，请检查账号或组织的授权策略。");
    case "invalid_grant":
    case "interaction_required":
    case "consent_required":
    case "login_required":
      return reauthorize();
    default:
      return new PublicError("无法取得 Microsoft 发件授权，请检查网络、应用注册及登录状态。");
  }
}

export async function authorizeMicrosoft(
  clientId: string,
  method: "browser" | "device",
  launch = openBrowser,
) {
  const app = client(clientId);
  try {
    const result =
      method === "browser"
        ? await app.acquireTokenInteractive({
            scopes,
            openBrowser: launch,
            prompt: "select_account",
            successTemplate: microsoftPage("returned"),
            errorTemplate: microsoftPage("error"),
          })
        : await app.acquireTokenByDeviceCode({
            scopes,
            deviceCodeCallback: ({ verificationUri, userCode, deviceCode }) => {
              // MSAL Node also invokes this callback for a rejected device-code request.
              if (!verificationUri || !userCode || !deviceCode)
                throw new PublicError(
                  "Microsoft 未签发设备码。请核对应用程序（客户端）ID、支持的账号类型和「允许公共客户端流」设置。",
                );
              console.log(
                "\n  在浏览器中打开 " + verificationUri + "\n  输入一次性代码  " + userCode + "\n  等待授权…",
              );
            },
          });
    const account = checkGrant(result);
    const claims = result?.idTokenClaims as { email?: string; preferred_username?: string };
    const owner = [claims?.email, account.username, claims?.preferred_username].find(
      (v) => z.email().safeParse(v).success,
    );
    if (!owner) throw new PublicError("无法确认发件邮箱，请选择已开通邮箱的 Microsoft 账号。");
    return {
      provider: "microsoft" as const,
      clientId,
      accountId: account.homeAccountId,
      owner,
      cache: app.getTokenCache().serialize(),
    };
  } catch (error) {
    throw authError(error);
  }
}
export type Login = Awaited<ReturnType<typeof authorizeMicrosoft>>;

type Identity = Pick<MicrosoftConfig, "clientId" | "accountId">;
type Storage = Pick<Context, "dir" | "socket">;
function cachePath(ctx: Storage, identity: Identity) {
  prepareDir(ctx);
  const id = createHash("sha256")
    .update(JSON.stringify([identity.clientId, identity.accountId]))
    .digest("hex");
  return join(ctx.dir, "microsoft-" + id + ".enc");
}

function cacheKey(key?: string) {
  if (!key || !/^[\w-]{43}$/.test(key)) throw reauthorize();
  return Buffer.from(key, "base64url");
}

export function encryptedCache(ctx: Storage, identity: Identity, data: string, key: string): Update {
  const path = cachePath(ctx, identity);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cacheKey(key), iv);
  const ciphertext = Buffer.concat([cipher.update(data, "utf8"), cipher.final()]);
  const after = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  return { path, before: readLocal(path), after };
}

async function accessToken(ctx: Context, config: MicrosoftConfig) {
  const app = client(config.clientId);
  const cache = app.getTokenCache();
  const key = setting(ctx.file, cacheKeyName);
  const before = readLocal(cachePath(ctx, config));
  if (!key || !before) throw reauthorize();
  try {
    const bytes = Buffer.from(before, "base64");
    const decipher = createDecipheriv("aes-256-gcm", cacheKey(key), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    cache.deserialize(
      Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"),
    );
  } catch {
    throw reauthorize();
  }
  const account = await cache.getAccountByHomeId(config.accountId);
  if (!account) throw reauthorize();
  try {
    const result = await app.acquireTokenSilent({
      account,
      scopes: ["Mail.Send"],
      authority: "https://login.microsoftonline.com/" + account.tenantId,
    });
    if (checkGrant(result).homeAccountId !== config.accountId || !result) throw reauthorize();
    if (!result.fromCache) {
      const update = encryptedCache(ctx, config, cache.serialize(), key);
      // A concurrent setup may have reauthorized this account while we refreshed.
      if (update.before === before) commit([update]);
    }
    return result.accessToken;
  } catch (error) {
    throw authError(error);
  }
}

export function microsoftTransport(ctx: Context, config: MicrosoftConfig) {
  let pending: Promise<string> | undefined;
  function token() {
    return (pending ??= accessToken(ctx, config).finally(() => {
      pending = undefined;
    }));
  }
  return {
    async verify() {
      await token();
    },
    async send(message: { subject: string; text: string; to: string }) {
      const bearer = await token();
      try {
        const response = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(60_000),
          headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
          body: JSON.stringify({
            message: {
              subject: message.subject,
              body: { contentType: "Text", content: message.text },
              toRecipients: [{ emailAddress: { address: message.to } }],
            },
            saveToSentItems: true,
          }),
        });
        await response.body?.cancel();
        if (response.status === 401) throw reauthorize();
        if (response.status !== 202)
          throw new PublicError("Microsoft Graph 未接受发件请求（HTTP " + response.status + "）。");
        return { copyFailed: false };
      } catch (error) {
        if (error instanceof PublicError) throw error;
        throw new PublicError("Microsoft Graph 连接失败或超时，发件结果未知，请先检查已发送邮件。");
      }
    },
    close() {},
  };
}
