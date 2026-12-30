import { z } from "zod";
import { PublicError } from "../../errors.js";
import { type Args, read, uploaded, write } from "./spec.js";

// A 256 KiB chunk fits the 512 KiB request limit even after Base64 encoding.
// Bound both the index space and each chunk: SnowLuma does not enforce file_size.
const chunkBytes = 256 * 1024;
const maxChunks = 256;
const uploadBytes = maxChunks * chunkBytes;
const downloadBytes = 2 * 1024 * 1024;
const encodedLength = (bytes: number) => Math.ceil(bytes / 3) * 4;
// The server prefixes the basename with the vault's 24-character ID and "__".
export const uploadIdBytes = 18;
const filenameBytes = 255 - encodedLength(uploadIdBytes) - 2;
const streamId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const filename = z
  .string()
  .min(1)
  .max(filenameBytes)
  .regex(/^(?![. ])(?!.*\.\.)(?!.*[. ]$)[^/\\:*?"<>|\x00-\x1f\x7f]+$/)
  .refine((name) => name.isWellFormed() && name.trim() === name && Buffer.byteLength(name) <= filenameBytes);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const totalChunks = z.int().min(1).max(maxChunks);
const fileSize = z.int().min(0).max(uploadBytes);

// Except for an empty file, each remaining chunk must hold 1 byte to 256 KiB.
export function fitsUpload(size: number | undefined, total: number, count: number, bytes: number) {
  if (size === undefined) return true;
  if (size === 0) return total === 1 && bytes === 0;
  const left = total - count;
  return bytes + left <= size && size <= bytes + left * chunkBytes;
}

// Buffer.from alone also accepts malformed padding, whitespace and Base64URL.
function decode(data: string, limit: number) {
  if (data.length > encodedLength(limit) || data.length % 4 !== 0) return;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length <= limit && bytes.toString("base64") === data) return bytes;
}

const enabled = (key: string) => ({ required: [key], properties: { [key]: { const: true } } });
const sendChunk = { anyOf: [{ required: ["total_chunks"] }, { required: ["chunk_data"] }] };
const merge = enabled("is_complete");
const upload = z
  .strictObject({
    stream_id: streamId.describe("每个文件使用新的随机 ID，建议 UUID。同一上传的各次调用保持一致"),
    chunk_data: z
      .string()
      .max(encodedLength(chunkBytes))
      .regex(/^[A-Za-z0-9+/]*={0,2}$/)
      .refine((data) => decode(data, chunkBytes) !== undefined, "需要标准 Base64，每块最多 256 KiB")
      .optional()
      .describe("单个分块的标准 Base64，无前缀，与 chunk_index 同传"),
    chunk_index: z
      .int()
      .min(0)
      .max(maxChunks - 1)
      .optional()
      .describe("分块序号，从 0 开始且小于总块数"),
    total_chunks: totalChunks.optional().describe("新流必填，后续分块可省略，最多 256 块"),
    file_size: fileSize.optional().describe("整文件字节数，最多 64 MiB"),
    expected_sha256: sha256.optional().describe("合并时校验的整文件 SHA-256，64 位小写十六进制"),
    is_complete: z.boolean().optional().describe("全部分块确认后单独传 true 合并，不能与分块同传"),
    filename: filename.optional().describe("新流的文件名，最多 229 个 UTF-8 字节，不能带目录或协议"),
    reset: z.boolean().optional().describe("单独传 true 丢弃未完成的上传，上游重置后返回错误帧"),
    verify_only: z.boolean().optional().describe("单独传 true 查询当前上传进度"),
    file_retention: z
      .int()
      .min(0)
      .max(2147483647)
      .optional()
      .describe("新流合并后保留的毫秒数，默认 300000，0 关闭自动回收"),
  })
  .refine((p) => (p.chunk_data === undefined) === (p.chunk_index === undefined), "分块数据和序号必须同传")
  .refine((p) => {
    const writing = p.total_chunks !== undefined || p.chunk_data !== undefined;
    if ([writing, p.is_complete, p.reset, p.verify_only].filter(Boolean).length !== 1) return false;
    if (!writing && !p.is_complete && (p.file_size !== undefined || p.expected_sha256 !== undefined))
      return false;
    return p.total_chunks !== undefined || (p.filename === undefined && p.file_retention === undefined);
  }, "创建或写入、合并、重置、查询必须分开调用，文件名和保留时间仅在创建时指定")
  .refine((p) => {
    const count = p.total_chunks ?? maxChunks;
    if (p.chunk_index !== undefined && p.chunk_index >= count) return false;
    if (p.chunk_data === undefined)
      return p.total_chunks === undefined || fitsUpload(p.file_size, count, 0, 0);
    const size = Buffer.byteLength(p.chunk_data, "base64");
    if (size === 0) return p.file_size === 0 && p.total_chunks === 1;
    if (p.file_size === undefined) return true;
    return p.total_chunks === undefined ? size <= p.file_size : fitsUpload(p.file_size, count, 1, size);
  }, "请核对分块序号、块数和文件大小，空文件需单块并声明大小为 0")
  .meta({
    oneOf: [sendChunk, merge, enabled("reset"), enabled("verify_only")],
    dependencies: {
      chunk_data: ["chunk_index"],
      chunk_index: ["chunk_data"],
      filename: ["total_chunks"],
      file_retention: ["total_chunks"],
      file_size: { anyOf: [sendChunk, merge] },
      expected_sha256: { anyOf: [sendChunk, merge] },
    },
  });

export type Upload = z.infer<typeof upload>;

const progress = z.object({
  type: z.literal("stream"),
  stream_id: streamId,
  status: z.enum(["file_created", "chunk_received"]),
  received_chunks: z.int().min(0).max(maxChunks),
  total_chunks: totalChunks,
});
const completed = progress.extend({
  type: z.literal("response"),
  status: z.literal("file_complete"),
  file_path: uploaded,
  file_name: filename,
  file_size: fileSize,
  sha256,
});
export const cleanReceipt = z.object({
  message: z.literal("success"),
  removed: z.int().nonnegative(),
  freed_bytes: z.int().nonnegative(),
  skipped_active: z.int().nonnegative(),
});

// Upstream applies the same path and URL resolution to both file and file_id.
export const cachedMediaId = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^(?!\.)(?!.*\.\.)[A-Za-z0-9_+={}.~-]+$/);
const download = z
  .strictObject({
    file: uploaded.optional().describe("本次上传完成返回的 upload:// 引用，与 file_id 二选一"),
    file_id: cachedMediaId.optional().describe("当前账号消息段中的缓存媒体 ID，不能带目录或协议"),
    chunk_size: z
      .int()
      .min(1024)
      .max(downloadBytes)
      .optional()
      .describe("请求的每块字节数，默认 65536，实际分块可能不同"),
  })
  .refine((p) => (p.file !== undefined) !== (p.file_id !== undefined), "file 和 file_id 必须二选一")
  .meta({ oneOf: [{ required: ["file"] }, { required: ["file_id"] }] });
const downloadDescription = "限已上传文件或当前账号缓存的媒体 ID，合计最多 2 MiB，完成后一次返回 base64。";

export const streamsActions = [
  write("upload_file_stream", "分块上传临时文件", "account", upload, {
    description:
      "每次上传一块，最多 256 KiB。全部确认后以同一 stream_id 单独传 is_complete=true，完成回执的 file_path 为 upload:// 引用。仅上传，不发送消息。",
    destructive: true, // reset discards an in-progress upload.
    receipt: z.discriminatedUnion("type", [progress, completed]),
  }),
  write("clean_stream_temp_file", "清理流式临时文件", "account", z.strictObject({}), {
    description:
      "删除上游未在传输的流式临时文件，可能使已返回的上传引用失效。返回清理数量、释放字节和跳过数量。",
    destructive: true,
    receipt: cleanReceipt,
  }),
  read("download_file_stream", "流式下载文件", download, {
    description: "按图片、语音顺序查找媒体。" + downloadDescription,
  }),
  read("download_file_image_stream", "流式下载图片", download, {
    description: "仅查找图片缓存。" + downloadDescription,
  }),
  read("download_file_record_stream", "流式下载语音", download, {
    description: "仅查找语音缓存。" + downloadDescription,
  }),
  read(
    "test_download_stream",
    "测试流式下载",
    z.strictObject({
      error: z.boolean().optional().describe("传 true 让上游在 10 个测试分块后返回错误，默认 false"),
    }),
    { description: "验证 WebSocket 流式传输，成功后一次返回 10 个测试分块和结束帧，不访问 QQ。" },
  ),
] as const;

type Consume = (data: unknown) => Args | undefined;
export type StreamCollector = (packet: Args) => { status: "ok"; retcode: 0; data: Args } | undefined;

// Only confirmed resets and explicit missing-stream failures release a mapping.
// Preserve this distinction through safeError without exposing upstream text.
export class UploadGone extends PublicError {}

function invalidFrame(): never {
  throw new PublicError("SnowLuma 流式响应格式或顺序异常，已丢弃本次数据。");
}

// Only this internal WS result may contain a native path. The caller must swap
// it for an account-bound upload:// handle before caching a receipt or returning.
const uploadFrame = z.discriminatedUnion("type", [
  progress,
  completed.extend({
    file_path: z
      .string()
      .max(4096)
      .regex(/^(?:\/(?![/\\])|[A-Za-z]:[/\\])[^:\x00-\x1f\x7f]+$/),
  }),
]);
export function uploadResult(params: Args, raw: unknown) {
  const frame = uploadFrame.safeParse(raw);
  if (!frame.success || params.reset) invalidFrame();
  const data = frame.data;
  if (
    data.stream_id !== params.stream_id ||
    data.received_chunks > data.total_chunks ||
    (typeof params.chunk_index === "number" && params.chunk_index >= data.total_chunks) ||
    (params.total_chunks !== undefined && params.total_chunks !== data.total_chunks)
  )
    invalidFrame();
  if (data.type === "stream") {
    // These are terminal acknowledgements for individual WS requests, even
    // though the file is still in progress and the frame says "stream".
    const expected = params.chunk_index === undefined ? "file_created" : "chunk_received";
    if (params.is_complete || data.status !== expected) invalidFrame();
  } else {
    const parts = data.file_path.split(/[/\\]/);
    if (
      params.is_complete !== true ||
      data.received_chunks !== data.total_chunks ||
      data.file_size > data.total_chunks * chunkBytes ||
      (params.file_size !== undefined && params.file_size !== data.file_size) ||
      (params.expected_sha256 !== undefined && params.expected_sha256 !== data.sha256) ||
      parts.some((part) => part === "." || part === "..") ||
      parts.at(-1) !== data.stream_id + "__" + data.file_name
    )
      invalidFrame();
  }
  return data;
}

const downloadName = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^/\\:\x00-\x1f\x7f]+$/);
const downloadFrame = z.discriminatedUnion("data_type", [
  z.object({
    type: z.literal("stream"),
    data_type: z.literal("file_info"),
    file_name: downloadName,
    file_size: z.int().nonnegative(),
    chunk_size: z.int().positive().max(downloadBytes),
  }),
  z.object({
    type: z.literal("stream"),
    data_type: z.literal("file_chunk"),
    index: z.int().nonnegative(),
    data: z.string(),
    size: z.int().positive(),
    base64_size: z.int().positive(),
    progress: z.number().min(0).max(100),
  }),
  z.object({
    type: z.literal("response"),
    data_type: z.literal("file_complete"),
    file_name: downloadName,
    total_chunks: z.int().nonnegative(),
    total_bytes: z.int().nonnegative(),
    message: z.string().max(256),
  }),
]);

function tooLarge(): never {
  throw new PublicError("SnowLuma 流式下载超过 2 MiB，已丢弃本次数据。", -32603, "size");
}

function fileStream(): Consume {
  let info: { file_name: string; file_size: number } | undefined;
  const chunks: Buffer[] = [];
  let bytes = 0;
  return (raw) => {
    const frame = downloadFrame.safeParse(raw);
    if (!frame.success) invalidFrame();
    const data = frame.data;
    if (data.data_type === "file_info") {
      if (info) invalidFrame();
      if (data.file_size > downloadBytes) tooLarge();
      info = data;
      return;
    }
    if (!info) invalidFrame();
    if (data.data_type === "file_chunk") {
      // Cached media can have an unknown size (0) and arbitrary network chunk
      // boundaries. Bound both the number of buffered parts and actual bytes.
      if (chunks.length >= 4096) throw new PublicError("SnowLuma 下载分块过多，已丢弃本次数据。");
      const remaining = downloadBytes - bytes;
      if (data.size > remaining || data.data.length > encodedLength(remaining)) tooLarge();
      if (data.index !== chunks.length || data.base64_size !== data.data.length) invalidFrame();
      const part = decode(data.data, remaining);
      if (!part || data.size !== part.length) invalidFrame();
      bytes += part.length;
      if (info.file_size && bytes > info.file_size) invalidFrame();
      chunks.push(part);
      return;
    }
    if (data.total_bytes > downloadBytes) tooLarge();
    if (
      data.file_name !== info.file_name ||
      data.total_chunks !== chunks.length ||
      data.total_bytes !== bytes ||
      (info.file_size && info.file_size !== bytes)
    )
      invalidFrame();
    // Each part is padded independently. Re-encode once, with no retained frame
    // copies: even text + structuredContent together stay below the 8 MiB cap.
    return { ...data, base64: Buffer.concat(chunks, bytes).toString("base64") };
  };
}

const diagnosticFrame = z.object({
  type: z.enum(["stream", "response"]),
  data_type: z.enum(["data_chunk", "data_complete"]),
  data: z.string().max(256),
});
function diagnosticStream(expectError: boolean): Consume {
  const chunks: string[] = [];
  return (raw) => {
    const frame = diagnosticFrame.safeParse(raw);
    if (!frame.success) invalidFrame();
    const data = frame.data;
    if (data.type === "stream") {
      if (data.data_type !== "data_chunk" || chunks.length >= 10) invalidFrame();
      chunks.push(data.data);
      return;
    }
    if (expectError || data.data_type !== "data_complete" || chunks.length !== 10) invalidFrame();
    return { ...data, chunks };
  };
}

/**
 * Store one collector per pending echo. Feed each matching envelope before
 * removing the pending entry. Only undefined keeps the original deadline alive.
 * Drop the entry on success, error, timeout or disconnect. No global stream state.
 */
export function createStreamCollector(action: string, params: Args): StreamCollector | undefined {
  let consume: Consume | undefined;
  switch (action) {
    case "upload_file_stream":
      consume = (raw) => uploadResult(params, raw);
      break;
    case "download_file_stream":
    case "download_file_image_stream":
    case "download_file_record_stream":
      consume = fileStream();
      break;
    case "test_download_stream":
      consume = diagnosticStream(params.error === true);
      break;
    default:
      return undefined;
  }
  return (packet) => {
    // Release the buffers and close on every terminal frame, including throws.
    const next = consume;
    consume = undefined;
    if (!next) invalidFrame();
    if (packet.status === "failed" || (typeof packet.retcode === "number" && packet.retcode !== 0)) {
      if (
        action === "upload_file_stream" &&
        packet.status === "failed" &&
        packet.stream === "stream-action" &&
        packet.retcode === 100
      ) {
        if (params.reset && packet.wording === "Stream reset completed")
          throw new UploadGone("SnowLuma 已执行上传重置，上游以错误帧确认。");
        if (
          !params.reset &&
          params.total_chunks === undefined &&
          packet.wording ===
            (params.verify_only ? "stream not found" : "total_chunks required for new stream")
        )
          throw new UploadGone("SnowLuma 找不到此上传，请重新上传。");
      }
      const code = Number.isSafeInteger(packet.retcode) ? packet.retcode : "未知";
      throw new PublicError("SnowLuma 流式操作失败（retcode " + code + "），请核对参数、权限和流状态。");
    }
    if (packet.stream !== "stream-action" || packet.status !== "ok" || packet.retcode !== 0) invalidFrame();
    const data = next(packet.data);
    if (data === undefined) {
      consume = next;
      return;
    }
    return { status: "ok", retcode: 0, data };
  };
}
