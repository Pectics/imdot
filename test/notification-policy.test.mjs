import test from "node:test";
import assert from "node:assert/strict";
import { decodeEvent } from "../dist/snowluma/messages.js";
import { qqNotification, OwnGroupMessages } from "../dist/snowluma/notifications.js";
import { decodeUpdate } from "../dist/telegram/events.js";
import { telegramNotification, mentionsBot } from "../dist/telegram/notifications.js";
import { incoming, group, self, peer } from "./snowluma.mjs";

const ordinary = () => "normal",
  muted = () => "muted",
  only = () => "mentions_only";
const decode = (message) => decodeEvent({ ...incoming(-100, ""), message }, self);

test("QQ prioritizes exact mentions, private chats and confirmed replies, without treating @all as @self", () => {
  const direct = decodeEvent(incoming(-101, "私聊正文", true), self);
  const dm = qqNotification(direct, ordinary, true);
  assert.deepEqual(dm.target, { user_id: peer });
  assert.equal(dm.urgent, true);
  assert.equal(dm.preview, "私聊正文");
  assert.equal(qqNotification(direct, muted, true), undefined);
  assert.equal(qqNotification(direct, ordinary, false).preview, undefined);
  const at = decodeEvent(incoming(-102, "直接提及"), self);
  const card = qqNotification(at, only, true);
  assert.equal(card.urgent, true);
  assert.deepEqual(card.target, { group_id: group });
  assert.match(card.reference, /@本人.*-102/);
  assert.equal(qqNotification(at, muted, true), undefined);
  for (const text of ["[CQ:at,qq=all]", "[CQ:at,qq=333]", "@Delynth", "&#91;CQ:at,qq=" + self + "&#93;"]) {
    assert.equal(qqNotification(decode(text), only, true), undefined);
    assert.equal(qqNotification(decode(text), ordinary, true).urgent, false);
  }
  const raw = decode("[CQ:reply,id=-51]hi[CQ:image,file=PRIVATE.jpg]");
  const sent = new OwnGroupMessages();
  sent.remember(group + 1, -51);
  assert.equal(qqNotification(raw, ordinary, true, sent).urgent, false);
  sent.remember(group, -51);
  const reply = qqNotification(raw, ordinary, true, sent);
  assert.equal(reply.urgent, true);
  assert.match(reply.reference, /回复本人.*-51.*图片/);
  assert.doesNotMatch(JSON.stringify(reply), /PRIVATE/);
  assert.equal(qqNotification(raw, only, true, sent), undefined);
});

test("QQ notices use their own target and respect both levels of silence", () => {
  const packet = {
    time: 1770000000,
    self_id: self,
    user_id: peer,
    post_type: "notice",
    notice_type: "notify",
    sub_type: "poke",
    group_id: group,
  };
  const poke = decodeEvent({ ...packet, target_id: self }, self);
  const n = qqNotification(poke, ordinary, true);
  assert.equal(n.urgent, true);
  assert.deepEqual(n.target, { group_id: group });
  assert.match(n.reference, /戳一戳/);
  assert.equal(qqNotification(poke, only, true), undefined);
  const other = decodeEvent({ ...packet, target_id: 9988 }, self);
  assert.equal(qqNotification(other, ordinary, true).urgent, false);
  const kick = decodeEvent(
    { ...packet, notice_type: "group_decrease", sub_type: "kick_me", user_id: self, operator_id: peer },
    self,
  );
  assert.equal(qqNotification(kick, ordinary, true).urgent, true);
  assert.equal(qqNotification(kick, muted, true), undefined);
});

const botId = 1001,
  username = "imdot_bot";
function telegram(fields, mode = ordinary, include = true) {
  const message = {
    chat: { id: -888, type: "supergroup" },
    from: { id: 555 },
    date: 1770000000,
    message_id: 34,
    ...fields,
  };
  const update = { update_id: 42, message };
  const event = decodeUpdate(update, botId);
  const mentioned = mentionsBot(update, event, username);
  return telegramNotification(event, mode, include, mentioned);
}

test("Telegram preserves native topics and checks entities, captions and replies against the bot identity", () => {
  const text = "🌠 @ImDot_Bot";
  const entities = [{ type: "mention", offset: 3, length: 10 }];
  const at = telegram({ text, entities, message_thread_id: 998 }, only);
  assert.equal(at.urgent, true);
  assert.equal(at.preview, text);
  assert.deepEqual(at.target, { chat_id: -888, message_thread_id: 998 });
  assert.match(at.reference, /@本人/);
  assert.equal(telegram({ text }, only), undefined);
  assert.equal(telegram({ text, entities }, muted), undefined);
  assert.equal(telegram({ text, entities: [{ ...entities[0], offset: 2 }] }, only), undefined);
  assert.equal(
    telegram({ text, entities: [{ type: "text_mention", offset: 0, length: 2, user: { id: botId } }] }, only)
      .urgent,
    true,
  );
  assert.equal(
    telegram({ text, entities: [{ type: "text_mention", offset: 0, length: 2, user: { id: 123 } }] }, only),
    undefined,
  );
  const caption = telegram({ photo: [{}], caption: text, caption_entities: entities }, only);
  assert.match(caption.reference, /图片/);
  assert.equal(caption.urgent, true);
  const reply = telegram({ text, reply_to_message: { message_id: 9, from: { id: botId } } });
  assert.equal(reply.urgent, true);
  assert.match(reply.reference, /回复本人/);
  assert.equal(telegram({ text, chat: { id: 555, type: "private" } }).urgent, true);
  assert.equal(telegram({ text, has_protected_content: true }).preview, undefined);
  assert.equal(telegram({ text }, ordinary, false).preview, undefined);
});
