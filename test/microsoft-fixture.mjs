export const clientId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const tenant = "9188040d-6c67-4c5b-b112-36a304b66dad";
export const user = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const owner = "owner@example.invalid";
export const dot = "dot@example.invalid";
const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");

export function fixture(t) {
  const state = { sent: [], grants: [], status: 202, scope: "Mail.Send", expired: true };
  const request = async (url, options) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === "graph.microsoft.com" && pathname === "/v1.0/me/sendMail") {
      state.sent.push(options);
      return new Response("private-provider-error", { status: state.status });
    }
    if (hostname !== "login.microsoftonline.com") throw new Error("unexpected network request");
    const base = "https://login.microsoftonline.com/" + pathname.split("/")[1];
    if (pathname.endsWith("/openid-configuration"))
      return Response.json({
        authorization_endpoint: base + "/oauth2/v2.0/authorize",
        token_endpoint: base + "/oauth2/v2.0/token",
        device_authorization_endpoint: base + "/oauth2/v2.0/devicecode",
        end_session_endpoint: base + "/oauth2/v2.0/logout",
        issuer: base + "/v2.0",
      });
    if (pathname.endsWith("/devicecode")) {
      if (state.rejectClient)
        return Response.json(
          { error: "unauthorized_client", error_description: "private-details" },
          { status: 400 },
        );
      return Response.json({
        user_code: "FAKE-123",
        device_code: "private-device-code",
        interval: process.env.IMDOT_TEST_HOLD_LOGIN ? 60 : 0.01,
        verification_uri: "https://example.invalid/login",
        expires_in: 60,
      });
    }
    if (pathname.endsWith("/token")) {
      if (process.env.IMDOT_TEST_HOLD_LOGIN)
        return Response.json({ error: "authorization_pending" }, { status: 400 });
      const body = new URLSearchParams(options.body);
      state.grants.push(body);
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        tid: tenant,
        oid: user,
        sub: user,
        aud: body.get("client_id"),
        email: owner,
        preferred_username: owner,
        iss: "https://login.microsoftonline.com/" + tenant + "/v2.0",
        iat: now,
        exp: now + 3600,
      };
      return Response.json({
        token_type: "Bearer",
        scope: state.scope,
        expires_in: state.expired ? 1 : 3600,
        client_info: encode({ uid: user, utid: tenant }),
        access_token: "private-access-" + state.grants.length,
        refresh_token: "private-refresh-" + state.grants.length,
        id_token: encode({ alg: "none" }) + "." + encode(claims) + ".test",
      });
    }
    throw new Error("unexpected endpoint");
  };
  if (t) t.mock.method(globalThis, "fetch", request);
  else globalThis.fetch = request;
  return state;
}
