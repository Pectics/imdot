import https from "node:https";
import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { safeLookup } from "../events/webhook.js";
import { missingIndex } from "../notifications/mp4.js";
import { imageLimit, thumbnail, videoLimit } from "../notifications/thumbnail.js";
import type { SnowLumaConnection } from "./connection.js";
import { cachedMediaId } from "./extended/streams.js";
import { segments } from "./preview.js";

// QQ serves signed NT downloads and legacy group, private and sticker images.
// Upgrade legacy http references in place. Never follow redirects or send
// SnowLuma credentials, ambient cookies or user-selected headers to a CDN.
const cdn = new Map([
  ["multimedia.nt.qq.com.cn", "/download"],
  ["multimedia.nt.qq.com", "/download"],
  ["multimedia.qfile.qq.com", "/download"],
  ["gchat.qpic.cn", "/gchatpic_new/"],
  ["c2cpicdw.qpic.cn", "/offpic_new/"],
  ["gxh.vip.qq.com", "/club/item/parcel/"],
]);

export function qqMediaUrl(source: unknown) {
  if (
    typeof source !== "string" ||
    source.length > 2048 ||
    !/^https?:\/\//i.test(source) ||
    /[\s\\#\p{Cc}]/u.test(source) ||
    !URL.canParse(source)
  )
    return;
  const url = new URL(source);
  const path = cdn.get(url.hostname);
  if (!path || url.port || url.username || url.password || !url.pathname.startsWith(path)) return;
  if (path === "/download" && url.pathname !== path) return;
  url.protocol = "https:";
  if (url.href.length <= 2048) return url.href;
}

export type QQMedia = {
  platform: "snowluma";
  type: "image" | "video";
  imageUrl?: string;
  fileId?: string;
  videoUrl?: string;
};

export function qqMedia(message: unknown): QQMedia[] {
  const refs: QQMedia[] = [];
  for (const { type, data } of segments(message)) {
    if ((type !== "image" && type !== "video") || data.type === "flash" || data.flash === true) continue;
    const still = type === "image" ? data.url : (data.thumb_url ?? data.thumb);
    const imageUrl = qqMediaUrl(still) ?? (type === "image" ? qqMediaUrl(data.file) : undefined);
    const videoUrl = type === "video" ? (qqMediaUrl(data.url) ?? qqMediaUrl(data.file)) : undefined;
    // Do not re-submit an unapproved URL through an opaque cache reference.
    const id =
      !still || type === "video"
        ? cachedMediaId.safeParse(type === "video" ? still : (data.file_id ?? data.file)).data
        : undefined;
    const fileId = id && Buffer.from(id).toString();
    if (imageUrl || videoUrl || fileId) refs.push({ platform: "snowluma", type, imageUrl, fileId, videoUrl });
    if (refs.length === 4) break;
  }
  return refs;
}

const videoHead = 1024 * 1024;
type Range = { start: number; end: number };
type Part = { bytes: Buffer; total: number; etag?: string };

async function readMedia(res: IncomingMessage, range?: Range): Promise<Part | undefined> {
  const length = Number(res.headers["content-length"]);
  const limit = range ? (res.statusCode === 206 ? range.end - range.start + 1 : videoLimit) : imageLimit;
  try {
    if (length > limit || (res.headers["content-encoding"] ?? "identity") !== "identity") return;
    let total: number | undefined;
    let expected: number | undefined;
    if (res.statusCode === 206 && range) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers["content-range"] ?? "");
      if (!match) return;
      const start = Number(match[1]),
        end = Number(match[2]);
      total = Number(match[3]);
      if (
        !Number.isSafeInteger(total) ||
        start !== range.start ||
        end < start ||
        end !== Math.min(total - 1, range.end)
      )
        return;
      expected = end - start + 1;
    } else if (res.statusCode !== 200 || range?.start) return;
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of res) {
      size += part.length;
      if (size > limit || parts.length >= 4096) return;
      parts.push(part);
    }
    if (!size || !res.complete || (expected !== undefined && size !== expected)) return;
    return { bytes: Buffer.concat(parts, size), total: total ?? size, etag: res.headers.etag };
  } finally {
    res.destroy();
  }
}

function request(url: string, signal: AbortSignal, range?: Range) {
  return new Promise<Part | undefined>((resolve) => {
    const req = https.get(
      url,
      {
        lookup: safeLookup,
        agent: false,
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
        signal,
        headers: range ? { Range: "bytes=" + range.start + "-" + range.end } : {},
      },
      (res) => void readMedia(res, range).then(resolve, () => resolve(undefined)),
    );
    req.on("error", () => resolve(undefined));
  });
}

export async function downloadQQ(url: string, video: boolean, signal: AbortSignal) {
  const trusted = qqMediaUrl(url);
  if (!trusted || signal.aborted) return;
  const first = await request(trusted, signal, video ? { start: 0, end: videoHead - 1 } : undefined);
  if (!video || !first || signal.aborted) return first?.bytes;
  const missing = missingIndex(first.bytes, first.total);
  if (!missing) return first.bytes;
  const tail = await request(trusted, signal, { start: missing.end, end: first.total - 1 });
  if (!tail || first.total !== tail.total || first.etag !== tail.etag || signal.aborted) return;
  const head = first.bytes.subarray(0, missing.end);
  head.writeUInt32BE(head.length - missing.pos, missing.pos);
  return Buffer.concat([head, tail.bytes]);
}

const streamed = z.object({ base64: z.string().max(3 * 1024 * 1024) });

export async function qqThumbnail(
  ref: QQMedia,
  connection: Pick<SnowLumaConnection, "readPreview"> | undefined,
  signal: AbortSignal,
) {
  let image: Buffer | undefined;
  if (ref.imageUrl) image = await downloadQQ(ref.imageUrl, false, signal);
  else if (ref.fileId && connection) {
    const result = await connection
      .readPreview({ action: "download_file_image_stream", file_id: ref.fileId }, signal)
      .catch(() => undefined);
    const encoded = streamed.safeParse(result).data?.base64;
    if (encoded) image = Buffer.from(encoded, "base64");
  }
  if (image) {
    const jpeg = await thumbnail(image, false, signal);
    if (jpeg) return jpeg;
  }
  if (ref.videoUrl) {
    const video = await downloadQQ(ref.videoUrl, true, signal);
    if (video) return thumbnail(video, true, signal);
  }
}
