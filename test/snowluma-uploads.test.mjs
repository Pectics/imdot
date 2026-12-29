import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PublicError, safeError } from "../dist/errors.js";
import { createStreamCollector, streamsActions } from "../dist/snowluma/extended/streams.js";
import { UploadVault } from "../dist/snowluma/uploads.js";

const action = "upload_file_stream";
const schema = streamsActions.find((entry) => entry.action === action).schema;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const chunk = (chunk_index, text) => ({ chunk_index, chunk_data: Buffer.from(text).toString("base64") });
const start = { total_chunks: 1, filename: "a.txt", ...chunk(0, "a") };
const merge = { is_complete: true };
const upload = (vault, args, submit) =>
  vault.run(action, schema.parse({ stream_id: "one", ...args }), submit);
const progress = (wire, received = 1, total = wire.total_chunks ?? 1) => ({
  type: "stream",
  stream_id: wire.stream_id,
  status: wire.chunk_index === undefined ? "file_created" : "chunk_received",
  received_chunks: received,
  total_chunks: total,
});
const complete = (wire, text = "a", total = 1) => ({
  ...progress(wire, total, total),
  type: "response",
  status: "file_complete",
  file_name: "a.txt",
  file_path: "/stream/" + wire.stream_id + "__a.txt",
  file_size: Buffer.byteLength(text),
  sha256: sha(text),
});
async function streamFile(vault, stream_id = "one", file_retention) {
  await upload(vault, { ...start, stream_id, file_retention }, progress);
  return upload(vault, { ...merge, stream_id }, complete);
}
const save = (vault) =>
  vault.run("download_file", { base64: "YQ==", name: "a.txt" }, ({ name }) => ({
    file: "/data/downloads/" + name,
  }));
const expired = (error) => error instanceof PublicError && /重新上传/.test(error.message);
const minute = 60_000;
const verify = { verify_only: true };
const reset = { reset: true };
const clean = (vault, submit) => vault.run("clean_stream_temp_file", {}, submit);
const cleaned = { message: "success", removed: 1, freed_bytes: 1, skipped_active: 0 };
const failure = (wording) => (wire) => {
  try {
    const collect = createStreamCollector(action, wire);
    return collect({
      stream: "stream-action",
      status: "failed",
      retcode: 100,
      data: { type: "error", data_type: "error" },
      wording,
    });
  } catch (error) {
    throw safeError(error);
  }
};
const resetAck = failure("Stream reset completed");
const unsent = () => assert.fail("invalid input reached the upstream");

test("out-of-order writes pin metadata and count repeated data once, up to the final receipt", async () => {
  const vault = new UploadVault();
  const expected_sha256 = sha("abc");
  const first = { ...start, ...chunk(1, "bc"), total_chunks: 2, file_size: 3, expected_sha256 };
  let id;
  await upload(vault, first, (wire) => {
    id = wire.stream_id;
    assert.match(id, /^[A-Za-z0-9_-]{24}$/);
    return progress(wire);
  });
  await assert.rejects(upload(vault, merge, unsent), /未确认/);
  for (const change of [
    { total_chunks: 3, file_size: undefined },
    { filename: "b.txt" },
    { file_retention: 100 },
    { file_size: 4 },
    { expected_sha256: sha("other") },
  ])
    await assert.rejects(upload(vault, { ...first, ...change }, unsent), /不能变化/);
  await assert.rejects(upload(vault, chunk(1, "xy"), unsent), /不同内容/);
  await assert.rejects(upload(vault, chunk(0, "ab"), unsent), /大小/);
  await assert.rejects(upload(vault, chunk(2, "a"), unsent), /序号/);
  await upload(vault, first, (wire) => {
    assert.equal(wire.total_chunks, undefined);
    return progress(wire, 1, 2);
  });
  await upload(vault, chunk(0, "a"), (wire) => progress(wire, 2, 2));
  await assert.rejects(upload(vault, { total_chunks: 2 }, unsent), /已创建/);
  await assert.rejects(upload(vault, { ...merge, expected_sha256: sha("x") }, unsent), /不能变化/);
  await assert.rejects(upload(vault, { ...merge, file_size: 2 }, unsent), /不能变化/);
  const receipt = await upload(vault, merge, (wire) => {
    assert.equal(wire.stream_id, id);
    assert.equal(wire.expected_sha256, expected_sha256);
    assert.equal(wire.file_size, 3);
    return complete(wire, "abc", 2);
  });
  vault.assertCurrent(action, receipt);
  assert.equal(receipt.stream_id, "one");
  assert.match(receipt.file_path, /^upload:\/\//);
  await assert.rejects(upload(vault, merge, unsent), /没有此上传/);
});

test("a declaration without data applies to later calls, including empty files and late metadata", async () => {
  const vault = new UploadVault();
  await upload(vault, { total_chunks: 2, file_size: 6 }, (wire) => progress(wire, 0));
  await assert.rejects(upload(vault, { total_chunks: 2 }, unsent), /已创建/);
  await upload(vault, chunk(0, "a"), (wire) => progress(wire, 1, 2));
  await assert.rejects(upload(vault, chunk(1, "b"), unsent), /大小/);
  await upload(vault, { ...chunk(1, "bcdef"), expected_sha256: sha("abcdef") }, (wire) =>
    progress(wire, 2, 2),
  );
  const final = await upload(vault, merge, (wire) => {
    assert.equal(wire.expected_sha256, sha("abcdef"));
    return complete(wire, "abcdef", 2);
  });
  assert.equal(final.file_size, 6);
  await upload(vault, { ...start, ...chunk(0, ""), file_size: 0 }, progress);
  assert.equal((await upload(vault, merge, (wire) => complete(wire, ""))).file_size, 0);
});

test("wrong stream, counts, filename, digest or byte length cannot mint a handle", async () => {
  for (const change of [
    { total_chunks: 2 },
    { received_chunks: 0 },
    { file_size: 2 },
    { sha256: sha("b") },
    { stream_id: "other" },
    { file_name: "b.txt" },
    { file_path: "/stream/other__a.txt" },
  ]) {
    const vault = new UploadVault();
    await upload(vault, { ...start, expected_sha256: sha("a") }, progress);
    await assert.rejects(
      upload(vault, merge, (wire) => ({ ...complete(wire), ...change })),
      PublicError,
    );
  }
  const vault = new UploadVault();
  await assert.rejects(
    upload(vault, start, (wire) => progress(wire, 0)),
    PublicError,
  );
  await assert.rejects(
    upload(vault, start, (wire) => progress({ ...wire, stream_id: "other" })),
    PublicError,
  );
  await upload(vault, start, progress);
  await assert.rejects(
    upload(vault, merge, (wire) => complete(wire, "ab")),
    PublicError,
  );
});

test("unsubmitted calls leave capacity, content checks and merge attempts recoverable", async () => {
  const vault = new UploadVault();
  const rejected = () => {
    throw new PublicError("操作未提交。", -32603, "not_submitted");
  };
  for (let i = 0; i < 17; i++)
    await assert.rejects(upload(vault, { ...start, stream_id: "failed-" + i }, rejected), /未提交/);
  await upload(vault, { total_chunks: 1 }, (wire) => progress(wire, 0));
  await assert.rejects(upload(vault, { ...chunk(0, "x"), expected_sha256: sha("x") }, rejected), /未提交/);
  await upload(vault, chunk(0, "a"), progress);
  await assert.rejects(upload(vault, merge, rejected), /未提交/);
  vault.assertCurrent(action, await upload(vault, merge, complete));
});

test("replay checks bind each completed receipt to its current connection, action and stream", async () => {
  const vault = new UploadVault();
  const stream = await streamFile(vault);
  const saved = await save(vault);
  vault.assertCurrent(action, stream);
  vault.assertCurrent("download_file", saved);
  vault.assertCurrent(action, progress({ stream_id: "one" }));
  vault.assertCurrent("send_msg", null);
  assert.throws(() => vault.assertCurrent(action, { ...stream, stream_id: "other" }), expired);
  assert.throws(() => vault.assertCurrent(action, { ...stream, file_path: saved.file }), expired);
  assert.throws(() => vault.assertCurrent("download_file", { file: stream.file_path }), expired);
  assert.throws(() => vault.assertCurrent("download_file", { file: "base64://YQ==" }), expired);
  assert.throws(() => new UploadVault().assertCurrent(action, stream), expired);
  vault.clear();
  assert.throws(() => vault.assertCurrent(action, stream), expired);
  assert.throws(() => vault.assertCurrent("download_file", saved), expired);
});

test("a lost acknowledgement permits only matching retries or a verified count increase", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const vault = new UploadVault();
  const unknown = () => {
    throw new PublicError("写操作结果未知。");
  };
  await assert.rejects(upload(vault, start, unknown), /结果未知/);
  await upload(vault, verify, (wire) => progress(wire, 0));
  await assert.rejects(upload(vault, chunk(0, "b"), unsent), /结果未知/);
  await assert.rejects(upload(vault, merge, unsent), /未确认/);
  await upload(vault, start, progress);
  vault.assertCurrent(action, await upload(vault, merge, complete));

  await upload(vault, { ...start, total_chunks: 2 }, progress);
  await assert.rejects(upload(vault, { ...chunk(1, "b"), file_size: 2 }, unknown), /结果未知/);
  await assert.rejects(upload(vault, chunk(1, "c"), unsent), /结果未知/);
  await assert.rejects(
    upload(vault, verify, (wire) => progress(wire, 0, 2)),
    PublicError,
  );
  t.mock.timers.tick(minute);
  await upload(vault, verify, (wire) => progress(wire, 2, 2));
  await assert.rejects(upload(vault, chunk(1, "c"), unsent), /不同内容/);
  await assert.rejects(upload(vault, { ...merge, file_size: 3 }, unsent), /不能变化/);
  const receipt = await upload(vault, merge, (wire) => complete(wire, "ab", 2));
  vault.assertCurrent(action, receipt);
});

test("handles expire on retention or the 15-minute local limit, including retention zero", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const vault = new UploadVault();
  const stream = await streamFile(vault);
  const saved = await save(vault);
  const retained = await streamFile(vault, "two", 0);
  t.mock.timers.tick(5 * minute - 1);
  vault.assertCurrent(action, stream);
  t.mock.timers.tick(1);
  assert.throws(() => vault.assertCurrent(action, stream), expired);
  vault.assertCurrent(action, retained);
  vault.assertCurrent("download_file", saved);
  t.mock.timers.tick(10 * minute);
  assert.throws(() => vault.assertCurrent(action, retained), expired);
  assert.throws(() => vault.assertCurrent("download_file", saved), expired);
});

test("the ten-minute idle timer advances only on creation or a new confirmed chunk", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const vault = new UploadVault();
  let original;
  await upload(vault, start, (wire) => {
    original = wire.stream_id;
    return progress(wire);
  });
  await upload(vault, { stream_id: "two", total_chunks: 1 }, (wire) => progress(wire, 0));
  t.mock.timers.tick(9 * minute);
  await upload(vault, start, progress);
  await upload(vault, { stream_id: "two", ...chunk(0, "a") }, progress);
  t.mock.timers.tick(minute - 1);
  await upload(vault, verify, progress);
  t.mock.timers.tick(1);
  await assert.rejects(upload(vault, merge, unsent), /没有此上传/);
  await upload(vault, start, (wire) => {
    assert.notEqual(wire.stream_id, original);
    return progress(wire);
  });
  t.mock.timers.tick(9 * minute - 1);
  await upload(vault, { stream_id: "two", ...verify }, progress);
  t.mock.timers.tick(1);
  await assert.rejects(upload(vault, { stream_id: "two", ...verify }, unsent), /没有此上传/);
  vault.assertCurrent(action, await upload(vault, merge, complete));
});

test("an explicit missing-stream response frees the ID for a fresh upload", async () => {
  const vault = new UploadVault();
  const ids = new Set();
  for (const [request, wording] of [
    [verify, "stream not found"],
    [merge, "total_chunks required for new stream"],
  ]) {
    await upload(vault, start, (wire) => {
      ids.add(wire.stream_id);
      return progress(wire);
    });
    await assert.rejects(upload(vault, request, failure(wording)), /重新上传/);
    await assert.rejects(upload(vault, verify, unsent), /没有此上传/);
  }
  assert.equal(ids.size, 2);
});

test("only a confirmed reset discards the mapping, and it affects just that stream", async () => {
  const vault = new UploadVault();
  const ids = new Set();
  const capture = (wire) => {
    ids.add(wire.stream_id);
    return progress(wire);
  };
  await upload(vault, start, capture);
  await upload(vault, { ...start, stream_id: "two" }, progress);
  for (const error of [
    new PublicError("操作未提交。", -32603, "not_submitted"),
    new PublicError("重置超时。"),
    new Error("failed"),
  ]) {
    await assert.rejects(
      upload(vault, reset, () => {
        throw error;
      }),
      (caught) => caught === error,
    );
    await upload(vault, verify, capture);
  }
  assert.equal(ids.size, 1);
  await assert.rejects(upload(vault, reset, resetAck), /已执行上传重置/);
  await assert.rejects(upload(vault, verify, unsent), /没有此上传/);
  await upload(vault, start, capture);
  assert.equal(ids.size, 2);
  vault.assertCurrent(action, await upload(vault, { ...merge, stream_id: "two" }, complete));
});

test("bounded active uploads release slots after expiry without expiring busy calls", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const vault = new UploadVault();
  const wait = Promise.withResolvers();
  const busy = upload(vault, start, async (wire) => {
    await wait.promise;
    return progress(wire);
  });
  for (let i = 1; i < 16; i++) await upload(vault, { ...start, stream_id: "other" + i }, progress);
  await assert.rejects(upload(vault, { ...start, stream_id: "full" }, unsent), /过多/);
  t.mock.timers.tick(10 * minute);
  await assert.rejects(upload(vault, start, unsent), /等待/);
  await upload(vault, { ...start, stream_id: "new" }, progress);
  wait.resolve();
  await busy;
});

test("cleanup preserves ordinary downloads, active uploads and handles when nothing was removed", async () => {
  const vault = new UploadVault();
  const stream = await streamFile(vault);
  const saved = await save(vault);
  await upload(vault, { ...start, stream_id: "active" }, progress);
  const skipped = { ...cleaned, removed: 0, freed_bytes: 0, skipped_active: 1 };
  assert.deepEqual(await clean(vault, () => skipped), skipped);
  vault.assertCurrent(action, stream);
  for (const reason of ["上游请求繁忙，请稍后重试。", "等待账号核验超时，操作未提交。"]) {
    await assert.rejects(
      clean(vault, () => {
        throw new PublicError(reason, -32603, "not_submitted");
      }),
      PublicError,
    );
    vault.assertCurrent(action, stream);
  }
  await clean(vault, () => ({ ...cleaned, skipped_active: 1 }));
  assert.throws(() => vault.assertCurrent(action, stream), expired);
  vault.assertCurrent("download_file", saved);
  const later = await upload(vault, { stream_id: "active", ...merge }, complete);
  vault.assertCurrent(action, later);
  await assert.rejects(
    clean(vault, () => {
      throw new PublicError("部分清理失败");
    }),
    /部分清理/,
  );
  assert.throws(() => vault.assertCurrent(action, later), expired);
  vault.assertCurrent("download_file", saved);
});

test("cleanup is exclusive with stream consumers and creation without blocking unrelated operations", async () => {
  const vault = new UploadVault();
  const { file_path: image } = await streamFile(vault);
  const wait = Promise.withResolvers();
  const using = vault.run("_send_group_notice", { image }, () => wait.promise);
  await assert.rejects(clean(vault, unsent), /正在使用/);
  wait.resolve();
  await using;
  const done = Promise.withResolvers();
  const cleaning = clean(vault, () => done.promise);
  await assert.rejects(clean(vault, unsent), /清理中/);
  await assert.rejects(upload(vault, start, unsent), /正在清理/);
  await assert.rejects(vault.run("download_file_stream", { file: image }, unsent), /正在清理/);
  const saved = await save(vault);
  await vault.run("set_qq_avatar", saved, ({ file }) => assert.match(file, /^\/data\/downloads\//));
  done.resolve(cleaned);
  await cleaning;
  await assert.rejects(vault.run("download_file_stream", { file: image }, unsent), expired);
});

test("late upload, save, reset and cleanup results cannot alter a new connection", async () => {
  const vault = new UploadVault();
  const late = Promise.withResolvers();
  await upload(vault, start, progress);
  const merging = upload(vault, merge, async (wire) => {
    await late.promise;
    return complete(wire);
  });
  const saving = vault.run("download_file", { base64: "YQ==" }, async ({ name }) => {
    await late.promise;
    return { file: "/data/downloads/" + name };
  });
  await assert.rejects(clean(vault, unsent), /正在使用/);
  vault.clear();
  await upload(vault, start, progress);
  const resetting = upload(vault, reset, async (wire) => {
    await late.promise;
    return resetAck(wire);
  });
  vault.clear();
  const cleaning = clean(vault, async () => {
    await late.promise;
    return cleaned;
  });
  vault.clear();
  const newest = await streamFile(vault, "newest");
  await upload(vault, start, progress);
  const failures = [merging, saving, resetting, cleaning].map((pending) =>
    assert.rejects(pending, PublicError),
  );
  late.resolve();
  await Promise.all(failures);
  vault.assertCurrent(action, newest);
  vault.assertCurrent(action, await upload(vault, merge, complete));
});

test("only designated nested sources are resolved and the original arguments stay untouched", async () => {
  const vault = new UploadVault();
  const { file_path: first } = await streamFile(vault);
  const { file: second } = await save(vault);
  const resolve = (action, args) => vault.run(action, args, (wire) => wire);
  const { file: a } = await resolve("download_file_stream", { file: first });
  const { file: b } = await resolve("set_qq_avatar", { file: second });
  assert.match(a, /^\/stream\/[\w-]{24}__a\.txt$/);
  assert.match(b, /^\/data\/downloads\/[\w-]{24}\.txt$/);
  const inline = "base64://Yg==";
  const post = { content: first, images: [first, second, inline, first] };
  const task = { files: [second, { file: first, name: "doc.txt" }], thumb_path: second };
  const message = (file) => [
    { type: "image", data: { file } },
    { type: "text", data: { text: first } },
  ];
  for (const [name, args, expected] of [
    ["send_qzone_msg", post, { content: first, images: [a, b, inline, a] }],
    ["comment_qzone", post, { content: first, images: [a, b, inline, a] }],
    ["_send_group_notice", { content: second, image: first }, { content: second, image: a }],
    ["create_flash_task", task, { files: [b, { file: a, name: "doc.txt" }], thumb_path: b }],
    ["create_flash_task", { files: first }, { files: a }],
    ["create_flash_task", { files: { file: second } }, { files: { file: b } }],
    ["send_msg", { message: message(first) }, { message: message(a) }],
  ]) {
    const before = structuredClone(args);
    assert.deepEqual(await resolve(name, args), expected);
    assert.deepEqual(args, before);
  }
  await assert.rejects(vault.run("download_file_stream", { file: second }, unsent), /流式下载/);
  const other = (await streamFile(new UploadVault())).file_path;
  for (const bad of [other, "/tmp/a", "file:///a", "https://example.invalid/a", "ftp://example.invalid/a"]) {
    for (const [name, args] of [
      ["send_qzone_msg", { images: [first, bad] }],
      ["comment_qzone", { images: [bad] }],
      ["create_flash_task", { files: [first, { file: bad }] }],
      ["create_flash_task", { files: first, thumb_path: bad }],
      ["_send_group_notice", { image: bad }],
    ])
      await assert.rejects(vault.run(name, args, unsent), expired);
  }
});

test("a full handle table prunes expired entries before evicting a live one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const vault = new UploadVault();
  const oldest = await save(vault);
  await streamFile(vault, "short", 1);
  for (let i = 0; i < 254; i++) await save(vault);
  t.mock.timers.tick(1);
  await save(vault);
  vault.assertCurrent("download_file", oldest);
  await save(vault);
  assert.throws(() => vault.assertCurrent("download_file", oldest), expired);
});
