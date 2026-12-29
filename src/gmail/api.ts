import { z } from "zod";
import { MailFailure, retryAfter } from "../mail-transport.js";
import { reauthorize, secretField, type Grant } from "./cache.js";

const tokenUrl = "https://oauth2.googleapis.com/token";
const userInfoUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const sendUrl = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
const sendScope = "https://www.googleapis.com/auth/gmail.send";
export const scopes = ["openid", "email", sendScope];
const tokenResponse = z.object({
  access_token: secretField,
  refresh_token: secretField.optional(),
  expires_in: z
    .int()
    .positive()
    .max(2 ** 31 - 1),
  token_type: z.literal("Bearer"),
  scope: z.string().optional(),
});
const identity = z.object({
  email: z.email(),
  email_verified: z.literal(true),
  sub: z.string().min(1).max(255),
});

function requireTls() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
    throw new MailFailure("rejected", "Gmail 需要启用 TLS 证书校验。");
}

function discard(response: Response) {
  void response.body?.cancel().catch(() => {});
}

// 仅解析令牌、身份及少量错误信息。把读取响应体也纳入超时和取消范围。
async function json(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 64 * 1024) {
        cancel();
        return;
      }
      chunks.push(value);
    }
    signal.throwIfAborted();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function temporary(headers?: Headers) {
  return new MailFailure("temporary", "Google 授权服务暂不可用，尚未发件。", {
    retryAfterMs: headers && retryAfter(headers),
  });
}

function connectionError(error: unknown, signal: AbortSignal) {
  const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined;
  if (
    signal.reason?.name === "TimeoutError" ||
    (error instanceof Error && error.name === "TimeoutError") ||
    [
      "EAI_AGAIN",
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "ENETUNREACH",
      "EHOSTUNREACH",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
      "UND_ERR_SOCKET",
    ].includes(cause?.code ?? "")
  )
    return temporary();
  return new MailFailure("rejected", "Google 授权请求失败，请检查网络及 TLS，尚未发件。");
}

async function authRequest(
  url: typeof tokenUrl | typeof userInfoUrl,
  options: RequestInit,
  signal: AbortSignal,
) {
  requireTls();
  let response: Response;
  try {
    signal.throwIfAborted();
    response = await fetch(url, { ...options, signal, redirect: "error", credentials: "omit" });
  } catch (error) {
    throw connectionError(error, signal);
  }
  const { status, headers } = response;
  if (response.redirected || (status >= 300 && status < 400)) {
    discard(response);
    throw new MailFailure("rejected", "Google 授权端点发生重定向，已中止请求。");
  }
  if ([408, 429, 500, 502, 503, 504].includes(status)) {
    discard(response);
    throw temporary(headers);
  }
  const body = await json(response, signal).catch((error) => {
    if (status !== 200) return;
    if (error instanceof SyntaxError)
      throw new MailFailure("rejected", "Google 授权响应格式无效，尚未发件。");
    throw connectionError(error, signal);
  });
  if (status === 200) return body;
  const result = z.object({ error: z.string() }).safeParse(body);
  switch (result.data?.error) {
    case "invalid_client":
    case "unauthorized_client":
      throw new MailFailure("rejected", "Google 客户端无效，请核对桌面应用的客户端 JSON 并重新授权。");
    case "temporarily_unavailable":
    case "server_error":
      throw temporary(headers);
    default:
      throw reauthorize();
  }
}

export async function checkIdentity(accessToken: string, signal: AbortSignal, expected?: Grant) {
  const body = await authRequest(
    userInfoUrl,
    { method: "GET", headers: { Authorization: "Bearer " + accessToken } },
    signal,
  );
  const result = identity.safeParse(body);
  if (!result.success)
    throw new MailFailure("rejected", "无法确认 Google 账号的已验证邮箱，请核对邮箱权限并重新授权。");
  const { email, sub } = result.data;
  if (expected && (expected.subject !== sub || expected.owner !== email)) throw reauthorize();
  return { owner: email, subject: sub };
}

type Code = Pick<Grant, "clientId" | "clientSecret"> & {
  code: string;
  code_verifier: string;
  redirect_uri: string;
};

export async function exchange(input: Code | Grant, signal: AbortSignal): Promise<Grant> {
  const form = new URLSearchParams({ client_id: input.clientId, client_secret: input.clientSecret });
  if ("code" in input) {
    form.set("grant_type", "authorization_code");
    form.set("code", input.code);
    form.set("code_verifier", input.code_verifier);
    form.set("redirect_uri", input.redirect_uri);
  } else {
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", input.refreshToken);
  }
  const body = await authRequest(
    tokenUrl,
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form },
    signal,
  );
  const result = tokenResponse.safeParse(body);
  if (!result.success) throw reauthorize();
  const { access_token, refresh_token, scope, expires_in } = result.data;
  // 刷新响应可以省略未变的 scope 和 refresh_token，首次交换必须明确授予发信权限。
  if (scope !== undefined || "code" in input) {
    const granted = scope?.trim().split(/\s+/) ?? [];
    if (!granted.includes(sendScope))
      throw new MailFailure("rejected", "Google 未授予 gmail.send 发件权限，请重新授权。");
    if (
      granted.some(
        (item) => !scopes.includes(item) && item !== "https://www.googleapis.com/auth/userinfo.email",
      )
    )
      throw new MailFailure("rejected", "Google 返回了额外权限，请使用专用桌面客户端重新授权。");
  }
  const refreshToken = refresh_token ?? ("refreshToken" in input ? input.refreshToken : undefined);
  if (!refreshToken)
    throw new MailFailure("rejected", "Google 未签发刷新令牌，请重新运行 setup 并同意离线授权。");
  const expiresAt = Date.now() + expires_in * 1000;
  const account = await checkIdentity(access_token, signal, "code" in input ? undefined : input);
  return {
    ...account,
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    accessToken: access_token,
    refreshToken,
    expiresAt,
  };
}

const rateLimit = z.object({
  error: z.object({
    errors: z.array(z.object({ reason: z.enum(["rateLimitExceeded", "userRateLimitExceeded"]) })).min(1),
  }),
});

export async function submit(raw: string, bearer: string, signal: AbortSignal, submitting?: () => void) {
  requireTls();
  if (signal.aborted) throw new MailFailure("rejected", "Gmail 发件已取消。");
  submitting?.();
  let response: Response;
  try {
    response = await fetch(sendUrl, {
      method: "POST",
      headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      body: JSON.stringify({ raw }),
      redirect: "error",
      credentials: "omit",
      signal,
    });
  } catch {
    throw new MailFailure("unknown", "Gmail 连接中断或超时，发件结果未知，请先检查已发送邮件。");
  }
  const { status, headers } = response;
  // 仅 403 需要区分限流与永久拒绝。清理响应体失败不会改变 200 的受理结果。
  let throttled = status === 429;
  if (status === 403) throttled = rateLimit.safeParse(await json(response, signal).catch(() => null)).success;
  else discard(response);
  if (!response.redirected && status === 200) return { copyFailed: false };
  if (status === 401) throw reauthorize();
  if (throttled)
    throw new MailFailure("temporary", "Gmail 限流（HTTP " + status + "），未接受发件请求。", {
      retryAfterMs: retryAfter(headers),
    });
  if (status >= 400 && status < 500 && status !== 408)
    throw new MailFailure("rejected", "Gmail 未接受发件请求（HTTP " + status + "），请检查 API 和权限。");
  throw new MailFailure("unknown", "Gmail 发件结果未知（HTTP " + status + "），请先检查已发送邮件。");
}
