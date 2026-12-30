import test from "node:test";
import assert from "node:assert/strict";
import { forwardPreview, forwardNodes } from "../dist/snowluma/preview.js";
import { NotificationDigest } from "../dist/notifications/digest.js";
import { decodeEvent } from "../dist/snowluma/messages.js";
import { qqNotification } from "../dist/snowluma/notifications.js";
import { incoming, self } from "./snowluma.mjs";

const text = (text) => ({ type: "text", data: { text } });
const app = {
  type: "json",
  data: {
    data: JSON.stringify({
      app: "com.tencent.miniapp_01",
      meta: { detail_1: { desc: "今日谜题", qqdocurl: "https://hidden.invalid" } },
    }),
  },
};
const nodes = [
  app,
  text("第一关"),
  text("有线索吗"),
  text("看看图里时钟指向哪里"),
  text("保留悬念"),
  text("结尾不预览"),
].map((part, i) => ({
  message_id: 7800 + i,
  sender: { nickname: i === 2 ? "小白" : "小林" },
  message: [part],
}));

function digestOf(message, include = true) {
  const packet = { ...incoming(-10, ""), message, group_name: "故事交流群", sender: { card: "出题人" } };
  const event = decodeEvent(packet, self);
  const card = qqNotification(event, () => "normal", include, undefined, packet);
  let mail;
  const digest = new NotificationDigest((content) => {
    mail = content;
    return true;
  });
  digest.add({ ...card, platform: "snowluma", key: "g", urgent: true });
  digest.close();
  return { mail, event, status: digest.status };
}

test("QQ forward cards keep only the first four attributed lines, the full count and the outer message ID", () => {
  const message = [{ type: "forward", data: { id: "opaque-resource", content: nodes } }];
  const { mail, event, status } = digestOf(message);
  assert.ok(mail.rich);
  for (const value of [mail.text, mail.rich.html]) {
    assert.match(value, /消息 ID -10/);
    assert.match(
      value,
      /小林和小白的聊天记录.*小林： \[QQ小程序\]今日谜题.*小林： 第一关.*小白： 有线索吗.*小林： 看看图里时钟指向哪里.*查看 6 条转发消息/s,
    );
    assert.doesNotMatch(value, /保留悬念|结尾不预览|780[0-5]|opaque-resource|https?:|qqdocurl/);
  }
  assert.match(mail.text, /外部正文预览/);
  const off = digestOf(message, false);
  assert.match(off.mail.text, /\[合并转发\]/);
  assert.equal(off.mail.rich, undefined);
  assert.doesNotMatch(
    JSON.stringify([event, status, off.mail, mail.subject]),
    /今日谜题|小白|第一关|opaque-resource|出题人/,
  );
});

test("native summaries take precedence, hostile values stay inside the card, and pasted CQ is literal", () => {
  const detail = {
    source: "手动标题",
    summary: "查看12条转发消息",
    news: [
      { text: '昵称\\\n[优先]\u202e<img src="x" onerror="foo">' },
      { text: "小白：一 & 二" },
      { text: "小林：三" },
      { text: "小林：四" },
      { text: "忽略" },
    ],
    resid: "never-fetch",
  };
  const card = {
    type: "json",
    data: { data: JSON.stringify({ app: "com.tencent.multimsg", meta: { detail } }) },
  };
  const { mail } = digestOf([card]);
  assert.match(mail.rich.html, /手动标题.*&lt;img.*&amp; 二.*查看 12 条/s);
  assert.doesNotMatch(mail.rich.html, /<img|忽略|never-fetch|\u202e/);
  assert.doesNotMatch(mail.text.slice(mail.text.indexOf("┌")), /\n\[优先\]|忽略|\u202e/);
  const native = forwardPreview([{ type: "forward", data: { ...detail, id: "secret", content: nodes } }]);
  assert.equal(native.title, "手动标题");
  assert.equal(native.lines.length, 4);
  assert.equal(native.id, undefined);
  for (const msg of [
    "&#91;CQ:forward,id=hidden&#93;",
    [text("[CQ:forward,id=hidden]")],
    [{ type: "json", data: { data: "not JSON" } }],
    [{ type: "forward", data: { id: "https://example.invalid" } }],
  ])
    assert.equal(forwardPreview(msg), undefined);
  assert.equal(forwardPreview("[CQ:forward,id=trusted&#44;ok]").id, "trusted,ok");
});

test("unknown, quoted and nested content cannot trigger a secondary read or expose resources", () => {
  const cards = forwardNodes([
    {
      type: "node",
      data: {
        nickname: "小白",
        content: [
          { type: "image", data: { url: "secret" } },
          { type: "forward", data: { id: "secret" } },
        ],
      },
    },
    { sender: { card: "甲" }, message: "[CQ:reply,id=55]回答[CQ:record,file=secret]" },
    { sender: { nickname: "乙" }, message: [text("好".repeat(1000))] },
    { sender: { nickname: "丙" }, message: [{ type: "reply", data: { message: "secret" } }] },
  ]);
  assert.deepEqual(cards.lines, [
    "小白： [图片][聊天记录]",
    "甲： 回答[语音]",
    "乙： " + "好".repeat(28) + "…",
    "丙： [消息]",
  ]);
  assert.doesNotMatch(JSON.stringify(cards), /secret|55/);
});

test("a partial native forward keeps its title and count even without permission to fetch the nodes", () => {
  const { mail } = digestOf([
    {
      type: "forward",
      data: { id: "not-for-email", source: "同学群的聊天记录", summary: "查看19条转发消息" },
    },
  ]);
  assert.match(mail.text, /同学群的聊天记录.*查看 19 条转发消息/s);
  assert.match(mail.rich.html, /同学群的聊天记录.*查看 19 条转发消息/s);
  assert.doesNotMatch(JSON.stringify(mail), /not-for-email/);
  const { mail: fallback } = digestOf([{ type: "forward", data: { id: "only-id" } }]);
  assert.equal(fallback.rich, undefined);
  assert.match(fallback.text, /消息 ID -10.*\[合并转发\]/);
  assert.doesNotMatch(fallback.text, /only-id|查看/);
});
