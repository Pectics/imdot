import { WebSocketServer } from "ws";
import { once } from "node:events";
import assert from "node:assert/strict";
import { until, child } from "./support.mjs";

export const self = 10203;
export const group = 23456;
export const peer = 34567;
export const token = "mock-snow-secret-never-log";
export const env = { IMDOT_SNOWLUMA_TOKEN: token };
export function incoming(messageId, text, direct = false) {
  return {
    time: 1770000000,
    post_type: "message",
    message_type: direct ? "private" : "group",
    ...(!direct && { group_id: group }),
    self_id: self,
    user_id: peer,
    message_id: messageId,
    message_seq: 22,
    message: [
      ...(!direct ? [{ type: "at", data: { qq: String(self) } }] : []),
      { type: "text", data: { text } },
    ],
    raw_message: text,
    sender: { nickname: "local-only" },
  };
}

export async function snowFixture(t) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  const state = {
    calls: [],
    opens: 0,
    authErrors: 0,
    user: self,
    online: true,
    respond: undefined,
    config: { url: "ws://127.0.0.1:" + server.address().port + "/", selfId: self, timeoutMs: 800 },
    send(data) {
      assert.equal(server.clients.size, 1);
      for (const client of server.clients) client.send(JSON.stringify(data));
    },
    disconnect() {
      for (const client of server.clients) client.terminate();
    },
  };
  server.on("connection", (ws, req) => {
    if (req.url.includes("?") || req.headers.authorization !== "Bearer " + token) {
      state.authErrors++;
      ws.close(4001);
      return;
    }
    state.opens++;
    state.onOpen?.(ws);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw);
      state.calls.push(msg);
      function reply(data, retcode = 0) {
        ws.send(
          JSON.stringify({
            status: retcode ? "failed" : "ok",
            retcode,
            data,
            echo: msg.echo,
            ...(retcode && { wording: "sensitive upstream details " + token }),
          }),
        );
      }
      switch (msg.action) {
        case "get_login_info":
          return reply({ user_id: state.user, nickname: "fixture" });
        case "get_status":
          state.beforeStatus?.();
          return reply({ online: state.online, good: state.online, time: 60 });
        default:
          return state.respond ? state.respond(msg, reply, ws) : reply(null, 404);
      }
    });
  });
  return state;
}

export async function daemonReady(t, file, extraEnv = {}, args = []) {
  const proc = child(t, "daemon", file, args, { ...env, ...extraEnv });
  await until(
    () => proc.capture.stderr.includes("daemon 已启动") || proc.proc.exitCode !== null,
    "daemon listening",
  );
  assert.equal(proc.proc.exitCode, null, proc.capture.stderr);
  await until(async () => (await status(t, file)).snowluma.state === "ready", "QQ ready");
  return proc;
}
export async function status(t, file) {
  const result = await child(t, "status", file).done;
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}
