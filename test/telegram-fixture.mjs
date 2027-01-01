import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Pass env to support.child to preload the same offline fixture in a CLI process.
export const botId = 7000123456;
export const token = botId + ":AA_local_synthetic_only_1234567890_-";
export const chatId = -1001234567890;
export const env = {
  NODE_OPTIONS: "--import=" + import.meta.url,
  IMDOT_TELEGRAM_TOKEN: token,
  IMDOT_TEST_TELEGRAM: "1",
};
export const ok = (result) => Response.json({ ok: true, result });

export function context(t) {
  const base = mkdtempSync(join(tmpdir(), "imdot-telegram-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const tokenEnv = "IMDOT_LOCAL_FIXTURE_TELEGRAM";
  writeFileSync(join(base, ".env"), tokenEnv + "=" + token, { mode: 0o600 });
  const ctx = { file: join(base, "imdot.json"), dir: join(base, ".imdot") };
  return { ctx, config: { botId, tokenEnv } };
}

export function fixture(t) {
  const state = {
    calls: [],
    bot: { id: botId, is_bot: true, first_name: "Fixture", username: "imdot_fixture_bot" },
    updates: [],
    webhook: "",
    nextId: 101,
  };
  const request = async (url, options) => {
    const prefix = "https://api.telegram.org/bot" + token + "/";
    if (
      !String(url).startsWith(prefix) ||
      !/^[a-zA-Z]+$/.test(String(url).slice(prefix.length)) ||
      options.method !== "POST" ||
      options.redirect !== "error" ||
      !options.signal ||
      new Headers(options.headers).get("content-type") !== "application/json"
    )
      throw new Error("Unexpected request in offline Telegram fixture");
    const method = String(url).slice(prefix.length);
    const params = JSON.parse(options.body);
    const { signal } = options;
    signal.throwIfAborted();
    state.calls.push({ method, params });
    if (state.respond) {
      const response = await state.respond(method, params, signal);
      if (response !== undefined) return response;
    }
    switch (method) {
      case "getMe":
        return ok(state.bot);
      case "getWebhookInfo":
        return ok({
          url: state.webhook,
          has_custom_certificate: false,
          pending_update_count: state.updates.length,
        });
      case "getUpdates": {
        const updates = state.updates
          .filter((u) => u.update_id >= (params.offset ?? 0))
          .slice(0, params.limit);
        if (!updates.length) await delay(100, undefined, { signal });
        return ok(updates);
      }
      case "getChat":
        return ok({
          id: typeof params.chat_id === "number" ? params.chat_id : chatId,
          type: "supergroup",
          title: "Fixture",
        });
      case "getChatMember":
        return ok({ status: "member", user: { id: params.user_id, is_bot: false, first_name: "Fixture" } });
      case "getChatMemberCount":
        return ok(42);
      case "getChatAdministrators":
      case "getMyCommands":
        return ok([]);
      case "getUserProfilePhotos":
        return ok({ total_count: 0, photos: [] });
      case "sendMessage":
      case "editMessageText":
        return ok({
          message_id: params.message_id ?? state.nextId++,
          chat: { id: params.chat_id, type: "supergroup" },
          date: 1700000000,
          text: params.text,
          message_thread_id: params.message_thread_id,
        });
      case "setMessageReaction":
      case "deleteMessage":
        return ok(true);
      default:
        throw new Error("Unexpected Telegram method");
    }
  };
  if (t) t.mock.method(globalThis, "fetch", request);
  else globalThis.fetch = request;
  return state;
}

if (process.env.IMDOT_TEST_TELEGRAM === "1" || process.argv[1]?.endsWith("/cli.js")) {
  const state = fixture();
  state.updates = JSON.parse(process.env.IMDOT_TEST_TELEGRAM_UPDATES ?? "[]");
  state.webhook = process.env.IMDOT_TEST_TELEGRAM_WEBHOOK ?? "";
  const queue = process.env.IMDOT_TEST_TELEGRAM_QUEUE;
  if (queue)
    state.respond = (method) => {
      if (method === "getUpdates") state.updates = JSON.parse(readFileSync(queue, "utf8"));
    };
}
