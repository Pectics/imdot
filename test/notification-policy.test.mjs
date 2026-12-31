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
  assert.equal(reply.replyTo, -51);
  assert.ok(reply.contentTypes.includes("image"));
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
  assert.equal(n.notice.user_id, peer);
  assert.equal(n.notice.target_id, self);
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

test("QQ group cards override nicknames, preserve IDs and stay outside native payloads", () => {
  const packet = {
    ...incoming(-75, "打招呼"),
    group_name: "摸鱼协会",
    sender: { user_id: peer, nickname: "小林", card: "该群已被封禁" },
  };
  const build = (raw, include = true) =>
    qqNotification(decodeEvent(raw, self), ordinary, include, undefined, raw);
  const card = build(packet);
  assert.equal(card.chatName, "摸鱼协会");
  assert.equal(card.senderName, "该群已被封禁");
  assert.equal(card.senderId, peer);
  assert.match(card.title, new RegExp(String(group)));
  assert.match(card.reference, /消息 ID -75/);
  assert.equal(card.sequence, 22);
  assert.equal(build({ ...packet, sender: { nickname: "小林", card: " \r\n  " } }).senderName, "小林");
  assert.equal(build({ ...packet, sender: { ...packet.sender, user_id: peer + 1 } }).senderName, undefined);
  const dm = build({ ...incoming(-77, "私聊", true), sender: packet.sender });
  assert.equal(dm.chatName, "小林");
  assert.match(dm.title, new RegExp(String(peer)));
  for (const value of [build(packet, false), decodeEvent(packet, self)])
    assert.doesNotMatch(JSON.stringify(value), /摸鱼协会|该群已被封禁|小林/);
});

test("Telegram uses native sender identities, suppressing protected and metadata-only names", () => {
  const update = {
    update_id: 1,
    message: {
      message_id: 75,
      chat: { id: -100, type: "supergroup", title: "群名" },
      date: 1770000000,
      from: { id: 55, first_name: "Alex", last_name: "Lee" },
      text: "Hi",
    },
  };
  function build(extra, include = true) {
    const raw = { ...update, message: { ...update.message, ...extra } };
    return telegramNotification(decodeUpdate(raw, botId), ordinary, include, false, raw);
  }
  assert.equal(build({}).chatName, "群名");
  assert.equal(build({}).senderName, "Alex Lee");
  assert.equal(build({}).senderId, 55);
  const post = build({ sender_chat: { id: -101, title: "频道名" } });
  assert.equal(post.senderName, "频道名");
  assert.equal(post.senderChatId, -101);
  assert.equal(post.senderId, undefined);
  assert.doesNotMatch(JSON.stringify(post), /Alex|55/);
  for (const value of [build({}, false), build({ has_protected_content: true }), decodeUpdate(update, botId)])
    assert.doesNotMatch(JSON.stringify(value), /群名|Alex|Lee/);
});

test("Telegram previews select photo sizes or video covers without reading protected, paid or spoiler media", () => {
  const photo = (file_id, size) => ({ file_id, width: size, height: size });
  const fields = {
    message_id: 15,
    from: { id: 5, first_name: "hidden" },
    date: 1770000000,
    chat: { id: -77, title: "hidden", type: "supergroup" },
  };
  const photos = [{ ...photo("large", 1280), file_size: 9000000 }, photo("small", 90), photo("medium", 320)];
  function build(value, includeMedia = true) {
    const raw = { update_id: 15, message: { ...fields, ...value } };
    return telegramNotification(decodeUpdate(raw, botId), ordinary, false, false, raw, includeMedia);
  }
  const card = build({ photo: photos });
  assert.deepEqual(card.media, [{ platform: "telegram", type: "image", fileId: "medium" }]);
  assert.doesNotMatch(JSON.stringify(card), /large|small|hidden/);
  assert.equal(build({ photo: photos }, false).media, undefined);
  const video = { file_id: "original", thumbnail: photo("cover", 320) };
  assert.deepEqual(build({ video }).media, [{ platform: "telegram", type: "video", fileId: "cover" }]);
  assert.equal(build({ video: { file_id: "original" } }).media, undefined);
  for (const options of [
    { has_protected_content: true },
    { has_media_spoiler: true },
    { paid_media: {} },
    { is_paid_post: true },
  ])
    assert.equal(build({ photo: photos, ...options }).media, undefined);
});
