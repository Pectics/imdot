import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { configFile, connect, freePort, httpFrontend, until } from "./support.mjs";
import { daemonReady, snowFixture, self, group, peer } from "./snowluma.mjs";
import { allReads, allWrites, toolName } from "../dist/snowluma/extended/index.js";

async function fixture(t, override = {}) {
  const snow = await snowFixture(t);
  const port = await freePort();
  const file = configFile(t, {
    version: 1,
    mcp: { port },
    snowluma: {
      ...snow.config,
      reads: allReads,
      writes: allWrites,
      events: false,
      timeoutMs: 2000,
      ...override,
    },
  });
  const daemon = await daemonReady(t, file);
  await httpFrontend(t, file);
  const [http, stdio] = await Promise.all([connect(t, file, port), connect(t, file)]);
  const call =
    (client) =>
    (action, args = {}) =>
      client.callTool({ name: toolName(action), arguments: args });
  const calls = (name) => snow.calls.filter((x) => x.action === name).map((x) => x.params);
  return { snow, daemon, http, stdio, web: call(http), local: call(stdio), calls };
}
function data(result) {
  assert.equal(result.isError, undefined, result.isError ? result.content[0].text : undefined);
  assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
  assert.equal(result.structuredContent.retcode, 0);
  return result.structuredContent.data;
}
const friendEvent = () => ({
  time: Math.floor(Date.now() / 1000),
  self_id: self,
  post_type: "request",
  request_type: "friend",
  user_id: peer,
  flag: "opaque-test-flag",
  comment: "arbitrary applicant text",
});

test("HTTP and stdio discover identical full catalogs and share one-time, observed approval handles", async (t) => {
  const { snow, web, local, calls, http, stdio, daemon } = await fixture(t);
  const [a, b] = await Promise.all([http.listTools(), stdio.listTools()]);
  const expected = [...allReads, ...allWrites].map(toolName).sort();
  assert.deepEqual(a.tools.map((t) => t.name).sort(), expected);
  assert.deepEqual(b.tools.map((t) => t.name).sort(), expected);
  const groupFlag = "slreq:1:100:" + group + ":1:0";
  snow.respond = ({ action, params }, reply) => {
    if (action === "get_msg")
      return reply({
        self_id: self,
        message_id: -23,
        message: [{ type: "forward", data: { res_id: "group-resource" } }],
      });
    if (action === "get_forward_msg") return reply({ messages: [params] });
    if (action === "get_group_system_msg")
      return reply([{ group_id: group, request_id: 100, target_uin: peer, checked: false, flag: groupFlag }]);
    if (action === "get_doubt_friends_add_request")
      return reply([{ user_id: peer, uid: "test-doubt-uid", reqTime: 1800000000 }]);
    return reply(null);
  };
  assert.deepEqual(data(await web("get_forward_msg", { message_id: "-23" })), {
    messages: [{ id: "group-resource" }],
  });
  assert.equal((await local("get_forward_msg", { message_id: -24 })).isError, true);
  assert.deepEqual(calls("get_forward_msg"), [{ id: "group-resource" }]);
  snow.send({ ...friendEvent(), self_id: self + 1 });
  snow.send(friendEvent());
  const [row] = data(await web("list_pending_requests"));
  assert.equal(row.user_id, peer);
  assert.equal(row.flag, undefined);
  assert.ok(row.approval_id);
  assert.deepEqual(calls("list_pending_requests"), []);
  assert.deepEqual(calls("set_friend_add_request"), []);
  const decision = { approval_id: row.approval_id, user_id: peer, approve: false };
  for (const bad of [
    { approve: undefined },
    { user_id: peer + 1 },
    { approval_id: undefined, flag: "opaque-test-flag" },
  ]) {
    assert.equal((await local("set_friend_add_request", { ...decision, ...bad })).isError, true);
  }
  assert.deepEqual(calls("set_friend_add_request"), []);
  const keyed = { ...decision, idempotency_key: "refuse-once" };
  for (const res of await Promise.all([
    web("set_friend_add_request", keyed),
    local("set_friend_add_request", keyed),
  ]))
    assert.equal(data(res), null);
  assert.equal((await local("set_friend_add_request", decision)).isError, true);
  assert.deepEqual(calls("set_friend_add_request"), [{ approve: false, flag: "opaque-test-flag" }]);
  assert.deepEqual(data(await local("list_pending_requests")), []);
  const [pending] = data(await local("get_group_system_msg", { group_id: group, only_pending: true }));
  assert.equal(pending.flag, undefined);
  assert.equal(pending.sub_type, "add");
  const groupDecision = {
    group_id: group,
    approval_id: pending.approval_id,
    sub_type: "add",
    approve: false,
    reason: "fixture",
  };
  assert.equal((await web("set_group_add_request", { ...groupDecision, group_id: group + 1 })).isError, true);
  data(await web("set_group_add_request", groupDecision));
  assert.deepEqual(calls("set_group_add_request"), [
    { flag: groupFlag, sub_type: "add", approve: false, reason: "fixture" },
  ]);
  const [doubt] = data(await local("get_doubt_friends_add_request"));
  assert.ok(doubt.approval_id);
  assert.equal(doubt.uid, undefined);
  data(
    await web("set_doubt_friends_add_request", {
      approval_id: doubt.approval_id,
      user_id: peer,
      approve: true,
    }),
  );
  assert.deepEqual(calls("set_doubt_friends_add_request"), [{ flag: "test-doubt-uid", approve: true }]);
  assert.doesNotMatch(daemon.capture.stderr, /opaque-test|test-doubt|arbitrary applicant/);
});

const streamPacket = (echo, data) => ({ stream: "stream-action", status: "ok", retcode: 0, echo, data });
function sendFrames(snow, echo, text) {
  const frame = (data) => snow.send(streamPacket(echo, data));
  const file_name = "payload.bin";
  frame({ type: "stream", data_type: "file_info", file_size: text.length, file_name, chunk_size: 65536 });
  const parts = [text.slice(0, 1), text.slice(1)];
  for (const [index, chunk] of parts.entries()) {
    const data = Buffer.from(chunk).toString("base64");
    frame({
      type: "stream",
      data_type: "file_chunk",
      index,
      data,
      base64_size: data.length,
      size: chunk.length,
      progress: 0,
    });
  }
  frame({
    type: "response",
    data_type: "file_complete",
    file_name,
    total_chunks: 2,
    total_bytes: text.length,
    message: "Download completed",
  });
}

test("streaming WebSocket calls return one MCP result, hide paths and invalidate references on reconnect", async (t) => {
  const { snow, web, local, calls, daemon } = await fixture(t);
  const text = "hello";
  const sha256 = createHash("sha256").update(text).digest("hex");
  const stream_id = "fixture-client";
  let path;
  snow.respond = ({ action, params: p, echo }, reply) => {
    if (action === "upload_file_stream") {
      const common = { stream_id: p.stream_id, received_chunks: 1, total_chunks: 1 };
      if (p.is_complete) {
        path = "/safe/stream/" + p.stream_id + "__hello.txt";
        return snow.send(
          streamPacket(echo, {
            ...common,
            type: "response",
            status: "file_complete",
            file_name: "hello.txt",
            file_size: 5,
            sha256,
            file_path: path,
          }),
        );
      }
      return snow.send(streamPacket(echo, { ...common, type: "stream", status: "chunk_received" }));
    }
    if (action === "download_file_stream") return sendFrames(snow, echo, text);
    if (action === "download_file") return reply({ file: "/sandbox/data/downloads/" + p.name });
    if (action === "set_qq_avatar") return reply(null);
    if (action === "send_msg") return reply({ message_id: -761 });
    if (action === "test_download_stream") {
      for (let i = 0; i < 10; i++)
        snow.send(streamPacket(echo, { type: "stream", data_type: "data_chunk", data: String(i) }));
      return snow.send(streamPacket(echo, { type: "response", data_type: "data_complete", data: "ok" }));
    }
    if (action === "download_file_image_stream")
      return snow.send(
        streamPacket(echo, {
          type: "stream",
          data_type: "file_info",
          file_size: 3 * 1024 * 1024,
          file_name: "large",
          chunk_size: 65536,
        }),
      );
    if (action === ".ocr_image") return reply({ texts: [] });
    return reply(null, 400);
  };
  const chunk = {
    stream_id,
    filename: "hello.txt",
    file_size: 5,
    total_chunks: 1,
    chunk_index: 0,
    chunk_data: "aGVsbG8=",
    idempotency_key: "chunk",
  };
  assert.equal(data(await web("upload_file_stream", chunk)).stream_id, stream_id);
  assert.equal(data(await local("upload_file_stream", chunk)).received_chunks, 1);
  const completed = { stream_id, is_complete: true, expected_sha256: sha256, idempotency_key: "merge" };
  const file = data(await local("upload_file_stream", completed)).file_path;
  assert.match(file, /^upload:\/\//);
  const replay = await web("upload_file_stream", completed);
  assert.ok(!JSON.stringify(replay).includes(path));
  assert.equal(data(replay).file_path, file);
  const upload = calls("upload_file_stream");
  assert.equal(upload.length, 2);
  assert.notEqual(upload[0].stream_id, stream_id);
  assert.equal(upload[0].stream_id, upload[1].stream_id);
  const [download, diagnostic, oversized] = await Promise.all([
    web("download_file_stream", { file }),
    local("test_download_stream"),
    local("download_file_image_stream", { file_id: "media-id" }),
  ]);
  assert.equal(data(download).base64, "aGVsbG8=");
  assert.equal(data(diagnostic).chunks.length, 10);
  assert.equal(oversized.isError, true);
  assert.match(oversized.content[0].text, /2 MiB/);
  assert.deepEqual(calls("download_file_stream"), [{ file: path }]);
  data(
    await web("send_msg", {
      user_id: peer,
      message: [
        { type: "image", data: { file } },
        { type: "text", data: { text: file } },
      ],
    }),
  );
  assert.deepEqual(calls("send_msg"), [
    {
      user_id: peer,
      message: [
        { type: "image", data: { file: path } },
        { type: "text", data: { text: file } },
      ],
    },
  ]);
  const save = { base64: "YQ==", name: "cover.png", idempotency_key: "save-once" };
  const saved = data(await local("download_file", save));
  assert.match(saved.file, /^upload:\/\//);
  assert.equal((await web("download_file_stream", saved)).isError, true);
  data(await web("set_qq_avatar", saved));
  assert.match(calls("set_qq_avatar")[0].file, /^\/sandbox\/data\/downloads\/[\w-]+\.png$/);
  assert.equal((await local("set_qq_avatar", { file: "upload://" + "X".repeat(32) })).isError, true);
  assert.deepEqual(data(await local(".ocr_image", { image: "abc123" })), { texts: [] });
  assert.deepEqual(calls(".ocr_image"), [{ image: "abc123" }]);
  snow.send(friendEvent());
  assert.equal(data(await local("list_pending_requests")).length, 1);
  snow.disconnect();
  await until(() => snow.opens === 2 && calls("get_status").length > 1, "fixture socket reconnect");
  await until(async () => !(await local("get_status")).isError, "new socket ready");
  for (const [name, args] of [
    ["upload_file_stream", completed],
    ["download_file", save],
  ]) {
    const expired = await web(name, args);
    assert.equal(expired.isError, true);
    assert.match(expired.content[0].text, /过期|失效/);
  }
  assert.equal(calls("download_file").length, 1);
  assert.equal(calls("upload_file_stream").length, 2);
  assert.equal((await local("set_qq_avatar", { file })).isError, true);
  assert.deepEqual(data(await web("list_pending_requests")), []);
  assert.equal(calls("set_qq_avatar").length, 1);
  assert.doesNotMatch(daemon.capture.stderr, /sandbox|safe\/stream|aGVsbG8=/);
});

test("new writes obey group/session grants, account checks, and shared retry keys on both front ends", async (t) => {
  const { snow, web, local, calls, http } = await fixture(t, {
    reads: ["get_forward_msg"],
    writes: [
      "set_group_ban",
      "send_msg",
      "forward_friend_single_msg",
      "bot_exit",
      "set_qq_profile",
      "set_friend_add_request",
    ],
    writeTargets: { groups: [group], users: [peer] },
  });
  const names = (await http.listTools()).tools.map((t) => t.name);
  assert.ok(!names.includes("snowluma_bot_exit") && !names.includes("snowluma_set_qq_profile"));
  assert.ok(!names.includes("snowluma_get_msg"));
  const denied = await local("get_forward_msg", { message_id: -9 });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /get_msg/);
  assert.deepEqual(calls("get_msg"), []);
  snow.respond = ({ action, params: p }, reply) => {
    if (action === "get_msg")
      return reply({
        ...p,
        user_id: peer,
        message_type: "group",
        group_id: p.message_id === -1 ? group : group + 1,
        self_id: self,
      });
    if (action === "set_group_ban") return reply(null);
    return reply({ message_id: -2 });
  };
  const ban = { group_id: group, user_id: peer + 1, duration: 60, idempotency_key: "group-once" };
  assert.equal(
    (await web("set_group_ban", { ...ban, group_id: group + 1, idempotency_key: "wrong" })).isError,
    true,
  );
  data(await web("set_group_ban", ban));
  data(await local("set_group_ban", ban));
  assert.deepEqual(calls("set_group_ban"), [{ group_id: group, user_id: peer + 1, duration: 60 }]);
  const temp = { group_id: group, user_id: peer, message_type: "private", message: "[CQ:at,qq=all]" };
  assert.equal((await local("send_msg", { ...temp, user_id: peer + 1 })).isError, true);
  data(await web("send_msg", temp));
  assert.deepEqual(calls("send_msg"), [{ ...temp, auto_escape: true }]);
  data(await local("forward_friend_single_msg", { user_id: peer, message_id: -1 }));
  assert.equal((await web("forward_friend_single_msg", { user_id: peer, message_id: -2 })).isError, true);
  assert.deepEqual(calls("forward_friend_single_msg"), [{ user_id: peer, message_id: -1 }]);
  snow.user = self + 1;
  assert.equal((await web("set_group_ban", { ...ban, idempotency_key: "fresh" })).isError, true);
  assert.equal(calls("set_group_ban").length, 1);
});
