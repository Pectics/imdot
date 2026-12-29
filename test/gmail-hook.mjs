// 只给合成 CLI 子进程加载，拦截系统浏览器和全部 Google 请求。记录阶段名，不记录凭据或正文。
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { callback, clientId, code, dot, owner, sendScope } from "./gmail-fixture.mjs";

const trace = (stage) => appendFileSync(process.env.IMDOT_TEST_GMAIL_TRACE, stage + "\n", { mode: 0o600 });
let auth;
childProcess.spawn = (file, args, options) => {
  assert.equal(file, process.platform === "darwin" ? "open" : "xdg-open");
  assert.equal(args.length, 1);
  assert.equal(options.stdio, "ignore");
  assert.ok(!options.shell);
  const url = new URL(args[0]);
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  auth = url.searchParams;
  assert.equal(auth.get("client_id"), clientId);
  assert.equal(auth.get("code_challenge_method"), "S256");
  trace("browser");
  const child = Object.assign(new EventEmitter(), { unref() {} });
  if (process.env.IMDOT_TEST_GMAIL_HOLD) queueMicrotask(() => child.emit("exit", 0));
  else
    callback(url).then(
      ({ status }) => child.emit("exit", status === 200 ? 0 : 1),
      (error) => child.emit("error", error),
    );
  return child;
};
syncBuiltinESMExports();

globalThis.fetch = async (url, options) => {
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  if (url === "https://oauth2.googleapis.com/token") {
    const fields = new URLSearchParams(options.body);
    assert.equal(options.method, "POST");
    assert.equal(fields.get("client_id"), clientId);
    assert.equal(fields.get("client_secret"), "private-cli-secret");
    const first = fields.get("grant_type") === "authorization_code";
    if (first) {
      assert.equal(fields.get("code"), code);
      assert.equal(fields.get("redirect_uri"), auth.get("redirect_uri"));
      assert.equal(
        createHash("sha256").update(fields.get("code_verifier")).digest("base64url"),
        auth.get("code_challenge"),
      );
      trace("code");
    } else {
      assert.equal(fields.get("grant_type"), "refresh_token");
      assert.equal(fields.get("refresh_token"), "private-cli-refresh");
      trace("refresh");
    }
    return Response.json({
      access_token: first ? "private-cli-first" : "private-cli-next",
      ...(first && { refresh_token: "private-cli-refresh" }),
      expires_in: first ? 1 : 3600,
      scope: "openid email " + sendScope,
      token_type: "Bearer",
    });
  }
  if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
    assert.equal(options.method, "GET");
    assert.equal(
      options.headers.Authorization,
      auth ? "Bearer private-cli-first" : "Bearer private-cli-next",
    );
    trace("identity");
    return Response.json({ sub: "private-cli-sub", email: owner, email_verified: true });
  }
  if (url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer private-cli-next");
    const mime = Buffer.from(JSON.parse(options.body).raw, "base64url").toString();
    assert.ok(mime.includes("From: " + owner + "\r\n"));
    assert.ok(mime.includes("To: " + dot + "\r\n"));
    assert.doesNotMatch(mime, /^(?:Cc|Bcc):/im);
    assert.match(mime, /^Auto-Submitted: auto-generated$/im);
    assert.match(Buffer.from(mime.split("\r\n\r\n")[1], "base64").toString(), /所有者手动发送/);
    trace("send");
    return Response.json({ id: "private-cli-sent" });
  }
  trace("unexpected");
  throw new Error("Unexpected fetch");
};
