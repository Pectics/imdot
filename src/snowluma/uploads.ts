import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { invalid, PublicError } from "../errors.js";
import { fileRef, type Args } from "./extended/spec.js";
import {
  cleanReceipt,
  fitsUpload,
  type Upload,
  uploadIdBytes,
  UploadGone,
  uploadResult,
} from "./extended/streams.js";

type Submit = (wire: Args) => Promise<unknown>;
const nonce = () => randomBytes(uploadIdBytes).toString("base64url");
const nameDigest = (name: string) => createHash("sha256").update(name).digest("hex");
const handleAge = 15 * 60_000;
const uploadIdle = 10 * 60_000;
const stored = z.object({ file: z.string().max(4096) });
const unrecognized = () => new PublicError("SnowLuma 上传回执异常，未生成可用的文件引用。请先核实。");
const stale = () => invalid("文件引用无效或已过期，请重新上传。");
// request() can reject locally before sending a frame (capacity or deadline).
function notSubmitted(error: unknown) {
  return error instanceof PublicError && (error.code === -32602 || error.reason === "not_submitted");
}
type Chunk = { index: number; digest: string; bytes: number; expires: number };
type Stream = {
  id: string;
  total: number;
  retention: number;
  filenameDigest?: string;
  size?: number;
  expected?: string;
  chunks: Map<number, string>;
  pending?: Chunk;
  bytes: number;
  expires: number;
  busy: boolean;
};

// One write at a time per stream, so a later verify_only can account for
// exactly one lost acknowledgement. Never accept new content for that slot.
function nextChunk(stream: Stream, p: Upload, now: number): Chunk | undefined {
  if (p.verify_only) return stream.pending;
  const { chunk_index: index, chunk_data: data } = p;
  if (index === undefined || data === undefined) return;
  if (index >= stream.total) return invalid("分块序号超过本次上传总块数。");
  const digest = createHash("sha256").update(data, "base64").digest("hex");
  if (stream.pending) {
    if (stream.pending.index !== index || stream.pending.digest !== digest)
      return invalid("上一块结果未知，请查询进度、重传同一块或重置上传。");
    return stream.pending;
  }
  const previous = stream.chunks.get(index);
  if (previous && previous !== digest) return invalid("同一分块序号不能重传不同内容。");
  if (!previous)
    return { index, digest, bytes: Buffer.byteLength(data, "base64"), expires: now + uploadIdle };
}

// A vault belongs to exactly one authenticated socket. Only successful uploads
// mint file capabilities. Never interpret arbitrary strings in message text,
// captions, metadata or unknown object keys as paths.
export class UploadVault {
  private readonly files = new Map<string, { path: string; streamId?: string; expires: number }>();
  private readonly streams = new Map<string, Stream>();
  private activity = { active: 0, cleaning: false };

  clear() {
    this.activity = { active: 0, cleaning: false };
    this.files.clear();
    this.streams.clear();
  }

  private store(path: string, streamId?: string, lifetime = handleAge) {
    const handle = "upload://" + nonce();
    const now = Date.now();
    for (const [key, ref] of this.files) if (ref.expires <= now) this.files.delete(key);
    if (this.files.size >= 256) this.files.delete(this.files.keys().next().value!);
    this.files.set(handle, { path, streamId, expires: now + Math.min(handleAge, lifetime || handleAge) });
    return handle;
  }

  private reference(value: unknown) {
    const ref = typeof value === "string" && this.files.get(value);
    if (!ref || ref.expires <= Date.now()) return stale();
    return ref;
  }

  // A cached write receipt may outlive the socket, the file or its handle.
  assertCurrent(action: string, data: unknown): void {
    const receipt = data as Args | null;
    if (action === "download_file") {
      if (this.reference(receipt?.file).streamId !== undefined) stale();
    } else if (
      action === "upload_file_stream" &&
      (receipt?.status === "file_complete" || receipt?.file_path !== undefined)
    ) {
      const { streamId } = this.reference(receipt.file_path);
      if (!streamId || (receipt.stream_id !== undefined && receipt.stream_id !== streamId)) stale();
    }
  }

  private resolve(action: string, p: Args, source: (value: unknown, streamOnly?: boolean) => string): Args {
    switch (action) {
      case "upload_group_file":
      case "upload_private_file":
      case "add_custom_face":
      case "upload_image_to_qun_album":
      case "upload_video_to_qun_album":
      case "set_group_portrait":
      case "set_qq_avatar":
        return { ...p, file: source(p.file) };
      case "_send_group_notice":
        return p.image === undefined ? p : { ...p, image: source(p.image) };
      case "send_qzone_msg":
      case "comment_qzone":
        return Array.isArray(p.images) ? { ...p, images: p.images.map((v) => source(v)) } : p;
      case "download_file_stream":
      case "download_file_image_stream":
      case "download_file_record_stream":
        return p.file === undefined ? p : { ...p, file: source(p.file, true) };
      case "create_flash_task": {
        const convert = (v: string | Args) =>
          typeof v === "string" ? source(v) : { ...v, file: source(v.file) };
        return {
          ...p,
          files: Array.isArray(p.files) ? p.files.map(convert) : convert(p.files as string | Args),
          ...(p.thumb_path !== undefined && { thumb_path: source(p.thumb_path) }),
        };
      }
      case "send_msg":
        return Array.isArray(p.message)
          ? {
              ...p,
              message: p.message.map((part) => {
                if (!["image", "record", "video"].includes(part.type)) return part;
                return { ...part, data: { ...part.data, file: source(part.data.file) } };
              }),
            }
          : p;
      default:
        return p;
    }
  }

  async run(action: string, params: Args, submit: Submit): Promise<unknown> {
    const activity = this.activity;
    if (action === "clean_stream_temp_file") return this.clean(submit);
    if (action === "download_file") {
      // SnowLuma overwrites same-name downloads. Give each one a unique name
      // so replacing a source cannot change an already issued handle.
      const suffix =
        typeof params.name === "string" ? (/\.[A-Za-z0-9]{1,16}$/.exec(params.name)?.[0] ?? "") : "";
      const name = nonce() + suffix;
      const result = stored.safeParse(await submit({ ...params, name }));
      if (!result.success || this.activity !== activity) throw unrecognized();
      const path = result.data.file;
      const normalized = path.replaceAll("\\", "/");
      if (
        !/^(?:[A-Za-z]:)?\/(?!\/)[^:\x00-\x1f\x7f]+$/.test(normalized) ||
        normalized.split("/").some((v) => v === "." || v === "..") ||
        !normalized.endsWith("/data/downloads/" + name)
      )
        throw unrecognized();
      return { file: this.store(path) };
    }
    let usesStream = action === "upload_file_stream";
    const wire = this.resolve(action, params, (value, streamOnly) => {
      if (
        !streamOnly &&
        typeof value === "string" &&
        value.startsWith("base64://") &&
        fileRef.safeParse(value).success
      )
        return value;
      const ref = this.reference(value);
      if (streamOnly && !ref.streamId) return invalid("流式下载仅支持 upload_file_stream 返回的引用。");
      if (ref.streamId) usesStream = true;
      return ref.path;
    });
    if (!usesStream) return submit(wire);
    if (activity.cleaning) return invalid("正在清理临时文件，请稍后再试。");
    activity.active++;
    try {
      return await (action === "upload_file_stream" ? this.upload(params as Upload, submit) : submit(wire));
    } finally {
      activity.active--;
    }
  }

  private async clean(submit: Submit) {
    const activity = this.activity;
    if (activity.active || activity.cleaning) return invalid("流文件正在使用或清理中，操作未提交。");
    activity.cleaning = true;
    let changed = true;
    try {
      const result = cleanReceipt.safeParse(await submit({}));
      if (!result.success || this.activity !== activity) throw new PublicError("无法确认流文件清理结果。");
      changed = result.data.removed > 0 || result.data.freed_bytes > 0;
      return result.data;
    } catch (error) {
      changed = !notSubmitted(error);
      throw error;
    } finally {
      activity.cleaning = false;
      // Only counts are returned, and an error can follow a partial deletion.
      if (changed && this.activity === activity)
        for (const [key, ref] of this.files) if (ref.streamId) this.files.delete(key);
    }
  }

  private async upload(p: Upload, submit: Submit) {
    const now = Date.now();
    for (const [id, row] of this.streams) if (!row.busy && row.expires <= now) this.streams.delete(id);
    const key = p.stream_id;
    let stream = this.streams.get(key);
    const first = !stream;
    if (!stream) {
      if (typeof p.total_chunks !== "number")
        return invalid("本次连接没有此上传，请先提供 total_chunks 创建。");
      if (this.streams.size >= 16) throw new PublicError("未完成的上传过多，请先完成或重置已有上传。");
      stream = {
        id: nonce(),
        retention: p.file_retention ?? 300_000,
        filenameDigest: p.filename && nameDigest(p.filename),
        total: p.total_chunks,
        chunks: new Map(),
        bytes: 0,
        expires: now + uploadIdle,
        busy: false,
      };
    }
    if (stream.busy) return invalid("请先等待上一块上传回执。");
    // A second chunkless create can make SnowLuma merge a fully written stream.
    if (!first && p.total_chunks !== undefined && p.chunk_index === undefined)
      return invalid("此上传已创建，请用 verify_only 查询进度或用 is_complete 合并。");
    const size = stream.size ?? p.file_size;
    const expected = stream.expected ?? p.expected_sha256;
    if (
      (p.total_chunks !== undefined && p.total_chunks !== stream.total) ||
      (p.filename !== undefined && nameDigest(p.filename) !== stream.filenameDigest) ||
      (p.file_retention !== undefined && p.file_retention !== stream.retention) ||
      (p.file_size !== undefined && p.file_size !== size) ||
      (p.expected_sha256 !== undefined && p.expected_sha256 !== expected)
    )
      return invalid("同一上传的块数、文件名、保留时间、大小和摘要不能变化。");

    const part = nextChunk(stream, p, now);
    const bytes = stream.bytes + (part?.bytes ?? 0);
    const count = stream.chunks.size + (part ? 1 : 0);
    if (!fitsUpload(size, stream.total, count, bytes)) return invalid("分块长度与声明的整文件大小不符。");
    if (p.is_complete && count !== stream.total) return invalid("尚有分块未确认，不能合并。");

    const wire = { ...p, stream_id: stream.id };
    if (!first) delete wire.total_chunks; // Never recreate an expired upstream stream during a retry.
    if (p.is_complete) {
      wire.file_size = bytes;
      if (expected !== undefined) wire.expected_sha256 = expected;
    }
    this.streams.set(key, stream);
    stream.busy = true;
    try {
      const data = uploadResult(wire, await submit(wire));
      if (this.streams.get(key) !== stream || data.total_chunks !== stream.total) throw unrecognized();
      if (p.verify_only && data.received_chunks === stream.chunks.size) return { ...data, stream_id: key };
      if (data.received_chunks !== count) throw unrecognized();
      if (data.type === "response") {
        if (stream.filenameDigest && nameDigest(data.file_name) !== stream.filenameDigest)
          throw unrecognized();
        this.streams.delete(key);
        return { ...data, stream_id: key, file_path: this.store(data.file_path, key, stream.retention) };
      }
      if (part) {
        stream.chunks.set(part.index, part.digest);
        stream.expires = part.expires;
        stream.pending = undefined;
      }
      stream.bytes = bytes;
      stream.size = size;
      stream.expected = expected;
      return { ...data, stream_id: key };
    } catch (error) {
      if (this.streams.get(key) === stream) {
        const unsent = notSubmitted(error);
        if ((first && unsent) || error instanceof UploadGone) this.streams.delete(key);
        else if (!unsent && !p.reset) {
          stream.pending = part ?? stream.pending;
          stream.size = size;
          stream.expected = expected;
        }
      }
      throw error;
    } finally {
      stream.busy = false;
    }
  }
}
