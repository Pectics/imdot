import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import { gmailKeyName, gmailSchema } from "../dist/gmail.js";
import { callback, clientId, code, config, dot, fixture, owner, sendScope } from "./gmail-fixture.mjs";

test("Gmail config only admits the public identity and delivery settings", () => {
  assert.equal(gmailKeyName, "IMDOT_GMAIL_CACHE_KEY");
  assert.deepEqual(config, {
    provider: "gmail",
    clientId,
    owner,
    dot,
    includeText: false,
    sentCopy: "provider",
  });
  assert.equal(gmailSchema.parse({ ...config, includeText: true }).includeText, true);
  for (const fields of [
    { provider: undefined },
    { clientId: undefined },
    { clientId: "https://evil.example.invalid/" },
    { owner: owner + "\r\nBcc: " + dot },
    { dot: owner + "," + dot },
    { sentCopy: "bcc-owner" },
    { clientSecret: "private-secret" },
    { refreshToken: "private-token" },
    { cache: "private-cache" },
    { client_secret: "private-secret" },
    { token_uri: "https://untrusted.example.invalid/token" },
    { clientPath: "private-path" },
  ])
    assert.equal(gmailSchema.safeParse({ ...config, ...fields }).success, false);
});

test("Google desktop login ignores JSON endpoints, enforces loopback state and exchanges a one-time PKCE code", async (t) => {
  const state = fixture(t);
  const output = [];
  t.mock.method(console, "log", (...parts) => output.push(parts));
  t.mock.method(console, "error", (...parts) => output.push(parts));
  let auth;
  const pages = [];
  const login = await state.login(async (url) => {
    auth = new URL(url);
    for (const [fields, options] of [
      [{ code, state: "not-ours" }],
      [{ error: "access_denied", state: "not-ours" }],
      [{ code }, { path: "/other" }],
      [{ code }, { method: "POST" }],
      [{ code }, { host: "untrusted.example.invalid" }],
      [{ code, error: "access_denied" }],
      [{ code: "" }],
      [{ code }, { repeat: "state" }],
      [{ code }, { repeat: "code" }],
    ])
      pages.push(await callback(url, fields, options));
    pages.push(await callback(url));
    pages.push(await callback(url, { code: "private-replay" }));
  });
  assert.equal(auth.origin + auth.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  const params = auth.searchParams;
  assert.match(params.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(params.get("response_type"), "code");
  assert.equal(params.get("client_id"), clientId);
  assert.equal(params.get("access_type"), "offline");
  assert.ok(params.get("prompt").split(" ").includes("consent"));
  assert.deepEqual(params.get("scope").split(" "), ["openid", "email", sendScope]);
  assert.match(params.get("state"), /^[\w-]{43}$/);
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.doesNotMatch(auth.href, /private-|untrusted|client_secret|code_verifier/);
  assert.equal(login.owner, owner);
  assert.equal(login.clientId, clientId);
  assert.equal(login.provider, "gmail");
  assert.deepEqual(Object.keys(login).sort(), ["cache", "clientId", "owner", "provider"]);
  assert.doesNotMatch(login.cache, /private-ignored-id-token|private-code|untrusted|code_verifier/);
  assert.equal(pages.length, 11);
  assert.deepEqual(
    pages.map((r) => r.status),
    [...Array(9).fill(400), 200, 400],
  );
  assert.match(pages.at(-2).text, /可以关闭此标签页了/);
  for (const page of pages) {
    assert.match(page.headers["content-type"], /text\/html; charset=utf-8/i);
    assert.equal(page.headers["cache-control"], "no-store");
    assert.equal(page.headers["referrer-policy"], "no-referrer");
    assert.match(page.headers["content-security-policy"], /default-src 'none'/);
    assert.match(page.text, /返回终端/);
    assert.doesNotMatch(page.text, /private-|授权成功|<script|not-ours|untrusted|\uFFFD/);
    assert.ok(!page.text.includes(params.get("state")));
  }
  assert.equal(state.grants.length, 1);
  const [fields] = state.grants;
  assert.equal(fields.get("grant_type"), "authorization_code");
  assert.equal(fields.get("code"), code);
  assert.equal(fields.get("client_id"), clientId);
  assert.equal(fields.get("client_secret"), state.installed.client_secret);
  assert.equal(fields.get("redirect_uri"), params.get("redirect_uri"));
  assert.match(fields.get("code_verifier"), /^[\w-]{43}$/);
  assert.equal(
    createHash("sha256").update(fields.get("code_verifier")).digest("base64url"),
    params.get("code_challenge"),
  );
  assert.equal(state.requests.length, 2);
  assert.equal(state.requests[0].method, "POST");
  assert.equal(state.requests[0].headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(state.identities[0].method, "GET");
  assert.equal(state.identities[0].headers.Authorization, "Bearer private-access-1");
  for (const request of state.requests) {
    assert.equal(request.redirect, "error");
    assert.equal(request.credentials, "omit");
    assert.ok(request.signal instanceof AbortSignal);
    assert.doesNotMatch(request.url, /private-|untrusted|\?/);
  }
  assert.deepEqual(output, []);
  await assert.rejects(callback(auth), { code: "ECONNREFUSED" });
  let next;
  await state.login((url) => {
    next = new URL(url).searchParams;
    return callback(url);
  });
  assert.notEqual(next.get("state"), params.get("state"));
  assert.notEqual(next.get("code_challenge"), params.get("code_challenge"));
});

test("web clients, malformed, oversized and non-regular client files fail before launching", async (t) => {
  const state = fixture(t);
  let launches = 0;
  const invalid = () =>
    assert.rejects(
      state.login(() => {
        launches++;
        throw new Error();
      }),
      (error) => {
        assert.match(error.message, /Google.*桌面应用客户端 JSON/);
        assert.doesNotMatch(error.message, /private-|example\.invalid/);
        return true;
      },
    );
  for (const data of [
    { web: state.installed },
    { installed: { client_id: clientId } },
    { installed: { ...state.installed, client_secret: "" } },
    { installed: { ...state.installed, client_id: "private-invalid" } },
    { installed: state.installed, padding: " ".repeat(65536) },
  ]) {
    writeFileSync(state.path, JSON.stringify(data));
    await invalid();
  }
  writeFileSync(state.path, "{private-broken");
  await invalid();
  unlinkSync(state.path);
  await invalid();
  symlinkSync(".", state.path);
  assert.ok(statSync(state.path).isDirectory());
  await invalid();
  assert.equal(launches, 0);
  assert.equal(state.requests.length, 0);
});

test("decline and browser failure never exchange a code or reflect error details", async (t) => {
  const state = fixture(t);
  let denied;
  await assert.rejects(
    state.login(async (url) => {
      denied = await callback(url, {
        error: "access_denied",
        error_description: "private-reflection<script>",
      });
    }),
    /授权被拒绝/,
  );
  assert.match(denied.text, /登录未完成/);
  assert.doesNotMatch(denied.text, /access_denied|private-|<script/);
  let failed;
  await assert.rejects(
    state.login((url) => {
      failed = url;
      throw new Error("private-launch-error");
    }),
    /无法打开浏览器/,
  );
  await assert.rejects(callback(failed), { code: "ECONNREFUSED" });
  assert.equal(state.requests.length, 0);
});

test("pre-cancel, pending launcher, valid callback with hung launcher and deadline close the listener", async (t) => {
  const state = fixture(t);
  await assert.rejects(
    state.login(() => assert.fail(), AbortSignal.abort("private-abort")),
    /已取消/,
  );
  for (const received of [false, true]) {
    const stop = new AbortController();
    let launched;
    await assert.rejects(
      state.login(async (url) => {
        launched = url;
        if (received) await callback(url);
        stop.abort(new Error("private-abort"));
        await new Promise(() => {});
      }, stop.signal),
      /已取消/,
    );
    await assert.rejects(callback(launched), { code: "ECONNREFUSED" });
  }
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms === 300_000 ? 25 : ms, ...args));
  let timed;
  await assert.rejects(
    state.login((url) => {
      timed = url;
    }),
    /登录超时/,
  );
  await assert.rejects(callback(timed), { code: "ECONNREFUSED" });
  assert.equal(state.requests.length, 0);
});

test("cancellation during token exchange or a stalled identity body cannot return credentials", async (t) => {
  const state = fixture(t);
  for (const step of ["onToken", "onIdentity"]) {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    let cancelled = false;
    state[step] = ({ signal }) => {
      started.resolve(signal);
      if (step === "onToken")
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      );
    };
    const login = state.login(callback, controller.signal);
    const signal = await started.promise;
    await tick();
    controller.abort(new Error("private-abort"));
    await assert.rejects(login, /已取消/);
    assert.equal(signal.aborted, true);
    if (step === "onIdentity") assert.equal(cancelled, true);
    delete state[step];
  }
  assert.equal(state.sent.length, 0);
});

test("partial grants, missing offline credentials and unverified identities are refused", async (t) => {
  const state = fixture(t);
  const token = { ...state.token };
  for (const [fields, message] of [
    [{ scope: "openid email" }, /gmail\.send/],
    [{ scope: undefined }, /gmail\.send/],
    [{ scope: token.scope + " https://www.googleapis.com/auth/gmail.readonly" }, /额外权限/],
    [{ refresh_token: undefined }, /刷新令牌/],
    [{ token_type: "other" }, /重新运行 setup/],
    [{ expires_in: -1 }, /重新运行 setup/],
  ]) {
    state.token = { ...token, ...fields };
    await assert.rejects(state.login(), message);
  }
  assert.equal(state.identities.length, 0);
  state.token = token;
  for (const fields of [
    { email_verified: false },
    { sub: "" },
    { email: "private-invalid" },
    { email_verified: undefined },
  ]) {
    state.onIdentity = () => Response.json({ ...state.account, ...fields });
    await assert.rejects(state.login(), /已验证邮箱/);
  }
  assert.equal(state.sent.length, 0);
});
