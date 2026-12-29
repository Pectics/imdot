import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { RequestInbox } from "../dist/snowluma/requests.js";
import { requestActions } from "../dist/snowluma/extended/requests.js";

const start = Date.now();
const time = Math.floor(start / 1000);
const self_id = 101,
  user_id = 204,
  group_id = 502;
const event = {
  self_id,
  time,
  post_type: "request",
  request_type: "friend",
  user_id,
  comment: "fixture",
  flag: "uid-for-fixture",
};
const friend = "set_friend_add_request",
  group = "set_group_add_request",
  doubt = "set_doubt_friends_add_request";
const schema = (name) => requestActions.find((entry) => entry.action === name).schema;

test("the live inbox filters before paginating and reaches older entries", () => {
  const inbox = new RequestInbox();
  const listing = schema("list_pending_requests");
  for (let i = 0; i < 105; i++) {
    inbox.observe({ ...event, flag: "friend-" + i, user_id: user_id + i }, self_id);
  }
  inbox.observe({ ...event, request_type: "group", sub_type: "add", group_id, flag: "add:502:uid" }, self_id);
  const older = inbox.list(listing.parse({ request_type: "friend", offset: 100, count: 100 }));
  assert.deepEqual(
    older.map((r) => r.user_id),
    [208, 207, 206, 205, 204],
  );
  assert.equal(inbox.list({ offset: 106 }).length, 0);
  assert.deepEqual(
    inbox.list({ user_id }).map((r) => r.request_type),
    ["group", "friend"],
  );
  assert.equal(inbox.list({ group_id, sub_type: "add", user_id }).length, 1);
  assert.deepEqual(inbox.list({ group_id, sub_type: "invite" }), []);
  assert.deepEqual(inbox.list({ group_id: group_id + 1 }), []);
  for (const args of [
    { offset: -1 },
    { offset: 0.5 },
    { count: 101 },
    { user_id: 0 },
    { group_id: "502" },
    { request_type: "friend", group_id },
    { request_type: "friend", sub_type: "add" },
    { flag: "raw" },
  ])
    assert.equal(listing.safeParse(args).success, false);
  const json = z.toJSONSchema(listing, { target: "draft-7", io: "input" });
  assert.equal(json.properties.offset.minimum, 0);
  assert.equal(json.if.properties.request_type.const, "friend");
});

test("one decision requires a current account-bound request, explicit target and boolean", () => {
  const inbox = new RequestInbox();
  for (const change of [
    { self_id: 2 },
    { flag: "" },
    { user_id: self_id },
    { post_type: "message" },
    { group_id },
  ])
    inbox.observe({ ...event, ...change }, self_id);
  assert.deepEqual(inbox.list({}), []);
  inbox.observe(event, self_id);
  const [pending] = inbox.list({});
  assert.equal(pending.user_id, user_id);
  assert.equal(JSON.stringify(pending).includes(event.flag), false);
  const params = { approval_id: pending.approval_id, user_id, approve: false };
  assert.equal(schema(friend).safeParse(params).success, true);
  for (const invalid of [
    { approve: undefined },
    { approve: 0 },
    { user_id: undefined },
    { flag: event.flag },
    { approval_id: event.flag },
  ])
    assert.equal(schema(friend).safeParse({ ...params, ...invalid }).success, false);
  for (const [method, override] of [
    [doubt, {}],
    [friend, { user_id: 2 }],
    [friend, { group_id }],
    [friend, { approval_id: event.flag }],
    [friend, { approve: undefined }],
  ])
    assert.throws(() => inbox.consume(method, { ...params, ...override }), /失效/);
  assert.deepEqual(inbox.consume(friend, params), { flag: event.flag, approve: false });
  inbox.observe(event, self_id);
  assert.deepEqual(inbox.list({}), []);
  assert.throws(() => inbox.consume(friend, params), /失效/);
  inbox.observe({ ...event, time: time + 1 }, self_id);
  assert.notEqual(inbox.list({})[0].approval_id, pending.approval_id);
  inbox.clear();
  assert.deepEqual(inbox.list({}), []);
});
test("approval IDs expire, are bounded, and cover only the latest observation of a reusable UID", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const inbox = new RequestInbox();
  inbox.observe(event, self_id);
  const [{ approval_id }] = inbox.list({});
  inbox.observe({ ...event, time: time + 2 }, self_id);
  inbox.observe(event, self_id);
  assert.throws(() => inbox.consume(friend, { approval_id, user_id, approve: true }), /失效/);
  for (let i = 0; i < 256; i++) inbox.observe({ ...event, flag: "flag-" + i }, self_id);
  assert.equal(inbox.list({ count: 999 }).length, 256);
  assert.equal(inbox.list({}).length, 50);
  t.mock.timers.tick(900000);
  assert.deepEqual(inbox.list({}), []);
});
const groupRow = {
  group_id,
  request_id: 123,
  flag: "slreq:1:123:502:1:0",
  checked: false,
  target_uin: user_id,
};
const system = "get_group_system_msg";
const liveGroup = { ...event, group_id, request_type: "group", sub_type: "add", flag: groupRow.flag };

test("legacy group approvals rotate for newer requests, ignore stale packets and reject ambiguous generations", () => {
  const inbox = new RequestInbox();
  const legacy = { ...liveGroup, flag: "add:502:uid" };
  const decision = (approval_id) => ({ approval_id, group_id, sub_type: "add", approve: false });
  for (const flag of ["add:502:", "add:503:uid", "invite:502:uid", "add:502:uid:extra"])
    inbox.observe({ ...legacy, flag }, self_id);
  assert.deepEqual(inbox.list({}), []);
  inbox.observe(legacy, self_id);
  const [first] = inbox.list({});
  inbox.observe(legacy, self_id);
  assert.deepEqual(inbox.list({}), [first]);
  const next = { ...legacy, time: time + 2, comment: "again" };
  inbox.observe(next, self_id);
  const [second] = inbox.list({});
  assert.ok(second.approval_id);
  assert.notEqual(first.approval_id, second.approval_id);
  inbox.observe(legacy, self_id);
  assert.deepEqual(inbox.list({}), [second]);
  assert.throws(() => inbox.consume(group, decision(first.approval_id)), /失效/);
  assert.deepEqual(inbox.consume(group, decision(second.approval_id)), {
    flag: legacy.flag,
    sub_type: "add",
    approve: false,
  });
  inbox.observe(next, self_id);
  assert.deepEqual(inbox.list({}), []);
  inbox.observe({ ...next, time: time + 3 }, self_id);
  const [latest] = inbox.list({});
  assert.ok(latest.approval_id);
  inbox.observe({ ...next, time: time + 3, comment: "changed" }, self_id);
  assert.equal(inbox.list({})[0].approval_id, undefined);
  assert.throws(() => inbox.consume(group, decision(latest.approval_id)), /失效/);
});

test("canonical groups reject mismatched account, sequence and role; duplicate timestamps cannot revive a decision", () => {
  const inbox = new RequestInbox();
  for (const fields of [{ self_id: 222 }, { request_id: 124 }, { sub_type: "invite" }, { group_id: 333 }])
    inbox.observe({ ...liveGroup, ...fields }, self_id);
  assert.deepEqual(inbox.list({}), []);
  inbox.observe(liveGroup, self_id);
  const [first] = inbox.list({});
  inbox.observe({ ...liveGroup, time: time + 1 }, self_id);
  assert.deepEqual(inbox.list({}), [first]);
  inbox.consume(group, { approval_id: first.approval_id, group_id, sub_type: "add", approve: true });
  inbox.observe({ ...liveGroup, time: time + 2 }, self_id);
  assert.deepEqual(inbox.list({}), []);
  assert.equal(inbox.decorate(system, [groupRow])[0].approval_id, undefined);
});

test("conflicting people revoke previously issued identifiers across live and history views", () => {
  for (const original of [event, liveGroup, { ...liveGroup, flag: "add:502:uid" }]) {
    const inbox = new RequestInbox();
    inbox.observe(original, self_id);
    const [{ approval_id }] = inbox.list({});
    if (original === liveGroup) {
      const [conflict] = inbox.decorate(system, [{ ...groupRow, target_uin: user_id + 1 }]);
      assert.equal(conflict.approval_id, undefined);
    } else inbox.observe({ ...original, user_id: user_id + 1, time: time + 1 }, self_id);
    inbox.observe(original, self_id);
    assert.equal(inbox.list({})[0].approval_id, undefined);
    const isFriend = original === event;
    const target = isFriend ? { user_id } : { group_id, sub_type: "add" };
    assert.throws(
      () => inbox.consume(isFriend ? friend : group, { ...target, approval_id, approve: true }),
      /失效/,
    );
  }
});

test("a history page exposes only decisions still valid after all its rows", () => {
  const inbox = new RequestInbox();
  const row = { uid: "doubt", user_id, reqTime: time };
  const action = "get_doubt_friends_add_request";
  const [older, current] = inbox.decorate(action, [row, { ...row, reqTime: time + 1 }]);
  assert.equal(older.approval_id, undefined);
  assert.ok(current.approval_id);
  const [conflict] = inbox.decorate(action, [{ ...row, reqTime: time + 1, user_id: user_id + 1 }]);
  assert.equal(conflict.approval_id, undefined);
  assert.throws(
    () => inbox.consume(doubt, { approval_id: current.approval_id, user_id, approve: false }),
    /失效/,
  );
  const pending = inbox.decorate(system, [groupRow, { ...groupRow, checked: true }]);
  assert.ok(pending.every((r) => !r.approval_id));
});

test("a newer unresolved doubt row invalidates the older UID, even if it arrives first", () => {
  const inbox = new RequestInbox();
  const row = { uid: "doubt", user_id, reqTime: time };
  const action = "get_doubt_friends_add_request";
  const [first] = inbox.decorate(action, [row]);
  const newer = { ...row, user_id: 0, reqTime: time + 1 };
  const result = inbox.decorate(action, [newer, row]);
  assert.ok(result.every((item) => !item.approval_id));
  assert.throws(
    () => inbox.consume(doubt, { approval_id: first.approval_id, user_id, approve: true }),
    /失效/,
  );
  const [resolved] = inbox.decorate(action, [{ ...newer, user_id }]);
  assert.ok(resolved.approval_id && resolved.approval_id !== first.approval_id);
});

test("canonical invitations match the same participant across sources and retain the observed inviter", () => {
  for (const type of [2, 22]) {
    const inbox = new RequestInbox();
    const flag = "slreq:1:123:502:" + type + ":0";
    const target_uin = type === 2 ? 0 : 333;
    const row = { ...groupRow, flag, target_uin, invitor_uin: type === 2 ? user_id : undefined };
    const [pending] = inbox.decorate(system, [row]);
    const invite = { ...liveGroup, flag, sub_type: "invite", invited_id: target_uin };
    inbox.observe(invite, self_id);
    assert.ok(pending.approval_id);
    assert.equal(inbox.list({})[0].approval_id, pending.approval_id);
    inbox.observe({ ...invite, user_id: user_id + 1 }, self_id);
    assert.equal(inbox.list({})[0].approval_id, undefined);
    assert.equal(inbox.decorate(system, [row])[0].approval_id, undefined);
    assert.throws(
      () =>
        inbox.consume(group, {
          group_id,
          sub_type: "invite",
          approval_id: pending.approval_id,
          approve: true,
        }),
      /失效/,
    );
  }
});

test("history cannot evict live requests, and a checked canonical row revokes its live ticket", () => {
  const inbox = new RequestInbox();
  inbox.observe(event, self_id);
  const [pending] = inbox.list({});
  const [ticket] = inbox.decorate(system, [groupRow]);
  inbox.observe({ ...event, group_id, request_type: "group", sub_type: "add", flag: groupRow.flag }, self_id);
  assert.equal(inbox.list({ group_id })[0].approval_id, ticket.approval_id);
  inbox.decorate(
    system,
    Array.from({ length: 300 }, (_, i) => ({
      ...groupRow,
      request_id: i + 200,
      flag: "slreq:1:" + (i + 200) + ":502:1:0",
      checked: i % 2 === 0,
    })),
  );
  assert.equal(inbox.list({ group_id })[0].approval_id, ticket.approval_id);
  inbox.decorate(system, [{ ...groupRow, checked: true }]);
  assert.deepEqual(inbox.list({}), [pending]);
  assert.throws(() => inbox.consume(group, { ...ticket, approve: true }), /失效/);
  assert.deepEqual(inbox.consume(friend, { ...pending, approve: false }), {
    flag: event.flag,
    approve: false,
  });
});

test("idle expiry removes both stores at each deadline and clearing cancels cleanup", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const inbox = new RequestInbox();
  inbox.observe(event, self_id);
  t.mock.timers.tick(5000);
  inbox.decorate(system, [groupRow]);
  t.mock.timers.tick(895000);
  // Inspect storage directly. Calling list() would mask a missing timer by pruning lazily.
  assert.equal(inbox.live.size, 0);
  assert.equal(inbox.history.size, 1);
  t.mock.timers.tick(5000);
  assert.equal(inbox.history.size, 0);
  assert.equal(inbox.timer, undefined);
  inbox.observe(event, self_id);
  inbox.clear();
  assert.equal(inbox.timer, undefined);
  assert.equal(inbox.live.size, 0);
});

test("unknown live identities stay visible without issuing an approval", () => {
  for (const change of [
    { user_id: 0 },
    { user_id: undefined },
    { request_type: "group", sub_type: "add", group_id, user_id: 0, flag: groupRow.flag },
    { request_type: "group", sub_type: "invite", group_id, flag: "slreq:1:123:502:22:0", invited_id: 0 },
    { request_type: "group", sub_type: "invite", group_id, flag: "slreq:1:123:502:2:0", invited_id: 302 },
  ]) {
    const inbox = new RequestInbox();
    inbox.observe({ ...event, ...change }, self_id);
    const [shown] = inbox.list({});
    assert.equal(shown.comment, event.comment);
    assert.equal(shown.approval_id, undefined);
    assert.equal(shown.flag, undefined);
    assert.throws(() => inbox.consume(friend, { user_id, approve: true }), /失效/);
  }
});

test("group list identity depends on the native role and source", () => {
  const selfInvite = { ...groupRow, flag: "slreq:1:123:502:2:0", target_uin: 0, target_status: "unknown" };
  const otherInvite = { ...groupRow, flag: "slreq:1:123:502:22:1" };
  const filtered = "get_group_ignored_notifies";
  for (const [action, row, expected] of [
    [system, groupRow, true],
    [system, { ...groupRow, target_status: "unknown" }, false],
    [system, { ...groupRow, target_uin: 0 }, false],
    [system, { ...groupRow, requester_uin: user_id + 1 }, false],
    [filtered, { ...groupRow, target_uin: undefined, requester_uin: user_id }, true],
    [system, { ...selfInvite, invitor_uin: user_id }, true],
    [system, { ...selfInvite, requester_uin: user_id }, true],
    [system, { ...selfInvite, invitor_uin: user_id, invitor_status: "unknown" }, false],
    [system, { ...selfInvite, invitor_uin: user_id, requester_uin: user_id + 1 }, false],
    [filtered, { ...selfInvite, requester_uin: self_id }, false],
    [filtered, { ...selfInvite, requester_uin: self_id, invitor_uin: user_id }, true],
    [system, otherInvite, true],
    [system, { ...otherInvite, target_uin: 0, invitor_uin: user_id }, false],
    [system, { ...otherInvite, target_status: "unknown" }, false],
  ]) {
    const inbox = new RequestInbox();
    const [result] = inbox.decorate(action, [{ ...row, message: "details" }]);
    assert.equal(Boolean(result.approval_id), expected, JSON.stringify(row));
    assert.equal(result.message, "details");
    assert.equal(result.flag, undefined);
  }
});

test("unresolved or contradictory history cannot leave a live group approval usable", () => {
  for (const change of [{ target_status: "unknown" }, { requester_uin: user_id + 1 }]) {
    const inbox = new RequestInbox();
    inbox.observe(liveGroup, self_id);
    const [{ approval_id }] = inbox.list({});
    const [row] = inbox.decorate(system, [{ ...groupRow, ...change }]);
    assert.equal(row.approval_id, undefined);
    const [visible] = inbox.list({});
    assert.equal(visible.approval_id, undefined);
    assert.equal(visible.comment, event.comment);
    assert.throws(
      () => inbox.consume(group, { approval_id, group_id, sub_type: "add", approve: true }),
      /失效/,
    );
  }
});

test("canonical group flags are validated against sequence, group, subtype and current state", () => {
  const inbox = new RequestInbox();
  const row = {
    group_id,
    request_id: 123,
    flag: "slreq:1:123:502:2:0",
    checked: false,
    invitor_uin: user_id,
  };
  for (const change of [
    { checked: true },
    { request_id: 4 },
    { group_id: 5 },
    { flag: "123" },
    { flag: "slreq:1:123:502:4:0" },
  ]) {
    const [bad] = new RequestInbox().decorate("get_group_system_msg", [{ ...row, ...change }]);
    assert.equal(bad.approval_id, undefined);
    assert.equal(bad.flag, undefined);
  }
  const [issued] = inbox.decorate("get_group_ignored_notifies", [row]);
  assert.equal(issued.sub_type, "invite");
  assert.ok(issued.approval_id);
  const params = {
    approval_id: issued.approval_id,
    group_id,
    sub_type: "invite",
    approve: false,
    reason: "decline",
  };
  assert.throws(() => inbox.consume(group, { ...params, sub_type: "add" }), /失效/);
  assert.throws(() => inbox.consume(group, { ...params, group_id: 1 }), /失效/);
  assert.throws(() => inbox.consume(group, { ...params, user_id }), /失效/);
  assert.deepEqual(inbox.consume(group, params), {
    flag: row.flag,
    sub_type: "invite",
    approve: false,
    reason: "decline",
  });
  assert.equal(inbox.decorate("get_group_system_msg", [row])[0].approval_id, undefined);
  inbox.observe({ ...event, request_type: "group", sub_type: "add", group_id, flag: "add:502:uid" }, self_id);
  const [invite] = inbox.list({ request_type: "group" });
  assert.equal(invite.group_id, group_id);
  assert.equal(inbox.list({ request_type: "friend" }).length, 0);
});
test("doubt inbox validates the observed UID and does not leak into the live request list", () => {
  const inbox = new RequestInbox();
  const row = { uid: "uid-only", user_id, reqTime: time };
  const [ticket, unknown] = inbox.decorate("get_doubt_friends_add_request", [row, { ...row, user_id: 0 }]);
  assert.ok(ticket.approval_id);
  assert.equal(Object.hasOwn(ticket, "uid"), false);
  assert.equal(Object.hasOwn(unknown, "uid"), false);
  assert.equal(unknown.approval_id, undefined);
  assert.deepEqual(inbox.list({}), []);
  const params = { approval_id: ticket.approval_id, user_id, approve: true };
  assert.throws(() => inbox.consume(friend, params), /失效/);
  assert.deepEqual(inbox.consume(doubt, params), { flag: row.uid, approve: true });
});

test("all inbox reads redact native handles and ignore untrusted approval fields, even on malformed rows", () => {
  const inbox = new RequestInbox();
  const row = {
    uid: "raw-uid",
    flag: "raw-flag",
    approval_id: "untrusted",
    nested: { uid: "copy" },
    message: "hello",
    checked: false,
  };
  for (const action of [
    system,
    "get_group_ignored_notifies",
    "get_group_ignore_add_request",
    "get_doubt_friends_add_request",
  ]) {
    assert.deepEqual(inbox.decorate(action, [row]), [{ message: "hello", checked: false }]);
    assert.throws(() => inbox.decorate(action, row), /申请列表格式异常/);
  }
  assert.deepEqual(inbox.decorate("get_friend_list", [row]), [row]);
});
