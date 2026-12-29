import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { groupsActions } from "../dist/snowluma/extended/groups.js";

const group = { group_id: 20001 };
const member = { ...group, user_id: 10001 };
const message = { message_id: -123456 };
const todo = { ...group, ...message };
const tag = { group_class: 1, name: "学习" };
const upload = "upload://" + "a".repeat(24);
const notice = { ...group, content: "欢迎参加本周讨论" };
const cases = {
  get_group_share_link: ["read", { ...group, need_short_url: true, src_id: 73, additional_param: "" }],
  get_group_admin_settings: ["read", group],
  get_group_tags: ["read", { group_class: 0 }],
  add_group_tag: ["account", tag],
  delete_group_tag: ["account", tag],
  get_group_admin_permissions: ["read", member],
  get_group_shut_list: ["read", group],
  get_group_at_all_remain: ["read", group],
  set_group_kick: ["group", { ...member, reject_add_request: false }],
  set_group_kick_members: ["group", { ...group, user_id: [10001, 10002], reject_add_request: false }],
  set_group_ban: ["group", { ...member, duration: 600 }],
  set_group_whole_ban: ["group", { ...group, enable: false }],
  set_group_admin: ["group", { ...member, enable: true }],
  set_group_admin_permissions: ["group", { ...member, kick_member: true, kick_member_per_day: 10 }],
  set_group_admin_receive_verify: ["group", { ...member, enable: false }],
  set_group_add_option: ["group", { ...group, add_type: 2, group_question: "用途？", group_answer: "学习" }],
  set_group_search: ["group", { ...group, no_finger_open: 0, no_code_finger_open: 1 }],
  set_group_member_invite_policy: ["group", { ...group, policy: "require_approval" }],
  set_group_new_member_history_visibility: ["group", { ...group, visible: false }],
  set_group_member_permissions: ["group", { ...group, allow_member_upload_album: false }],
  set_group_robot_add_option: ["group", { ...group, robot_member_switch: 1, robot_member_examine: 1 }],
  set_group_card: ["group", { ...member, card: "示例群名片" }],
  set_group_name: ["group", { ...group, group_name: "学习交流群" }],
  set_group_leave: ["group", group],
  set_group_special_title: ["group", { ...member, special_title: "学习委员" }],
  set_group_portrait: ["group", { ...group, file: upload }],
  set_essence_msg: ["message", message],
  delete_essence_msg: ["message", message],
  set_group_reaction: ["message", { ...todo, code: "128077", is_set: true }],
  set_group_sign: ["group", group],
  send_group_sign: ["group", group],
  set_group_todo: ["group", todo],
  complete_group_todo: ["group", todo],
  cancel_group_todo: ["group", todo],
  _send_group_notice: [
    "group",
    {
      ...notice,
      image: upload,
      pinned: 0,
      type: 1,
      send_to_new_members: false,
      is_show_edit_card: 0,
      tip_window_type: 1,
      confirm_required: 0,
    },
  ],
  _del_group_notice: ["group", { ...group, notice_id: "notice-1" }],
};

const specs = Object.fromEntries(groupsActions.map((entry) => [entry.action, entry]));
const schema = (name) => specs[name].schema;
const json = (name) => z.toJSONSchema(schema(name), { target: "draft-7", io: "input" });
function rejects(name, args) {
  assert.equal(schema(name).safeParse(args).success, false, name + " " + JSON.stringify(args));
}

test("group specs expose distinct actions, scoped writes and closed, documented native inputs", () => {
  assert.equal(groupsActions.length, Object.keys(cases).length);
  assert.equal(new Set(groupsActions.map((entry) => entry.title)).size, groupsActions.length);
  for (const [name, [scope, args]] of Object.entries(cases)) {
    const entry = specs[name];
    assert.ok(entry, name);
    assert.equal(entry.access, scope === "read" ? "read" : "write", name);
    assert.equal(entry.scope, scope === "read" ? undefined : scope, name);
    assert.match(entry.title, /\p{Script=Han}/u, name);
    assert.match(entry.options.description, /\p{Script=Han}/u, name);
    assert.deepEqual(entry.schema.parse(args), args, name);
    rejects(name, { ...args, extra: true });
    const input = json(name);
    assert.equal(input.type, "object", name);
    assert.equal(input.additionalProperties, false, name);
    for (const [key, field] of Object.entries(input.properties)) {
      assert.ok(field.description, name + "." + key);
    }
    for (const key of input.required) {
      const missing = { ...args };
      delete missing[key];
      rejects(name, missing);
    }
    if (input.properties.group_id) rejects(name, { ...args, group_id: 0 });
    if (scope === "group") assert.ok(input.required.includes("group_id"), name);
    if (scope === "message") assert.ok(input.required.includes("message_id"), name);
    if (input.properties.message_id) {
      const id = input.properties.message_id;
      assert.deepEqual(id.not, { const: 0 }, name);
      assert.equal(id.minimum, -2147483648, name);
      assert.equal(id.maximum, 2147483647, name);
      for (const message_id of [0, -2147483649, 2147483648, "-1", 0.5]) {
        rejects(name, { ...args, message_id });
      }
      for (const message_id of [-2147483648, 2147483647]) {
        assert.equal(entry.schema.parse({ ...args, message_id }).message_id, message_id, name);
      }
    }
    if (entry.access === "write") {
      const data = name.endsWith("_group_sign") ? {} : null;
      assert.deepEqual(entry.options.receipt.parse(data), data, name);
      assert.equal(entry.options.receipt.safeParse({ unexpected: true }).success, false, name);
    }
  }
});

test("share parameters and account-wide tags use unsigned 32-bit identifiers", () => {
  assert.deepEqual(schema("get_group_share_link").parse(group), group);
  rejects("get_group_share_link", { ...group, need_short_url: 1 });
  for (const value of [-1, 2 ** 32, 1.5, "1"]) {
    rejects("get_group_share_link", { ...group, src_id: value });
    rejects("get_group_tags", { group_class: value });
  }
  for (const name of ["add_group_tag", "delete_group_tag"]) {
    assert.ok(schema(name).safeParse({ ...tag, group_class: 2 ** 32 - 1 }).success);
    rejects(name, { ...tag, ...group });
    rejects(name, { ...tag, name: " " });
    rejects(name, { ...tag, name: "a\0b" });
  }
  assert.equal(specs.delete_group_tag.options.destructive, true);
  rejects("get_group_admin_permissions", { ...group, user_id: "10001" });
});

test("moderation requires explicit duration and switches, with separate single and batch targets", () => {
  for (const name of [
    "set_group_kick",
    "set_group_kick_members",
    "set_group_ban",
    "set_group_whole_ban",
    "set_group_admin",
    "set_group_admin_permissions",
    "set_group_admin_receive_verify",
  ]) {
    assert.equal(specs[name].options.destructive, true, name);
  }
  assert.deepEqual(schema("set_group_kick").parse(member), member);
  rejects("set_group_kick", { ...member, user_id: [10001] });
  rejects("set_group_kick", { ...member, reject_add_request: 1 });
  for (const user_id of [10001, [], [10001, 10001], [0], [10001, "10002"]]) {
    rejects("set_group_kick_members", { ...group, user_id });
  }
  assert.equal(json("set_group_kick_members").properties.user_id.uniqueItems, true);
  rejects("set_group_kick_members", { ...group, user_id: Array.from({ length: 101 }, (_, i) => 10000 + i) });
  assert.equal(schema("set_group_ban").parse({ ...member, duration: 0 }).duration, 0);
  rejects("set_group_ban", member);
  for (const duration of [-1, 0.3, "600"]) rejects("set_group_ban", { ...member, duration });
  for (const name of ["set_group_whole_ban", "set_group_admin", "set_group_admin_receive_verify"]) {
    const target = name === "set_group_whole_ban" ? group : member;
    rejects(name, target);
    rejects(name, { ...target, enable: "false" });
    assert.equal(schema(name).parse({ ...target, enable: false }).enable, false);
  }
});

test("admin removal privileges require an explicit supported daily limit exactly when enabled", () => {
  const name = "set_group_admin_permissions";
  const limits = [0, 5, 10, 20, 50, 100, 200];
  const input = json(name);
  assert.deepEqual(input.properties.kick_member_per_day.enum, limits);
  assert.deepEqual(input.anyOf, [{ required: ["recall_member_message"] }, { required: ["kick_member"] }]);
  assert.deepEqual(input.if, { required: ["kick_member"], properties: { kick_member: { const: true } } });
  assert.deepEqual(input.then, { required: ["kick_member_per_day"] });
  assert.deepEqual(input.else, { not: { required: ["kick_member_per_day"] } });
  for (const recall_member_message of [undefined, false, true]) {
    for (const kick_member of [undefined, false, true]) {
      for (const kick_member_per_day of [undefined, ...limits, 1, 201, "5"]) {
        const args = { ...member };
        if (recall_member_message !== undefined) args.recall_member_message = recall_member_message;
        if (kick_member !== undefined) args.kick_member = kick_member;
        if (kick_member_per_day !== undefined) args.kick_member_per_day = kick_member_per_day;
        const valid =
          kick_member === true
            ? limits.includes(kick_member_per_day)
            : kick_member_per_day === undefined &&
              (kick_member === false || recall_member_message !== undefined);
        if (valid) assert.deepEqual(schema(name).parse(args), args);
        else rejects(name, args);
      }
    }
  }
  rejects(name, { ...member, recall_member_message: 1 });
  rejects(name, { ...member, kick_member: "true", kick_member_per_day: 5 });
});

test("partial group settings require at least one specific change, including false and zero", () => {
  for (const [name, fields, value, invalid] of [
    ["set_group_search", ["no_finger_open", "no_code_finger_open"], 0, [2, -1, false, "1"]],
    [
      "set_group_member_permissions",
      ["allow_member_upload_album", "allow_member_temporary_session", "allow_member_create_group"],
      false,
      [0, "false", null],
    ],
    ["set_group_robot_add_option", ["robot_member_switch", "robot_member_examine"], 0, [-1, 1.5, true, "0"]],
  ]) {
    assert.equal(specs[name].options.destructive, true);
    assert.deepEqual(
      json(name).anyOf,
      fields.map((field) => ({ required: [field] })),
    );
    rejects(name, group);
    for (const key of fields) {
      const args = { ...group, [key]: value };
      assert.deepEqual(schema(name).parse(args), args);
      for (const bad of invalid) rejects(name, { ...group, [key]: bad });
    }
  }
});

test("entry conditions, invite policy and history visibility have no implicit enabling values", () => {
  const add = "set_group_add_option";
  const invite = "set_group_member_invite_policy";
  const history = "set_group_new_member_history_visibility";
  for (const name of [add, invite, history]) {
    assert.equal(specs[name].options.destructive, true);
    rejects(name, group);
  }
  assert.equal(schema(add).parse({ ...group, add_type: 0 }).add_type, 0);
  rejects(add, { ...group, group_question: "用途？" });
  rejects(add, { ...group, add_type: -1 });
  rejects(add, { ...group, add_type: 2, group_answer: 1 });
  for (const policy of ["disabled", "require_approval", "no_approval", "no_approval_under_100"]) {
    assert.equal(schema(invite).parse({ ...group, policy }).policy, policy);
  }
  rejects(invite, { ...group, policy: "auto" });
  rejects(history, { ...group, visible: 0 });
});

test("profile edits distinguish explicit empty values from omissions and leaving requires only a group", () => {
  for (const [name, field] of [
    ["set_group_card", "card"],
    ["set_group_special_title", "special_title"],
  ]) {
    assert.equal(specs[name].options.destructive, true);
    rejects(name, member);
    rejects(name, { ...member, [field]: " " });
    assert.equal(schema(name).parse({ ...member, [field]: "" })[field], "");
  }
  assert.equal(specs.set_group_name.options.destructive, true);
  rejects("set_group_name", group);
  rejects("set_group_name", { ...group, group_name: "" });
  rejects("set_group_name", { ...group, group_name: "\ud800" });
  assert.equal(specs.set_group_leave.options.destructive, true);
  rejects("set_group_leave", { ...group, is_dismiss: true });
  rejects("set_group_leave", member);
});

test("group images accept only upload references and small inline data", () => {
  for (const [name, target, key] of [
    ["set_group_portrait", group, "file"],
    ["_send_group_notice", notice, "image"],
  ]) {
    assert.equal(specs[name].options.destructive, true);
    for (const file of [upload, "base64://YQ=="]) {
      assert.equal(schema(name).parse({ ...target, [key]: file })[key], file);
    }
    for (const file of [
      "",
      "/tmp/avatar",
      "../avatar",
      "file:///avatar",
      "https://example.invalid/p.png",
      "upload://short",
      upload + "/other",
      "base64://bad!",
    ]) {
      rejects(name, { ...target, [key]: file });
    }
  }
});

test("essence edits use only the message, reactions allow an extra group check, todos require both IDs", () => {
  rejects("set_essence_msg", todo);
  rejects("delete_essence_msg", todo);
  assert.equal(specs.delete_essence_msg.options.destructive, true);
  const reaction = "set_group_reaction";
  const args = { ...message, code: "128077" };
  assert.deepEqual(schema(reaction).parse(args), args);
  assert.equal(schema(reaction).parse({ ...args, is_set: false }).is_set, false);
  rejects(reaction, { ...args, code: 128077 });
  rejects(reaction, { ...args, code: " " });
  rejects(reaction, { ...args, is_set: 1 });
  for (const name of ["set_group_todo", "complete_group_todo", "cancel_group_todo"]) {
    rejects(name, message);
    rejects(name, { ...group, message_seq: 123 });
  }
  assert.equal(specs.cancel_group_todo.options.destructive, true);
});

test("both sign-in names take a group and return a strictly empty object", () => {
  for (const name of ["set_group_sign", "send_group_sign"]) {
    rejects(name, member);
    assert.equal(specs[name].options.receipt.safeParse(null).success, false);
  }
  assert.deepEqual(json("set_group_sign"), json("send_group_sign"));
});

test("notices require matching publication options and keep edit and acknowledgement prompts off", () => {
  const name = "_send_group_notice";
  const input = json(name);
  assert.deepEqual(input.required, ["group_id", "content"]);
  assert.deepEqual(input.properties.type.enum, [1, 20]);
  assert.deepEqual(input.anyOf, [
    { properties: { type: { const: 1 }, send_to_new_members: { const: false } } },
    { properties: { type: { const: 20 }, send_to_new_members: { const: true } } },
  ]);
  assert.deepEqual(schema(name).parse(notice), { ...notice, is_show_edit_card: 0, confirm_required: 0 });
  assert.equal(input.properties.is_show_edit_card.default, 0);
  assert.equal(input.properties.confirm_required.default, 0);
  for (const [type, flag] of [
    [1, false],
    [20, true],
  ]) {
    assert.ok(schema(name).safeParse({ ...notice, type }).success);
    assert.ok(schema(name).safeParse({ ...notice, send_to_new_members: flag }).success);
    assert.ok(schema(name).safeParse({ ...notice, type, send_to_new_members: flag }).success);
    rejects(name, { ...notice, type, send_to_new_members: !flag });
  }
  for (const key of ["pinned", "is_show_edit_card", "tip_window_type", "confirm_required"]) {
    for (const value of [0, 1]) assert.equal(schema(name).parse({ ...notice, [key]: value })[key], value);
    for (const bad of [true, -1, 2, 0.5, "1"]) rejects(name, { ...notice, [key]: bad });
  }
  rejects(name, { ...notice, type: 2 });
  rejects(name, { ...notice, send_to_new_members: 1 });
  rejects(name, { ...notice, content: " " });
});

test("notice deletion takes exactly one non-empty announcement identifier", () => {
  const name = "_del_group_notice";
  assert.equal(specs[name].options.destructive, true);
  assert.deepEqual(json(name).oneOf, [{ required: ["fid"] }, { required: ["notice_id"] }]);
  for (const field of ["fid", "notice_id"]) {
    const args = { ...group, [field]: "notice-1" };
    assert.deepEqual(schema(name).parse(args), args);
    for (const value of ["", " ", 1, "https://example.invalid/a"])
      rejects(name, { ...group, [field]: value });
  }
  rejects(name, group);
  rejects(name, { ...group, fid: "notice-1", notice_id: "notice-1" });
});
