import { excerpt } from "../notifications/display.js";
import { resourceId } from "./payloads.js";

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}

function json(value: unknown) {
  if (typeof value !== "string") return fields(value);
  if (value.length > 65536) return {};
  try {
    return fields(JSON.parse(value));
  } catch {
    return {};
  }
}

// Observe top-level native segments only. Never parse a text segment as markup.
// In CQ form split fields before unescaping them, exactly once.
function unescapeCQ(value: string) {
  return value.replaceAll("&#91;", "[").replaceAll("&#93;", "]").replaceAll("&amp;", "&");
}

export function* segments(message: unknown): Generator<{ type: string; data: Fields }> {
  if (Array.isArray(message)) {
    for (const part of message.slice(0, 128)) {
      const { type, data } = fields(part);
      if (typeof type === "string") yield { type, data: fields(data) };
    }
    return;
  }
  if (typeof message !== "string" || message.length > 131072) return;
  let start = 0;
  let n = 0;
  for (const m of message.matchAll(/\[CQ:([a-zA-Z_0-9]+)((?:,[^\[\]]*)?)\]/g)) {
    if (++n > 128) return;
    if (m.index > start) yield { type: "text", data: { text: unescapeCQ(message.slice(start, m.index)) } };
    const data: Fields = Object.create(null);
    for (const field of m[2]!.split(",", 65)) {
      const i = field.indexOf("=");
      if (i > 0) data[field.slice(0, i)] = unescapeCQ(field.slice(i + 1).replaceAll("&#44;", ","));
    }
    yield { type: m[1]!, data };
    start = m.index + m[0].length;
  }
  if (start < message.length) yield { type: "text", data: { text: unescapeCQ(message.slice(start)) } };
}

export type ForwardPreview = { title?: string; lines: string[]; count?: number; id?: string };

const labels = new Map(
  Object.entries({
    image: "图片",
    video: "视频",
    record: "语音",
    file: "文件",
    face: "表情",
    forward: "聊天记录",
    xml: "卡片",
    share: "分享",
    music: "音乐",
    location: "位置",
    contact: "名片",
  }),
);

function cardLabel(value: unknown) {
  const card = json(value);
  const meta = fields(card.meta);
  const detail = fields(meta.detail_1 ?? meta.news ?? meta.detail);
  const title = excerpt(detail.desc, 24) ?? excerpt(detail.title, 24) ?? excerpt(card.prompt, 24);
  if (card.app === "com.tencent.multimsg") return "[聊天记录]";
  if (typeof card.app === "string" && card.app.startsWith("com.tencent.miniapp"))
    return "[QQ小程序]" + (title ?? "");
  return title ?? "[卡片]";
}

function nodeText(content: unknown) {
  let result = "";
  for (const { type, data } of segments(content)) {
    if (type === "text" && typeof data.text === "string") result += data.text.slice(0, 512);
    else if (type === "json") result += cardLabel(data.data);
    else if (type === "at")
      result += "@" + (excerpt(data.name, 12) ?? (data.qq === "all" ? "全体成员" : "成员"));
    else if (labels.has(type)) result += "[" + labels.get(type) + "]";
    if (result.length >= 512) break;
  }
  return excerpt(result, 28);
}

// Forwarded authors and node IDs are assertions inside a card, never routing
// targets. Do not read nested forwards, hidden quote bodies or media addresses.
export function forwardNodes(nodes: unknown): ForwardPreview | undefined {
  if (!Array.isArray(nodes) || !nodes.length) return;
  const names = new Set<string>();
  const lines: string[] = [];
  for (const raw of nodes.slice(0, 4)) {
    const outer = fields(raw);
    const node = outer.type === "node" ? fields(outer.data) : outer;
    const sender = fields(node.sender);
    const name =
      excerpt(sender.card, 16) ??
      excerpt(sender.nickname, 16) ??
      excerpt(node.nickname, 16) ??
      excerpt(node.name, 16);
    const text = nodeText(node.message ?? node.content);
    if (name) names.add(name);
    if (name || text) lines.push((name ?? "QQ 用户") + "： " + (text ?? "[消息]"));
  }
  if (!lines.length) return;
  const title = names.size ? [...names].join("和") + "的聊天记录" : "聊天记录";
  return { title: excerpt(title, 40), lines, count: nodes.length };
}

function countOf(value: unknown) {
  if (typeof value === "string" && /^\d{1,7}$/.test(value)) value = Number(value);
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 9999999
    ? value
    : undefined;
}

export function forwardPreview(message: unknown): ForwardPreview | undefined {
  for (const { type, data } of segments(message)) {
    if (type !== "forward" && type !== "json") continue;
    let detail = data;
    let count;
    if (type === "json") {
      const card = json(data.data);
      if (card.app !== "com.tencent.multimsg") continue;
      detail = fields(fields(card.meta).detail);
      count = countOf(json(card.extra).tsum);
    }
    const title = excerpt(detail.source, 40) ?? excerpt(detail.title, 40);
    const summary = excerpt(detail.summary, 40);
    count ??= countOf(detail.count) ?? countOf(summary?.match(/(\d{1,7})\s*条/)?.[1]);
    const lines = Array.isArray(detail.news)
      ? detail.news.slice(0, 4).flatMap((item) => {
          const text = excerpt(typeof item === "string" ? item : fields(item).text, 44);
          return text ? [text] : [];
        })
      : [];
    if (lines.length) return { title, lines, count };
    const embedded = forwardNodes(detail.messages ?? detail.content);
    if (embedded) return { ...embedded, title: title ?? embedded.title, count: count ?? embedded.count };
    // Never originate a lookup from an arbitrary JSON card.
    if (type === "forward") {
      const id = resourceId.safeParse(detail.id ?? detail.res_id ?? detail.forward_id).data;
      if (id) return { title, count, lines, id: Buffer.from(id).toString() };
    }
    if (title || count) return { title, count, lines };
  }
}
