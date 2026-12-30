// The decoder reads a pipe and cannot seek back from a trailing MP4 index.
// For ordinary unfragmented MP4s move that index ahead of the first mdat
// and relocate chunk offsets. Leave fast-start files and unsupported layouts
// untouched. Never create a temporary copy of a conversation video on disk.
type Box = { start: number; end: number; type: string };

function* boxes(data: Buffer, start = 0, end = data.length): Generator<Box> {
  for (let n = 0; n < 4096 && start + 8 <= end; n++) {
    const size = data.readUInt32BE(start);
    if (size < 8 || start + size > end) return;
    yield { start, end: start + size, type: data.toString("latin1", start + 4, start + 8) };
    start += size;
  }
}

function relocate(data: Buffer, box: Box, path: string[], start: number, end: number): boolean {
  if (path.length) {
    for (const child of boxes(data, box.start + 8, box.end)) {
      if (child.type === path[0] && !relocate(data, child, path.slice(1), start, end)) return false;
    }
    return true;
  }
  for (const child of boxes(data, box.start + 8, box.end)) {
    if (child.type !== "stco" && child.type !== "co64") continue;
    const width = child.type === "stco" ? 4 : 8;
    if (child.start + 16 > child.end) return false;
    const count = data.readUInt32BE(child.start + 12);
    if (count > 131072 || child.start + 16 + width * count !== child.end) return false;
    for (let offset = child.start + 16; offset < child.end; offset += width) {
      const at = offset + width - 4;
      if (width === 8 && data.readUInt32BE(offset) !== 0) return false;
      const pos = data.readUInt32BE(at);
      if (pos >= start && pos < end) data.writeUInt32BE(pos + data.length, at);
    }
  }
  return true;
}

export function streamableMp4(bytes: Buffer) {
  let media: Box | undefined;
  for (const box of boxes(bytes)) {
    if (box.type === "moof") return bytes;
    if (box.type === "mdat") media ??= box;
    if (box.type !== "moov") continue;
    if (!media || box.end - box.start > 1024 * 1024) return bytes;
    const index = Buffer.from(bytes.subarray(box.start, box.end));
    const root = { start: 0, end: index.length, type: "moov" };
    if (!relocate(index, root, ["trak", "mdia", "minf", "stbl"], media.start, box.start)) return bytes;
    return Buffer.concat([
      bytes.subarray(0, media.start),
      index,
      bytes.subarray(media.start, box.start),
      bytes.subarray(box.end),
    ]);
  }
  return bytes;
}

// When a CDN honours ranges, the first MiB usually contains enough samples.
// Locate a small trailing index without downloading the rest of the media.
export function missingIndex(head: Buffer, total: number) {
  if (head.toString("latin1", 4, 8) !== "ftyp" || head.length >= total) return;
  let pos = 0;
  for (let n = 0; n < 64 && pos + 8 <= head.length; n++) {
    const size = head.readUInt32BE(pos);
    const type = head.toString("latin1", pos + 4, pos + 8);
    if (size < 8 || type === "moov" || type === "moof") return;
    const end = pos + size;
    if (type === "mdat") {
      if (end + 8 > total || total - end > 1024 * 1024) return;
      return { pos, end };
    }
    pos = end;
  }
}
