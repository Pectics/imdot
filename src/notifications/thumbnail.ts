import { spawn, spawnSync } from "node:child_process";
import { streamableMp4 } from "./mp4.js";

export const imageLimit = 4 * 1024 * 1024;
export const videoLimit = 8 * 1024 * 1024;
export const thumbnailLimit = 96 * 1024;

export function decoderAvailable() {
  return (
    spawnSync("ffmpeg", ["-version"], {
      env: { PATH: process.env.PATH },
      stdio: "ignore",
      timeout: 1500,
      killSignal: "SIGKILL",
    }).status === 0
  );
}

function inputFormat(bytes: Buffer, video: boolean) {
  if (video) return bytes.toString("latin1", 4, 8) === "ftyp" ? "mov" : undefined;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg_pipe";
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png_pipe";
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return "gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")
    return "webp_pipe";
}

// Only validated in-memory bytes enter the decoder. Never pass URLs, paths,
// user-provided arguments, access tokens or other process secrets to FFmpeg.
export async function thumbnail(
  bytes: Buffer,
  video: boolean,
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  if (signal.aborted || !bytes.length || bytes.length > (video ? videoLimit : imageLimit)) return;
  const format = inputFormat(bytes, video);
  if (!format) return;
  const scale =
    "scale=w='min(iw,480)':h='min(ih,480)':force_original_aspect_ratio=decrease:flags=area,setsar=1";
  const args = [
    "-nostdin",
    "-v",
    "error",
    "-max_alloc",
    "67108864",
    "-filter_threads",
    "1",
    "-protocol_whitelist",
    "pipe",
    "-max_streams",
    "8",
    "-max_pixels",
    "16777216",
    "-threads",
    "1",
    "-f",
    format,
    ...(video ? ["-enable_drefs", "0"] : []),
    "-i",
    "pipe:0",
    "-map",
    "0:v:0",
    "-frames:v",
    "1",
    "-an",
    "-sn",
    "-dn",
    "-map_metadata",
    "-1",
    "-vf",
    scale + (video ? ",thumbnail=8" : ""),
    "-threads",
    "1",
    "-c:v",
    "mjpeg",
    "-pix_fmt",
    "yuvj420p",
    "-q:v",
    "6",
    "-f",
    "image2pipe",
    "pipe:1",
  ];
  return new Promise((resolve) => {
    const child = spawn("ffmpeg", args, {
      env: { PATH: process.env.PATH },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 1500,
      killSignal: "SIGKILL",
      signal,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.on("error", () => resolve(undefined));
    child.stdin.on("error", () => {}); // A single frame may end the pipe early.
    child.stdout.on("error", () => child.kill("SIGKILL"));
    child.stdout.on("data", (part: Buffer) => {
      size += part.length;
      if (size > thumbnailLimit) child.kill("SIGKILL");
      else chunks.push(part);
    });
    child.once("close", (code) => {
      if (signal.aborted || code !== 0 || size < 4 || size > thumbnailLimit) return resolve(undefined);
      const jpeg = Buffer.concat(chunks, size);
      resolve(jpeg.readUInt16BE(0) === 0xffd8 && jpeg.readUInt16BE(size - 2) === 0xffd9 ? jpeg : undefined);
    });
    child.stdin.end(video ? streamableMp4(bytes) : bytes);
  });
}
