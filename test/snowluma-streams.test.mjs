import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { PublicError } from "../dist/errors.js";
import { createStreamCollector, streamsActions, UploadGone } from "../dist/snowluma/extended/streams.js";

const specs = Object.fromEntries(streamsActions.map((spec) => [spec.action, spec]));
const upload = specs.upload_file_stream;
const clean = specs.clean_stream_temp_file;
const downloads = ["download_file_stream", "download_file_image_stream", "download_file_record_stream"];
const diagnostic = specs.test_download_stream;
const json = (spec) => z.toJSONSchema(spec.schema, { target: "draft-7", io: "input" });
const stream_id = "example-upload-001";
const file = "upload://" + "x".repeat(32);
const file_id = "{deab-1234}.image";
const sha256 = "a".repeat(64);
const chunk = {
  stream_id,
  filename: "hello.txt",
  total_chunks: 1,
  file_size: 5,
  chunk_index: 0,
  chunk_data: "aGVsbG8=",
};
const accepts = (spec, args) => assert.deepEqual(spec.schema.parse(args), args);
const rejects = (spec, args) => assert.equal(spec.schema.safeParse(args).success, false, spec.action);

test("six native stream actions have closed, documented inputs and explicit grants", () => {
  assert.deepEqual(Object.keys(specs), [
    "upload_file_stream",
    "clean_stream_temp_file",
    ...downloads,
    "test_download_stream",
  ]);
  for (const spec of streamsActions) {
    const schema = json(spec);
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.match(spec.title, /\p{Script=Han}/u);
    assert.match(spec.options.description, /\p{Script=Han}/u);
    for (const field of Object.values(schema.properties)) assert.ok(field.description);
    const writing = spec === upload || spec === clean;
    assert.equal(spec.access, writing ? "write" : "read");
    assert.equal(spec.scope, writing ? "account" : undefined);
    const args = spec === upload ? chunk : downloads.includes(spec.action) ? { file } : {};
    accepts(spec, args);
    rejects(spec, { ...args, extra: 0 });
  }
  assert.equal(clean.options.destructive, true);
  assert.equal(upload.options.destructive, true);
  const receipt = { message: "success", removed: 1, freed_bytes: 5, skipped_active: 2 };
  assert.deepEqual(clean.options.receipt.parse({ ...receipt, path: "/ignored" }), receipt);
  accepts(diagnostic, { error: true });
  rejects(diagnostic, { error: "true" });
});

test("upload creation, subsequent chunks, merging, status and reset are distinct calls", () => {
  const schema = json(upload);
  assert.deepEqual(schema.required, ["stream_id"]);
  assert.equal(schema.properties.stream_id.maxLength, 128);
  assert.deepEqual(schema.dependencies.chunk_data, ["chunk_index"]);
  assert.deepEqual(schema.dependencies.chunk_index, ["chunk_data"]);
  assert.equal(schema.oneOf.length, 4);
  for (const args of [
    { total_chunks: 2, filename: "音乐 1.mp3", file_retention: 0 },
    { ...chunk, expected_sha256: sha256, file_retention: 300000 },
    { chunk_index: 1, chunk_data: "Yg==" },
    { total_chunks: 1, chunk_index: 0, chunk_data: "", file_size: 0 },
    { is_complete: true, expected_sha256: sha256 },
    { verify_only: true },
    { reset: true },
  ])
    accepts(upload, { stream_id, ...args });
  for (const args of [
    {},
    { reset: false },
    { filename: "a" },
    { chunk_index: 0 },
    { chunk_data: "YQ==" },
    { ...chunk, is_complete: true },
    { ...chunk, verify_only: true },
    { ...chunk, reset: true },
    { reset: true, verify_only: true },
    { verify_only: true, is_complete: true },
    { is_complete: true, file_retention: 30 },
    { verify_only: true, file_size: 1 },
    { reset: true, expected_sha256: sha256 },
    { is_complete: "true" },
    { ...chunk, chunk_index: 1 },
    { ...chunk, total_chunks: 0 },
    { ...chunk, total_chunks: "1" },
    { ...chunk, expected_sha256: "invalid" },
    { ...chunk, file_retention: -1 },
  ])
    rejects(upload, { stream_id, ...args });
});

test("upload uses safe names and bounds real bytes even when size is absent or understated", () => {
  for (const id of ["", "../escape", "a.b", "a/b", "a\\b", "a\n", "a".repeat(129)])
    rejects(upload, { ...chunk, stream_id: id });
  for (const filename of [
    "",
    ".cfg",
    "../escape",
    "a/b",
    "a\\b",
    "C:file",
    "\0",
    "\u00a0name",
    "名".repeat(81),
  ])
    rejects(upload, { ...chunk, filename });
  for (const chunk_data of ["", "YQ", "YQ=\n", "YQ== ", "!!==", "YR==", "base64://YQ==", "-_=="])
    rejects(upload, { ...chunk, chunk_data });
  const encoded = (size) => Buffer.alloc(size).toString("base64");
  const max = 256 * 1024;
  const last = { stream_id, chunk_index: 255, chunk_data: encoded(max) };
  accepts(upload, { ...last, total_chunks: 256, file_size: 64 * 1024 * 1024 });
  assert.ok(Buffer.byteLength(JSON.stringify(last)) < 512 * 1024);
  rejects(upload, { ...last, chunk_data: encoded(max + 1) });
  rejects(upload, { ...last, chunk_index: 256 });
  rejects(upload, { ...last, total_chunks: 257 });
  rejects(upload, { ...last, file_size: 64 * 1024 * 1024 + 1 });
  rejects(upload, { ...chunk, file_size: 4 });
  rejects(upload, { ...chunk, file_size: 6 });
  accepts(upload, { ...chunk, total_chunks: 2, file_size: 6 });
  rejects(upload, { ...chunk, total_chunks: 2, file_size: 5 });
  rejects(upload, { ...chunk, total_chunks: 2, file_size: 5 + max + 1 });
  rejects(upload, { stream_id, total_chunks: 2, file_size: 0 });
  rejects(upload, { ...chunk, file_size: max + 1 });
});

test("the 255-byte basename budget uses the private wire ID regardless of client ID length", () => {
  assert.equal(json(upload).properties.filename.maxLength, 229);
  for (const stream_id of ["a", "b".repeat(128)]) {
    const start = { stream_id, total_chunks: 1 };
    accepts(upload, start);
    for (const filename of ["x".repeat(229), "名".repeat(76) + "a"]) {
      accepts(upload, { ...start, filename });
      rejects(upload, { ...start, filename: filename + "x" });
    }
  }
});

test("all downloads require exactly one uploaded handle or bare cached media identifier", () => {
  for (const action of downloads) {
    const spec = specs[action];
    assert.deepEqual(json(spec).oneOf, [{ required: ["file"] }, { required: ["file_id"] }]);
    accepts(spec, { file_id, chunk_size: 65536 });
    accepts(spec, { file, chunk_size: 1024 });
    rejects(spec, {});
    rejects(spec, { file, file_id });
    rejects(spec, { file: file_id });
    rejects(spec, { file_id: file });
    for (const chunk_size of [0, 1, 65535.5, "65536", 2 * 1024 * 1024 + 1])
      rejects(spec, { file, chunk_size });
    for (const bad of [
      "",
      "upload://short",
      "base64://QQ==",
      "https://example.invalid",
      "file:/a",
      "/tmp/file",
      "C:\\file",
      "//host",
      "dir/file",
      "a..b",
      ".env",
      "%2fetc",
      "a\0b",
      "a\n",
      42,
    ]) {
      rejects(spec, { file: bad });
      rejects(spec, { file_id: bad });
    }
  }
});

const ok = (data) => ({ status: "ok", retcode: 0, data });
const packet = (data, echo = "call") => ({
  ...ok(data),
  echo,
  stream: "stream-action",
  message: "",
  wording: "",
});
const failed = {
  ...packet({ type: "error", data_type: "error" }),
  status: "failed",
  retcode: 100,
  wording: "private upstream content",
};
const ack = { type: "stream", status: "chunk_received", stream_id, received_chunks: 1, total_chunks: 1 };
const complete = {
  ...ack,
  type: "response",
  status: "file_complete",
  file_path: "/temp/stream/10001/" + stream_id + "__hello.txt",
  file_name: "hello.txt",
  file_size: 5,
  sha256,
};
const collectUpload = (args) => createStreamCollector(upload.action, { stream_id, ...args });
const merge = { is_complete: true };

test("upload confirmations finish a pending call immediately without issuing a file handle", () => {
  for (const action of [clean.action, "get_msg", "other_download_stream"])
    assert.equal(createStreamCollector(action, {}), undefined);
  const created = { ...ack, status: "file_created", received_chunks: 0 };
  for (const [args, data] of [
    [{ total_chunks: 1 }, created],
    [{ verify_only: true }, created],
    [chunk, ack],
  ]) {
    const collect = collectUpload(args);
    assert.deepEqual(collect(packet({ ...data, file_path: "/ignored" })), ok(data));
    assert.throws(() => collect(packet(data)), PublicError);
    assert.deepEqual(upload.options.receipt.parse(data), data);
  }
  assert.throws(() => collectUpload(chunk)(packet(created)), PublicError);
  assert.throws(() => collectUpload(chunk)(packet({ ...ack, total_chunks: 2 })), PublicError);
  const later = { chunk_index: 1, chunk_data: "Yg==" };
  assert.throws(() => collectUpload(later)(packet(ack)), PublicError);
  const laterAck = { ...ack, total_chunks: 2, received_chunks: 2 };
  assert.deepEqual(collectUpload(later)(packet(laterAck)), ok(laterAck));
  assert.throws(() => collectUpload(merge)(packet(ack)), PublicError);
  const resetAck = { ...failed, wording: "Stream reset completed" };
  assert.throws(() => collectUpload({ reset: true })(resetAck), UploadGone);
  for (const [args, frame] of [
    [chunk, resetAck],
    [{ reset: true }, failed],
    [{ reset: true }, { ...failed, wording: "stream not found" }],
    [chunk, { ...failed, wording: "total_chunks required for new stream" }],
    [{ reset: true }, { ...resetAck, retcode: 1400 }],
    [{ reset: true }, { ...resetAck, stream: undefined }],
  ]) {
    assert.throws(
      () => collectUpload(args)(frame),
      (error) => error instanceof PublicError && !(error instanceof UploadGone),
    );
  }
});

test("only an explicit validated completion yields the native path, and the receipt requires its handle", () => {
  const collect = collectUpload({ ...merge, expected_sha256: sha256, file_size: 5 });
  assert.deepEqual(collect(packet({ ...complete, extra: "ignored" })), ok(complete));
  const windows = { ...complete, file_path: "C:\\temp\\" + stream_id + "__hello.txt" };
  assert.deepEqual(collectUpload(merge)(packet(windows)), ok(windows));
  assert.equal(upload.options.receipt.safeParse(complete).success, false);
  const receipt = { ...complete, file_path: file };
  assert.deepEqual(upload.options.receipt.parse(receipt), receipt);
  for (const args of [
    chunk,
    { verify_only: true },
    { reset: true },
    { ...merge, file_size: 7 },
    { ...merge, expected_sha256: "b".repeat(64) },
  ])
    assert.throws(() => collectUpload(args)(packet(complete)), PublicError);
  for (const invalid of [
    { stream_id: "another" },
    { received_chunks: 0 },
    { received_chunks: 2 },
    { total_chunks: 0 },
    { file_path: undefined },
    { file_path: "/tmp/wrong" },
    { file_name: "wrong.txt" },
    { file_path: "https://example.invalid" + complete.file_path },
    { file_path: "/tmp/.." + complete.file_path },
    { file_path: "\\\\host\\temp\\" + stream_id + "__hello.txt" },
    { sha256: "wrong" },
    { file_size: 256 * 1024 + 1 },
  ])
    assert.throws(() => collectUpload(merge)(packet({ ...complete, ...invalid })), PublicError);
});

test("the test stream waits for ten packets and one terminal frame, including a final failure", () => {
  const values = Array.from({ length: 10 }, (_, i) => "Index-> " + (i + 1));
  const done = { type: "response", data_type: "data_complete", data: "Stream transmission complete" };
  const frame = (data) => packet({ type: "stream", data_type: "data_chunk", data });
  for (const error of [false, true]) {
    const collect = createStreamCollector(diagnostic.action, { error });
    for (const text of values) assert.equal(collect(frame(text)), undefined);
    if (error) assert.throws(() => collect(failed), /retcode 100/);
    else assert.deepEqual(collect(packet(done)), ok({ ...done, chunks: values }));
    assert.throws(() => collect(packet(done)), PublicError);
  }
  const start = () => createStreamCollector(diagnostic.action, {});
  assert.throws(() => start()(packet(done)), PublicError);
  assert.throws(() => start()(frame("x".repeat(257))), PublicError);
  const excess = start();
  for (const value of values) excess(frame(value));
  assert.throws(() => excess(frame("extra")), PublicError);
});

test("malformed and failed WS envelopes abort without echoing upstream data", () => {
  for (const bad of [
    failed,
    { ...failed, stream: undefined, data: null },
    { ...failed, status: "ok" },
    packet(failed.data),
    { ...packet(ack), status: "failed" },
    { ...packet(ack), retcode: "0" },
    ok(ack),
    { ...packet(ack), stream: "other" },
    packet(null),
  ]) {
    const collect = collectUpload(chunk);
    assert.throws(
      () => collect(bad),
      (err) => err instanceof PublicError && !err.message.includes(failed.wording),
    );
    assert.throws(() => collect(packet(ack)), PublicError);
  }
});

const info = (file_size = 0, file_name = "sample.bin") => ({
  type: "stream",
  data_type: "file_info",
  file_name,
  file_size,
  chunk_size: 65536,
});
function part(index, bytes) {
  const data = Buffer.from(bytes).toString("base64");
  return {
    type: "stream",
    data_type: "file_chunk",
    index,
    size: Buffer.byteLength(bytes),
    data,
    base64_size: data.length,
    progress: 0,
  };
}
const end = (total_chunks, total_bytes, file_name = "sample.bin") => ({
  type: "response",
  data_type: "file_complete",
  file_name,
  total_chunks,
  total_bytes,
  message: "Download completed",
});
const collectFile = (action = downloads[0]) => createStreamCollector(action, { file_id });

test("three interleaved echoes reassemble independently padded parts exactly once", () => {
  const pending = new Map(downloads.map((action, i) => [String(i), collectFile(action)]));
  function accept(msg) {
    const collect = pending.get(msg.echo);
    if (!collect) return;
    const result = collect(msg);
    if (result !== undefined) pending.delete(msg.echo);
    return result;
  }
  for (const [echo, value] of [
    ["0", info(5)],
    ["1", info()],
    ["2", info(0, "voice.amr")],
    ["0", part(0, "h")],
    ["2", part(0, Buffer.from([0xff, 0]))],
    ["0", part(1, "el")],
    ["ignored", end(0, 0)],
    ["0", part(2, "lo")],
  ])
    assert.equal(accept(packet(value, echo)), undefined);
  assert.equal(pending.size, 3);
  assert.deepEqual(accept(packet(end(0, 0), "1")), ok({ ...end(0, 0), base64: "" }));
  assert.deepEqual(
    accept(packet({ ...end(3, 5), ignored: true }, "0")),
    ok({ ...end(3, 5), base64: "aGVsbG8=" }),
  );
  const voice = end(1, 2, "voice.amr");
  assert.deepEqual(accept(packet(voice, "2")), ok({ ...voice, base64: "/wA=" }));
  assert.equal(pending.size, 0);
  assert.equal(accept(packet(voice, "2")), undefined);
});

test("download rejects missing, reordered, malformed or inconsistent frames and releases partial state", () => {
  const first = part(0, "a");
  const done = end(1, 1);
  for (const sequence of [
    [first],
    [done],
    [info(), info()],
    [info(), part(1, "b")],
    [info(), first, first],
    [info(1), part(0, "ab")],
    [info(2), first, done],
    [info(), { ...first, data: "YR==" }],
    [info(), { ...first, data: "??==" }],
    [info(), { ...first, base64_size: 2 }],
    [info(), { ...first, size: 2 }],
    [info(), { ...first, progress: 101 }],
    [info(), { ...first, index: "0" }],
    [info(), first, end(0, 1)],
    [info(), first, end(1, 2)],
    [info(), first, end(1, 1, "wrong")],
    [info(), first, { ...done, type: "stream" }],
    [info(), first, { ...done, message: "x".repeat(257) }],
    [info(0, "/path")],
    [info(0, "x".repeat(1025))],
    [info(), ack],
    [info(), failed.data],
  ]) {
    const collect = collectFile();
    for (const value of sequence.slice(0, -1)) assert.equal(collect(packet(value)), undefined);
    assert.throws(() => collect(packet(sequence.at(-1))), PublicError);
    assert.throws(() => collect(packet(done)), PublicError);
  }
  const interrupted = collectFile();
  interrupted(packet(info()));
  interrupted(packet(first));
  assert.throws(() => interrupted(failed), /retcode 100/);
  assert.throws(() => interrupted(packet(done)), PublicError);
});

test("2 MiB of unknown-length media fits both MCP representations within the IPC response budget", () => {
  const size = 2 * 1024 * 1024;
  const bytes = Buffer.alloc(size, 0xfe);
  const collect = collectFile();
  collect(packet(info()));
  assert.equal(collect(packet(part(0, bytes.subarray(0, 65536)))), undefined);
  assert.equal(collect(packet(part(1, bytes.subarray(65536)))), undefined);
  const result = collect(packet(end(2, size)));
  assert.ok(Buffer.from(result.data.base64, "base64").equals(bytes));
  const response = {
    result: { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(response)) < 8 * 1024 * 1024);
});

test("size and frame count limits also apply to unknown and misleading lengths", () => {
  const size = 2 * 1024 * 1024;
  const over = (fn) => assert.throws(fn, (err) => err instanceof PublicError && err.reason === "size");
  over(() => collectFile()(packet(info(size + 1))));
  const collect = collectFile();
  collect(packet(info()));
  collect(packet(part(0, Buffer.alloc(size))));
  over(() => collect(packet(part(1, "x"))));
  assert.throws(() => collect(packet(end(1, size))), PublicError);
  const lied = collectFile();
  lied(packet(info()));
  over(() => lied(packet({ ...part(0, Buffer.alloc(size + 2)), size: 1 })));
  const many = collectFile();
  many(packet(info()));
  const first = part(0, "x");
  for (let index = 0; index < 4096; index++) assert.equal(many(packet({ ...first, index })), undefined);
  assert.throws(() => many(packet({ ...first, index: 4096 })), /分块过多/);
  assert.throws(() => many(packet(end(4096, 4096))), PublicError);
});
