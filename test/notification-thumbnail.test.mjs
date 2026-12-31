import https from "node:https";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { downloadQQ, qqThumbnail } from "../dist/snowluma/media.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { thumbnail, imageLimit, videoLimit, thumbnailLimit } from "../dist/notifications/thumbnail.js";
import { streamableMp4 } from "../dist/notifications/mp4.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const available = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const signal = new AbortController().signal;

test("rejects non-media, oversized inputs, abort and missing FFmpeg without a file or URL fallback", async (t) => {
  for (const [bytes, video] of [
    [Buffer.from("#EXTM3U\nfile:///something"), true],
    [Buffer.from("<svg></svg>"), false],
    [Buffer.alloc(imageLimit + 1), false],
    [Buffer.alloc(videoLimit + 1), true],
  ]) {
    assert.equal(await thumbnail(bytes, video, signal), undefined);
  }
  const jpeg = Buffer.from("ffd8ff00", "hex");
  assert.equal(await thumbnail(jpeg, false, AbortSignal.abort()), undefined);
  t.mock.property(process, "env", { PATH: "/no-ffmpeg-here" });
  assert.equal(await thumbnail(jpeg, false, signal), undefined);
});

test(
  "pipe decoder scales stills and both MP4 index positions to one bounded JPEG with no source tags",
  { skip: !available && "Install ffmpeg to exercise the optional thumbnail decoder" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "imdot-thumb-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const samples = ["image.png", "image.gif", "image.jpg", "fast.mp4", "end.mp4"];
    const frames = [];
    for (const file of samples) {
      const video = file.endsWith("mp4");
      const target = join(dir, file);
      const sample = spawnSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=960x540:rate=10",
        "-threads",
        "1",
        "-frames:v",
        video ? "12" : "1",
        "-metadata",
        "title=private-source-marker",
        ...(video ? ["-c:v", "mpeg4", "-q:v", "5"] : []),
        ...(file === "fast.mp4" ? ["-movflags", "+faststart"] : []),
        target,
      ]);
      assert.equal(sample.status, 0, sample.stderr?.toString());
      const bytes = readFileSync(target);
      if (file === "end.mp4") {
        const updated = streamableMp4(bytes);
        assert.equal(bytes.length, updated.length);
        assert.ok(bytes.indexOf("moov") > bytes.indexOf("mdat"));
        assert.ok(updated.indexOf("moov") < updated.indexOf("mdat"));
      }
      const jpeg = await thumbnail(bytes, video, signal);
      assert.ok(Buffer.isBuffer(jpeg), file);
      assert.ok(jpeg.length <= thumbnailLimit && jpeg.length > 100);
      assert.equal(jpeg.includes("private-source-marker"), false);
      const sof = jpeg.indexOf(Buffer.from("ffc0", "hex"));
      assert.ok(sof >= 0);
      assert.deepEqual([jpeg.readUInt16BE(sof + 7), jpeg.readUInt16BE(sof + 5)], [480, 270]);
      if (video) frames.push(jpeg);
    }
    assert.ok(frames[0].equals(frames[1]));
  },
);

test("truncated or oversized MP4 boxes cannot cause out-of-bounds reads or unbounded relocation", () => {
  const box = (type, data) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length + 8);
    header.write(type, 4);
    return Buffer.concat([header, data]);
  };
  const movie = (offset) =>
    Buffer.concat([
      box("ftyp", Buffer.alloc(0)),
      box("mdat", Buffer.alloc(8)),
      ["stbl", "minf", "mdia", "trak", "moov"].reduce((data, type) => box(type, data), offset),
    ]);
  for (const kind of ["stco", "co64"]) {
    const table = Buffer.alloc(16);
    table.writeUInt32BE(1, 4);
    table.writeUInt32BE(17, 12);
    const data = movie(box(kind, table));
    if (kind === "stco") assert.equal(streamableMp4(data), data);
    else {
      const relocated = streamableMp4(data);
      assert.equal(relocated.readUInt32BE(relocated.indexOf("co64") + 16), 17 + data.length - 24);
    }
    table.writeUInt32BE(0xffffffff, 4);
    const oversized = movie(box(kind, table));
    assert.equal(streamableMp4(oversized), oversized);
    for (let i = 0; i < oversized.length; i++)
      assert.doesNotThrow(() => streamableMp4(oversized.subarray(0, i)));
  }
});

test(
  "a long QQ video uses just the head and trailing index on one approved origin and drops inconsistent ranges",
  { skip: !available && "Requires FFmpeg" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "imdot-range-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const target = join(dir, "video.mp4");
    const synthetic = spawnSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1280x720:rate=15",
      "-threads",
      "1",
      "-frames:v",
      "65",
      "-c:v",
      "mpeg4",
      "-q:v",
      "3",
      target,
    ]);
    assert.equal(synthetic.status, 0, synthetic.stderr?.toString());
    const file = readFileSync(target);
    const index = file.indexOf("moov") - 4;
    assert.ok(index > 1024 * 1024);
    const url = "https://multimedia.nt.qq.com.cn/download?fileid=sample";
    t.mock.property(process, "env", { PATH: process.env.PATH });
    const ranges = [];
    let bad;
    t.mock.method(https, "get", (address, opts, reply) => {
      assert.equal(address, url);
      const range = opts.headers.Range.match(/^bytes=(\d+)-(\d+)$/);
      const first = Number(range[1]),
        last = Number(range[2]);
      ranges.push([first, last]);
      const body = file.subarray(first, last + 1);
      const length = file.length + (bad === "total" && first ? 1 : 0);
      const headers = {
        "content-range": "bytes " + first + "-" + last + "/" + length,
        etag: bad === "etag" && first ? "other" : "video",
      };
      const bytes = bad === "short" && first ? body.subarray(2) : body;
      const part = Object.assign(Readable.from([bytes]), { complete: true, statusCode: 206, headers });
      reply(part);
      return new EventEmitter();
    });
    const frame = await qqThumbnail({ type: "video", videoUrl: url }, undefined, signal);
    const ordinary = await thumbnail(file, true, signal);
    assert.ok(frame && ordinary && frame.equals(ordinary));
    assert.deepEqual(ranges, [
      [0, 1024 * 1024 - 1],
      [index, file.length - 1],
    ]);
    for (bad of ["total", "etag", "short"]) assert.equal(await downloadQQ(url, true, signal), undefined);
  },
);
