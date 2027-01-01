import assert from "node:assert/strict";
import { Notifications } from "../dist/notifications/service.js";
import { notificationData } from "../dist/notifications/event.js";
import { key } from "./notifications.mjs";

export const name = "imdot.notification";
export const defaultUrl = "https://callback.imdot.test/center";
export const subscribe = (url = defaultUrl, secret = key(7)) => ({
  name,
  arguments: {},
  delivery: { mode: "webhook", url, secret },
});
export const cancel = (url = defaultUrl) => ({ name, delivery: { url } });

export function center(t, ctx, options = {}) {
  const sent = [],
    challenges = [],
    payloads = [];
  const service = new Notifications(ctx, {
    online: () => true,
    async post(row, id, raw, verify, signal) {
      const body = JSON.parse(raw);
      if (verify) {
        challenges.push({ url: row.url, id });
        return { status: 200, body: JSON.stringify({ challenge: body.challenge }) };
      }
      sent.push({ url: row.url, id, body, raw, signal });
      payloads.push(body.data);
      return { status: 202, body: "" };
    },
    ...options,
  });
  t.after(() => {
    service.close();
    for (const { body } of sent) {
      assert.equal(body.name, name);
      notificationData.parse(body.data);
    }
  });
  return { service, sent, challenges, payloads };
}

export async function subscribed(t, ctx, sources) {
  const { service, payloads } = center(t, ctx, { sources });
  await service.events.change(subscribe(), false);
  return { service, sent: payloads };
}

export function items(batch) {
  return batch.groups.flatMap((group) => group.chats.flatMap((chat) => chat.items));
}
