import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { spaceActions } from "../dist/snowluma/extended/space.js";

const tid = "0123456789abcdef01234567";
const images = ["upload://abcdefghijklmnopqrstuvwx", "base64://AQ=="];
const feed = {
  cell_common: { union_id: { uf_key: "original", feed_id: "001", ext_ids: [] }, domain_type: 3 },
  cell_user_info: { user: { uin: "10001", nick: "作者" } },
  cell_feed_transfer: {},
  future: [null, false, { price: 0.25, url: "https://example.invalid/picture" }],
};
const comment = { id: "0", user: { uin: "10002" }, like: { id: "c1" }, reply_attach_info: "next" };
const reply = { id: "r1", user: { uin: "10003" }, like: { id: "l1" }, nested: [{ extra: true }] };
const reads = new Set([
  "get_qzone_public_feed_detail",
  "get_qzone_public_comments",
  "get_qzone_public_replies",
]);
const examples = {
  set_qzone_profile: { name: "相册", description: "" },
  send_qzone_msg: { content: "仅自己可见", images, ugc_right: 64 },
  delete_qzone_msg: { tid },
  set_qzone_msg_right: { tid, ugc_right: 16, target_uins: [10001] },
  like_qzone: { tid, target_uin: 10001, abstime: 1800000000 },
  unlike_qzone: { tid, abstime: 0 },
  comment_qzone: { tid, target_uin: 10001, content: "一条评论", images },
  set_qzone_ban: { user_id: 10002, enable: false },
  get_qzone_share_ark: { feed },
  get_qzone_public_feed_detail: { feed },
  get_qzone_public_comments: { feed, cursor: "opaque==" },
  get_qzone_public_replies: { feed, comment, cursor: "next", page_size: 20 },
  set_qzone_public_upvote: { feed, enable: true },
  set_qzone_public_like: { feed, enable: false },
  set_qzone_public_comment_like: { feed, comment, reply, enable: false },
  comment_qzone_public_feed: { feed, content: "一条评论" },
  reply_qzone_public_feed: { feed, comment, content: [{ type: 0, content: "一条回复" }], reply },
  delete_qzone_public_comment: { feed, comment },
  delete_qzone_public_reply: { feed, comment, reply },
  set_qzone_public_follow: { feed, enable: true },
  forward_qzone_public_feed: { feed, reason: "一条附言" },
};
const specs = new Map(spaceActions.map((entry) => [entry.action, entry]));
const json = (action) => z.toJSONSchema(specs.get(action).schema, { target: "draft-7", io: "input" });
const parse = (action, input) => specs.get(action).schema.parse(input);
function reject(action, ...cases) {
  for (const input of cases) {
    assert.equal(specs.get(action).schema.safeParse(input).success, false, action);
  }
}

test("Qzone actions have strict documented inputs, native names and explicit permissions", () => {
  assert.equal(spaceActions.length, Object.keys(examples).length);
  assert.deepEqual([...specs.keys()].sort(), Object.keys(examples).sort());
  for (const [action, input] of Object.entries(examples)) {
    const { title, access, scope, options } = specs.get(action);
    assert.equal(access, reads.has(action) ? "read" : "write");
    assert.equal(scope, reads.has(action) ? undefined : action === "set_qzone_ban" ? "user" : "account");
    assert.match(title, /[\p{Script=Han}]/u);
    assert.match(options.description, /[\p{Script=Han}]/u);
    const schema = json(action);
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    for (const field of Object.values(schema.properties)) assert.ok(field.description, action);
    assert.deepEqual(parse(action, input), input);
    reject(action, { ...input, extra: 1 }, { ...input, ["__proto__"]: {} }, {});
    for (const key of schema.required ?? []) {
      const partial = { ...input };
      delete partial[key];
      reject(action, partial);
    }
  }
});

test("profile fields distinguish omission from explicit clearing", () => {
  const action = "set_qzone_profile";
  for (const input of [{ name: "" }, { description: "" }, { description: "一段说明" }]) {
    assert.deepEqual(parse(action, input), input);
  }
  reject(action, {}, { name: null }, { description: "\0" }, { description: 1 });
  assert.deepEqual(json(action).anyOf, [{ required: ["name"] }, { required: ["description"] }]);
});

test("public posts preserve literal strings and native RichItems and reject malformed rich content", () => {
  const rich = [
    { type: 0, content: "原始文字", extra: { number: 43 } },
    { type: 1, opaque: [false, 1, "0"] },
  ];
  for (const action of ["comment_qzone_public_feed", "reply_qzone_public_feed"]) {
    const base = action === "reply_qzone_public_feed" ? { feed, comment } : { feed };
    assert.ok(json(action).required.includes("content"));
    reject(action, base);
    for (const content of [rich, JSON.stringify(rich), "[CQ:at,qq=all]"]) {
      const input = { ...base, content };
      assert.deepEqual(parse(action, input), input);
    }
    for (const content of [
      "",
      " ",
      [],
      [{}],
      [1],
      ["hello"],
      { type: 0, content: "文字" },
      [{ type: 0, content: " " }],
      [{ type: "image", data: { file: "file:///tmp/x" } }],
      [{ type: 1, extra: { prototype: true } }],
      [{ type: 1, extra: "界".repeat(22000) }],
      Array(65).fill(rich[0]),
    ]) {
      reject(action, { ...base, content });
    }
    const [plain, items] = json(action).properties.content.anyOf;
    assert.equal(plain.type, "string");
    assert.equal(items.type, "array");
    assert.equal(items.items.type, "object");
    assert.equal(items.maxItems, 64);
  }
  reject(
    "reply_qzone_public_feed",
    { feed, content: "回复", reply },
    { feed, comment, content: "回复", reply: {} },
  );
});

test("image fields share a single budget and only accept trusted references or inline data", () => {
  const inline = "base64://" + "AAAA".repeat(55000);
  for (const action of ["send_qzone_msg", "comment_qzone"]) {
    const base = examples[action];
    assert.deepEqual(parse(action, { ...base, images: [inline] }).images, [inline]);
    reject(
      action,
      { ...base, images: [inline, inline] },
      { ...base, images: [] },
      { ...base, images: Array(10).fill(images[0]) },
    );
    assert.match(json(action).properties.images.description, /384 KiB/);
    for (const file of [
      "/tmp/a",
      "file:///tmp/a",
      "https://example.invalid/a",
      "upload://short",
      "base64://!",
    ]) {
      reject(action, { ...base, images: [file] });
    }
  }
});

test("public deletions distinguish replies from comments and forwarding cannot promise a private audience", () => {
  const remove = "delete_qzone_public_comment";
  const removeReply = "delete_qzone_public_reply";
  assert.equal(specs.get(remove).options.destructive, true);
  assert.equal(specs.get(removeReply).options.destructive, true);
  reject(remove, { feed, comment, reply }, { feed, reply });
  reject(removeReply, { feed, comment }, { feed, reply }, { feed, comment, reply: { id: null } });
  const action = "forward_qzone_public_feed";
  assert.deepEqual(parse(action, { feed }), { feed, reason: "" });
  assert.match(specs.get(action).options.description, /可能公开.*无法指定可见范围/);
  reject(action, { feed, reason: false }, { feed, ugc_right: 64 }, { feed, user_id: 10001 });
});

test("public interactions keep standalone toggles, original like targets and author identity", () => {
  for (const action of [
    "set_qzone_public_upvote",
    "set_qzone_public_like",
    "set_qzone_public_comment_like",
    "set_qzone_public_follow",
  ]) {
    const base = action === "set_qzone_public_comment_like" ? { feed, comment } : { feed };
    assert.deepEqual(parse(action, base), { ...base, enable: true });
    assert.deepEqual(parse(action, { ...base, enable: false }), { ...base, enable: false });
    reject(action, { ...base, enable: "true" }, { ...base, enable: 0 });
    assert.deepEqual(specs.get(action).options.receipt.parse({ feed, private: "unknown" }), {});
  }
  const action = "set_qzone_public_comment_like";
  const noLike = { id: "1", user: { uin: "10004" } };
  reject(
    action,
    { feed, comment: noLike },
    { feed, comment, reply: noLike },
    { feed, comment, reply: { ...reply, like: { id: "" } } },
    { feed, comment, reply: { ...reply, nested: [{ constructor: true }] } },
  );
  assert.deepEqual(parse(action, { feed, comment: noLike, reply }), {
    feed,
    comment: noLike,
    reply,
    enable: true,
  });
  assert.deepEqual(json(action).if.required, ["reply"]);
  assert.deepEqual(json(action).then.properties.reply.properties.like.required, ["id"]);
  assert.deepEqual(json(action).else.properties.comment.properties.like.required, ["id"]);
  reject("set_qzone_public_follow", { feed: { cell_common: {} } }, { feed: { cell_user_info: {} } });
});

test("share card creation needs account access, describes confirmation and omits links from replay", () => {
  const { options, scope } = specs.get("get_qzone_share_ark");
  assert.equal(scope, "account");
  assert.match(options.description, /未登录.*QQ 号.*requires_confirmation.*notice.*确认/);
  const result = { ark: "opaque card", requires_confirmation: true, notice: "confirm first" };
  assert.deepEqual(options.receipt.parse(result), { requires_confirmation: true });
});

test("public comments and replies use distinct original cursors", () => {
  const comments = "get_qzone_public_comments";
  const replies = "get_qzone_public_replies";
  assert.match(json(comments).properties.cursor.description, /attach_info/);
  assert.match(json(replies).properties.cursor.description, /reply_attach_info/);
  reject(comments, { feed }, ...["", " ", 1, "a".repeat(65537)].map((cursor) => ({ feed, cursor })));
  assert.deepEqual(parse(replies, { feed, comment }), { feed, comment, cursor: "", page_size: 20 });
  reject(
    replies,
    { feed, comment: {} },
    { feed, comment: [] },
    { feed, comment: { id: "" } },
    ...[0, 101, 1.5, "20"].map((page_size) => ({ feed, comment, page_size })),
  );
});

test("opaque cells preserve native extensions while rejecting non-JSON values and dangerous keys before parsing", () => {
  const action = "get_qzone_public_feed_detail";
  const schema = json(action).properties.feed;
  assert.equal(schema.type, "object");
  assert.equal(schema.not.propertyNames.not.pattern, "^cell_");
  assert.deepEqual(schema.propertyNames.not.enum, ["__proto__", "constructor", "prototype"]);
  for (const input of [null, 42, [], {}, { tid }, { feed }]) reject(action, { feed: input });
  for (const key of schema.propertyNames.not.enum) {
    const value = { [key]: { poisoned: true } };
    reject(action, { feed: { ...feed, ...value } }, { feed: { ...feed, deep: [value] } });
    reject("get_qzone_public_replies", { feed, comment: { ...comment, nested: value } });
  }
  const circular = {};
  circular.loop = circular;
  const getter = {
    get x() {
      throw new Error("must not call a getter");
    },
  };
  for (const raw of [
    circular,
    getter,
    Object.create({ inherited: 1 }),
    new Date(),
    NaN,
    Infinity,
    undefined,
    1n,
    () => {},
    "\ud800",
  ]) {
    reject(action, { feed: { ...feed, raw } });
  }
});

test("native object limits bound depth, width, total nodes and UTF-8 bytes", () => {
  let nested = 0;
  for (let i = 0; i < 20; i++) nested = [nested];
  const broad = Object.fromEntries(Array.from({ length: 513 }, (_, i) => ["k" + i, i]));
  for (const raw of [
    nested,
    broad,
    Array(1025).fill(0),
    Array(10).fill(Array(900).fill(0)),
    "界".repeat(90000),
  ]) {
    reject("get_qzone_public_feed_detail", { feed: { ...feed, raw } });
  }
});

test("post likes preserve owner and timestamp, while bans require a user target", () => {
  for (const action of ["like_qzone", "unlike_qzone"]) {
    assert.deepEqual(parse(action, { tid }), { tid, abstime: 0 });
    reject(
      action,
      { tid, target_uin: 0 },
      { tid, abstime: -1 },
      { tid, abstime: 1.2 },
      { tid, target_uin: "10001" },
    );
  }
  assert.match(specs.get("unlike_qzone").options.description, /待真机核实/);
  reject("set_qzone_ban", { user_id: 10001 });
  reject("set_qzone_ban", { user_id: 0 }, { target_uin: 10001 }, { user_id: 10001, enable: "false" });
});

test("ordinary comments can have images, threaded replies require paired IDs and text only", () => {
  const action = "comment_qzone";
  const base = { tid, target_uin: 10001, content: "回复" };
  const parent = { ...base, comment_id: "0", comment_uin: 10002 };
  const address = { reply_uin: 10003, reply_name: "小雨" };
  for (const input of [base, parent, { ...parent, ...address }])
    assert.deepEqual(parse(action, input), input);
  reject(
    action,
    { ...base, images: ["file:///tmp/a"] },
    { ...base, comment_id: "0" },
    { ...base, comment_uin: 10002 },
    { ...base, ...address },
    { ...parent, images },
    { ...parent, content: "  " },
    { ...parent, comment_id: 0 },
    { ...parent, comment_id: " " },
    { ...parent, comment_uin: 2 ** 53 },
    { ...parent, reply_uin: 10003 },
    { ...parent, reply_name: "小雨" },
    { ...parent, ...address, reply_name: " " },
    { ...parent, ...address, reply_uin: 2 ** 53 },
  );
  assert.deepEqual(json(action).dependencies.reply_uin, ["reply_name", "comment_id"]);
  assert.deepEqual(json(action).not.required, ["comment_id", "images"]);
  const receipt = specs.get(action).options.receipt;
  for (const result of [
    { comment_id: "" },
    { comment_id: "1", parent_comment_id: "0", parent_comment_uin: 10002 },
  ]) {
    assert.deepEqual(receipt.parse({ ...result, content: "omit" }), result);
  }
});

test("publishing and changing visibility require an unambiguous audience", () => {
  for (const [action, base] of [
    ["send_qzone_msg", { content: "日记" }],
    ["set_qzone_msg_right", { tid }],
  ]) {
    const schema = json(action);
    assert.ok(schema.required.includes("ugc_right"));
    assert.deepEqual(schema.properties.ugc_right.enum, [1, 4, 16, 64, 128]);
    assert.equal(schema.properties.ugc_right.type, "integer");
    assert.deepEqual(schema.if.properties.ugc_right.enum, [16, 128]);
    assert.deepEqual(schema.then.required, ["target_uins"]);
    assert.deepEqual(schema.else.not.required, ["target_uins"]);
    reject(action, base, ...[0, 2, 32, "64", null].map((ugc_right) => ({ ...base, ugc_right })));
    for (const ugc_right of [1, 4, 64]) {
      const input = { ...base, ugc_right };
      assert.deepEqual(parse(action, input), input);
      reject(action, { ...input, target_uins: [10001] });
    }
    for (const ugc_right of [16, 128]) {
      const input = { ...base, ugc_right };
      const valid = { ...input, target_uins: [10001, 10002] };
      assert.deepEqual(parse(action, valid), valid);
      reject(
        action,
        input,
        ...[[], [0], ["10001"], [1.5], [2 ** 53]].map((target_uins) => ({ ...input, target_uins })),
      );
    }
  }
});

test("post writes validate identifiers and text and keep only bounded acknowledgement fields", () => {
  const action = "send_qzone_msg";
  reject(action, { ...examples[action], content: "  " });
  reject("delete_qzone_msg", { tid: "" }, { tid: 1 }, { tid: "https://example.invalid/" });
  assert.equal(specs.get("delete_qzone_msg").options.destructive, true);
  assert.deepEqual(specs.get(action).options.receipt.parse({ tid, time: 1800000000, content: "omit" }), {
    tid,
    time: 1800000000,
  });
  assert.deepEqual(specs.get("set_qzone_msg_right").options.receipt.parse({ ugc_right: 16 }), {
    ugc_right: 16,
  });
});
