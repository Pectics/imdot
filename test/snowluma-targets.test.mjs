import test from "node:test";
import assert from "node:assert/strict";
import { checkWriteTarget } from "../dist/snowluma/targets.js";

const config = { selfId: 10001, writeTargets: { groups: [101, 102], users: [201, 202] } };
const message_id = -555;
const known = { message_id, self_id: config.selfId, message_type: "group", group_id: 101, user_id: 311 };
const verify = (scope, params, source) =>
  checkWriteTarget(
    config,
    params,
    async (id) => {
      assert.equal(id, message_id);
      return source;
    },
    scope,
  );
const blocked = async (...args) => assert.rejects(verify(...args), /不在授权范围/);

test("restrict management to the correct scope, including uin, group members and temporary chats", async () => {
  await verify("user", { uin: 201, categoryId: 2 });
  await blocked("user", { uin: 301 });
  await verify("group", { group_id: 102, user_id: 311 });
  await blocked("group", { group_id: 103, user_id: 201 });
  await blocked("account", { user_id: 201 });
  await blocked("session", { messages: [] });
  await verify("session", { group_id: 102, user_id: 201, message_type: "private" });
  await blocked("session", { group_id: 102, user_id: 311, message_type: "private" });
  await blocked("session", { group_id: 103, user_id: 201, message_type: "private" });
  await verify("request", { user_id: 201, approve: false });
  await blocked("request", { group_id: 103, approve: true });
});
test("check both ends of a forward, but never allow cross-session quotes, todo or read markers", async () => {
  await verify("forward", { message_id, user_id: 201 }, known);
  await verify("forward", { message_id, group_id: 102 }, known);
  await blocked("forward", { message_id, group_id: 102 }, { ...known, group_id: 999 });
  await blocked("forward", { message_id, user_id: 301 }, known);
  await blocked("forward", { message_id }, known);
  await blocked("forward", { user_id: 201 }, known);
  await blocked("message", { message_id, group_id: 102 }, known);
  await blocked("message", { message_id, target_id: 102 }, known);
  await verify("message", { message_id, target_id: 101 }, known);
  await blocked("group", { message_id, group_id: 102 }, known);
  await blocked(
    "session",
    {
      group_id: 101,
      user_id: 201,
      message_type: "private",
      message: [{ type: "reply", data: { id: String(message_id) } }],
    },
    known,
  );
  await blocked("forward", { message_id, user_id: 201 }, { ...known, self_id: 999 });
  const privateMsg = { message_id, user_id: config.selfId, message_type: "private", target_id: 202 };
  await verify("forward", { message_id, group_id: 102 }, privateMsg);
  await blocked("message", { message_id, target_id: 201 }, privateMsg);
  await blocked("forward", { message_id, user_id: 201 }, { ...privateMsg, target_id: 300 });
});

test("a temporary-chat quote requires the actual originating group on the referenced private message", async () => {
  const params = { message_id, message_type: "private", user_id: 201, group_id: 101 };
  const reference = { message_id, user_id: 201, message_type: "private" };
  await blocked("session", params, reference);
  await blocked("session", params, { ...reference, group_id: 102 });
  await verify("session", params, { ...reference, group_id: 101 });
});
