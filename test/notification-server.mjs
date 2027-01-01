import assert from "node:assert/strict";
import { loadConfig } from "../dist/config.js";
import { rpc } from "../dist/ipc.js";
import { subscribe } from "./notification-fixture.mjs";
import { configFile, child, post, freePort, until } from "./support.mjs";
import { snowFixture, env, group } from "./snowluma.mjs";
import { localSmtp, password, webhook, key, verifySigned } from "./notifications.mjs";
import { localTls } from "./tls.mjs";
import { botId, env as tgEnv } from "./telegram-fixture.mjs";

export async function fixture(
  t,
  {
    owner = false,
    events = false,
    bot = false,
    oauth = false,
    includeText = true,
    notificationPreview = includeText,
    includeMedia,
    reads = [],
  } = {},
) {
  const cert = localTls(t);
  const mail = await localSmtp(t, cert.tls);
  const email = { ...mail.config, includeText };
  const port = await freePort();
  const snow = await snowFixture(t);
  const config = {
    version: 1,
    mcp: { transport: "http", port, ...(oauth ? { publicOrigin: "https://test.example.invalid" } : {}) },
    snowluma: { ...snow.config, reads, writes: [], events },
    ...(bot ? { telegram: { botId, polling: true, reads: [] } } : {}),
    ...(owner
      ? {
          mandatory: {
            email,
            rules: [
              { message_type: "group", group_id: group },
              { message_type: "group", at_self: true },
            ],
          },
        }
      : {}),
    notifications: {
      includeText: notificationPreview,
      includeMedia,
      platforms: bot ? ["snowluma", "telegram"] : ["snowluma"],
    },
  };
  const file = configFile(t, config);
  const ctx = loadConfig(file);
  let live = ctx;
  const status = () => rpc(live, "status");
  async function start(extra = {}) {
    live = loadConfig(file);
    const service = child(t, "start", file, [], {
      ...env,
      ...(includeMedia && { PATH: process.env.PATH }),
      ...(bot ? tgEnv : {}),
      IMDOT_SMTP_PASSWORD: password,
      NODE_OPTIONS: [
        cert.client,
        "--import=" + new URL("./loopback-hook.mjs", import.meta.url).href,
        bot ? tgEnv.NODE_OPTIONS : "",
      ].join(" "),
      ...extra,
    });
    await until(
      () => service.capture.stderr.includes("daemon 已启动") || service.proc.exitCode !== null,
      "fixture startup",
    );
    assert.equal(service.proc.exitCode, null, service.capture.stderr);
    await until(async () => {
      const s = await status();
      return s.snowluma.state === "ready" && (!bot || s.telegram.state === "ready");
    }, "online");
    return service;
  }
  async function listen(auth, hook = undefined) {
    hook ??= await webhook(t, cert.tls);
    const result = (await post(port, "events/subscribe", subscribe(hook.url), auth)).body;
    assert.ok(result.result?.id, JSON.stringify(result.error));
    verifySigned(hook.challenges[0], result.result.id, key(7));
    return { hook, id: result.result.id };
  }
  return { cert, ctx, file, config, port, mail, snow, status, start, listen };
}
