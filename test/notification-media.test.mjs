import { decodeUpdate } from "../dist/telegram/events.js";
import test from "node:test";
import assert from "node:assert/strict";
import { ffmpeg, png } from "./preview-fixture.mjs";
import https from "node:https";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../dist/config.js";
import { items, subscribed } from "./notification-fixture.mjs";
import { setSettings } from "../dist/notifications/tools.js";
import { safeLookup } from "../dist/events/webhook.js";
import { decodeEvent } from "../dist/snowluma/messages.js";
import { downloadQQ, qqMedia, qqMediaUrl } from "../dist/snowluma/media.js";
import { imageLimit } from "../dist/notifications/thumbnail.js";
import { group, self, incoming } from "./snowluma.mjs";
import { configFile } from "./support.mjs";

const url = "https://multimedia.nt.qq.com.cn/download?fileid=only-for-download&rkey=secret";
const image = (data) => ({ type: "image", data });
const video = (data) => ({ type: "video", data });
const packet = (id, parts) => ({ ...incoming(id, ""), message: parts, group_name: "测试群" });
const file = (id) => image({ file: id + ".png" });

async function setup(
  t,
  { includeMedia = true, includeText = true, reads = ["download_file_image_stream"], read } = {},
) {
  const ctx = loadConfig(
    configFile(t, {
      version: 1,
      snowluma: { url: "ws://127.0.0.1:1", selfId: self, reads },
      notifications: {
        platforms: ["snowluma"],
        includeText,
        includeMedia,
      },
    }),
  );
  const calls = [];
  const { service, sent } = await subscribed(t, ctx, {
    qq: {
      async readPreview(query, signal) {
        calls.push(query);
        if (read) return read(query, signal);
        return { base64: png.toString("base64") };
      },
    },
  });
  return {
    sent,
    calls,
    service,
    emit(raw) {
      service.dispatch(decodeEvent(raw, self), raw);
    },
  };
}

test("QQ media sources are top-level, non-flash, exact CDN paths or opaque cache IDs", () => {
  for (const value of [
    "http://127.0.0.1/a",
    url.replace(".cn", ".cn.example.com"),
    url.replace(".cn/", ".cn:8800/"),
    url.replace("https://", "https://abc@"),
    url.replace("download", "other"),
    "file:///etc/passwd",
    url + "#test",
    "data:application/xml,anything",
    "https://gchat.qpic.cn/../../a",
    "https://localhost",
    "https://cdn.example.invalid/x",
  ]) {
    assert.equal(qqMediaUrl(value), undefined);
    assert.deepEqual(qqMedia([image({ url: value, file: "still.png" })]), []);
  }
  assert.equal(
    qqMediaUrl("http://gchat.qpic.cn/gchatpic_new/0/example/0"),
    "https://gchat.qpic.cn/gchatpic_new/0/example/0",
  );
  assert.deepEqual(
    qqMedia([
      image({ type: "flash", url }),
      image({ file: "../private" }),
      image({ file: "base64://AAAA" }),
      { type: "text", data: { text: "[CQ:image,file=cache.jpg]" } },
      { type: "forward", data: { content: [image({ url })] } },
    ]),
    [],
  );
  assert.equal(qqMedia("[CQ:image,url=" + url.replace("&", "&amp;") + "]")[0].imageUrl, url);
  assert.equal(qqMedia([file("one"), file("two"), file("three"), file("four"), file("five")]).length, 4);
});

test("downloads bind verified public DNS, reject redirects, compression and both claimed and actual oversize", async (t) => {
  t.mock.property(process, "env", {});
  const signal = new AbortController().signal;
  const records = [];
  const cases = [
    [302, { location: "http://127.0.0.1" }, [png]],
    [200, { "content-length": String(imageLimit + 1) }, [png]],
    [200, { "content-encoding": "gzip" }, [png]],
    [200, {}, [Buffer.alloc(imageLimit), png]],
    [206, { "content-range": "bytes 10-100/200" }, [png]],
    [200, {}, [png]],
    [206, { "content-range": "bytes 0-19/20" }, [Buffer.alloc(20)]],
  ];
  t.mock.method(https, "get", (address, options, reply) => {
    records.push({ address, options });
    const [statusCode, headers, parts] = cases.shift();
    reply(Object.assign(Readable.from(parts), { statusCode, headers, complete: true }));
    return new EventEmitter();
  });
  for (let i = 0; i < 5; i++) assert.equal(await downloadQQ(url, i === 4, signal), undefined);
  assert.deepEqual(await downloadQQ(url, false, signal), png);
  assert.equal((await downloadQQ(url, true, signal)).length, 20);
  assert.equal(await downloadQQ("https://127.0.0.1/x", false, signal), undefined);
  assert.equal(records.length, 7);
  for (const { address, options } of records) {
    assert.equal(address, url);
    assert.equal(options.lookup, safeLookup);
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.signal, signal);
    assert.deepEqual(
      Object.keys(options.headers).filter((name) => name !== "Range"),
      [],
    );
  }
  assert.equal(records.at(-1).options.headers.Range, "bytes=0-1048575");
});

test(
  "each message keeps its own ordered images and video covers within the preview limit",
  ffmpeg,
  async (t) => {
    const { emit, sent, service, calls } = await setup(t, {
      read: async (query) => {
        if (query.file_id === "first.png") await delay(80);
        return { base64: png.toString("base64") };
      },
    });
    emit(
      packet(-1, [
        file("first"),
        video({ thumb: "second.png" }),
        file("third"),
        file("fourth"),
        file("extra"),
      ]),
    );
    emit(packet(-2, [file("another")]));
    await service.drain(6000);
    assert.equal(sent.length, 1);
    assert.deepEqual(calls.map((x) => x.file_id).sort(), [
      "another.png",
      "first.png",
      "fourth.png",
      "second.png",
      "third.png",
    ]);
    assert.deepEqual(service.status.thumbnails, { rendered: 5, unavailable: 0 });
    const entries = sent.flatMap(items).sort((a, b) => b.message_id - a.message_id);
    assert.deepEqual(
      entries.map(({ message_id, thumbnails }) => [message_id, thumbnails.map((t) => t.type)]),
      [
        [-1, ["image", "video", "image", "image"]],
        [-2, ["image"]],
      ],
    );
    assert.doesNotMatch(JSON.stringify([sent, service.status]), /\.png|https?:/);
    for (const { thumbnails } of entries) {
      for (const { mime_type, base64 } of thumbnails) {
        assert.equal(mime_type, "image/jpeg");
        assert.equal(Buffer.from(base64, "base64").readUInt16BE(0), 0xffd8);
      }
    }
  },
);

test("media opt-out, missing read grants and muted conversations cause no network reads", async (t) => {
  for (const opts of [{ includeMedia: false }, { reads: [] }, { muted: true }]) {
    const { emit, sent, calls, service } = await setup(t, opts);
    const mute = () =>
      service.call({
        name: setSettings,
        arguments: { platform: "snowluma", target: { group_id: group }, mode: "muted" },
      });
    if (opts.muted) mute();
    emit(packet(-20, [file("secret")]));
    await service.drain(200);
    assert.equal(calls.length, 0);
    assert.equal(sent.length, opts.muted ? 0 : 1);
    if (sent.length) {
      assert.match(items(sent[0])[0].reference, /\[图片\]/);
      assert.equal(items(sent[0])[0].thumbnails, undefined);
    }
  }
});

test("failed, mismatched and late previews preserve the original notification", async (t) => {
  const release = Promise.withResolvers();
  const { service, emit, sent, calls } = await setup(t, {
    reads: ["get_forward_msg", "get_group_info", "get_group_member_info", "download_file_image_stream"],
    read: async ({ action }) => {
      if (action === "get_group_info") return { group_id: 9, group_name: "wrong identity" };
      if (action === "get_group_member_info")
        return { group_id: group, user_id: 8, nickname: "wrong author" };
      if (action === "get_forward_msg") return release.promise;
      throw new Error("private failure");
    },
  });
  emit({
    ...packet(-30, [file("error"), { type: "forward", data: { id: "private-id" } }]),
    sender: {},
    group_name: "",
  });
  await service.drain(4000);
  assert.equal(calls.length, service.status.mediaReady ? 4 : 3);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].groups[0].chats[0].title, "群 23456");
  assert.equal(items(sent[0])[0].sender_id, 34567);
  assert.match(items(sent[0])[0].reference, /ID -30.*合并转发.*图片/s);
  release.resolve({ messages: [{ sender: { nickname: "late" }, message: "late body" }] });
  await delay(5);
  assert.doesNotMatch(JSON.stringify([service.status, sent]), /private|late body|wrong|error\.png/);
  assert.equal(items(sent[0])[0].thumbnails, undefined);
});

test("closing the webhook worker aborts media preparation", ffmpeg, async (t) => {
  const started = Promise.withResolvers();
  const { service, emit, sent } = await setup(t, {
    read: async (_, signal) => {
      started.resolve(signal);
      await new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { base64: png.toString("base64") };
    },
  });
  const raw = packet(-20, [file("cancel")]);
  raw.message.unshift({ type: "at", data: { qq: String(self) } });
  emit(raw);
  const signal = await started.promise;
  service.close();
  assert.ok(signal.aborted);
  await delay(1);
  assert.equal(sent.length, 0);
  assert.equal(service.status.delivery.aborted, 1);
  assert.equal(service.status.delivery.attempts, 0);
});

test("no available decoder means no download, no lookup of the cached file and a usable message", async (t) => {
  t.mock.property(process, "env", { PATH: "/no-ffmpeg-here" });
  const { service, emit, sent, calls } = await setup(t);
  emit(packet(-700, [file("secret")]));
  await service.drain(300);
  assert.equal(service.status.includeMedia, true);
  assert.equal(service.status.mediaReady, false);
  assert.equal(calls.length, 0);
  assert.match(items(sent[0])[0].reference, /消息 ID -700.*\[图片\]/);
});

test("Telegram exposes the selected cover and protects spoiler and restricted content", ffmpeg, async (t) => {
  const botId = 858381;
  const ctx = loadConfig(
    configFile(t, {
      version: 1,
      telegram: { botId, polling: true, reads: [] },
      notifications: {
        platforms: ["telegram"],
        includeText: false,
        includeMedia: true,
      },
    }),
  );
  const calls = [];
  const { service, sent } = await subscribed(t, ctx, {
    telegram: {
      async readPreview(id) {
        calls.push(id);
        return png;
      },
    },
  });
  const small = { width: 320, height: 180, file_id: "only_cover" };
  const emit = (id, media) => {
    const update = {
      update_id: id,
      message: {
        message_id: id,
        date: 1770000000,
        from: { id: 1, first_name: "secret-name" },
        chat: { type: "supergroup", id: -20001, title: "secret-chat" },
        caption: "secret-caption",
        ...media,
      },
    };
    service.dispatch(decodeUpdate(update, botId), update);
  };
  emit(201, { video: { file_id: "video_source", thumbnail: small } });
  emit(202, { photo: [{ ...small, file_id: "protected" }], has_protected_content: true });
  emit(203, { photo: [{ ...small, file_id: "spoiler" }], has_media_spoiler: true });
  await service.drain(3000);
  assert.deepEqual(calls, ["only_cover"]);
  assert.equal(sent.length, 1);
  const entries = sent.flatMap(items).sort((a, b) => a.message_id - b.message_id);
  assert.deepEqual(
    entries.map((item) => [item.message_id, item.thumbnails?.[0]?.type]),
    [
      [201, "video"],
      [202, undefined],
      [203, undefined],
    ],
  );
  assert.match(entries[1].reference, /受保护/);
  assert.doesNotMatch(
    JSON.stringify([service.status, sent]),
    /only_cover|secret-|protected|spoiler|video_source/,
  );
});
