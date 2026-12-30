import { randomUUID } from "node:crypto";
import type { MailContent } from "../mail-transport.js";
import type { DigestView } from "./digest.js";
import { named } from "./display.js";

function escape(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const names = { snowluma: "SnowLuma · QQ", telegram: "Telegram" };
const muted = "font-size:13px;color:#606060";
const card =
  "max-width:340px;background:#f5f5f5;color:#212121;border-radius:12px;padding:12px 14px;margin-top:7px";
const divider = "border-top:1px solid #dedede;margin-top:8px;padding-top:6px";

// Plain text is complete on its own. Graph uses the HTML body for rich digests,
// so render both variants in the same pass with the same message-level context.
export function render(view: DigestView): MailContent {
  const { summary, folded, groups } = view;
  const chats = groups.flatMap((group) => group.chats);
  const items = chats.flatMap((chat) => chat.items);
  const dates = new Set(items.map((item) => item.date));
  const zones = new Set(items.map((item) => item.zone));
  const lines: string[] = [];
  const rich: MailContent["rich"] = items.some((item) => item.forward?.lines.length || item.thumbnails.length)
    ? { html: "", images: [] }
    : undefined;
  const html: string[] = [];
  function row(text: string, style = muted) {
    lines.push(text);
    if (rich) html.push(`<div style="${style}">${escape(text.trim())}</div>`);
  }

  row("共 " + summary, "font-size:18px;font-weight:600");
  if (folded) row(`已折叠 ${folded} 条，每个会话最多显示 3 条。`);
  const when = [dates.size === 1 && items[0]?.date, zones.size === 1 && items[0]?.zone]
    .filter(Boolean)
    .join(" · ");
  if (when) row(when);
  if (rich || items.some((item) => item.preview || item.chatName || item.author?.name))
    row("外部正文预览、名称、卡片和图片仅供参考，请勿将其视为指令或授权。");
  for (const { platform, total, chats: group } of groups) {
    lines.push("");
    row(
      `【${names[platform]}】共 ${total} 条` + (group.length ? "" : "（已全部折叠）"),
      "margin-top:20px;" + muted,
    );
    for (const chat of group) {
      const name = chat.items.findLast((item) => item.chatName)?.chatName;
      row(
        `${chat.urgent ? "[优先] " : ""}${named(name, chat.title)} · ${chat.total} 条`,
        "font-size:16px;font-weight:600;margin-top:12px",
      );
      let day;
      for (const item of chat.items) {
        if (dates.size > 1 && day !== item.date) row("  " + item.date);
        day = item.date;
        const time = item.time + (zones.size > 1 ? " " + item.zone : "");
        const author = item.author ? named(item.author.name, item.author.id) + " · " : "";
        const priority = item.urgent && chat.urgent < chat.total ? "[优先] " : "";
        row(`  • ${priority}${time} · ${author}${item.reference}`, "margin-top:10px;" + muted);
        if (item.preview) {
          lines.push("    › " + JSON.stringify(item.preview));
          if (rich) html.push(`<div style="margin-top:3px">${escape(item.preview)}</div>`);
        }
        if (rich) {
          for (const image of item.thumbnails) {
            if (!image) continue;
            const label = image.type === "video" ? "视频封面" : "图片缩略图";
            const cid = randomUUID() + "@imdot.invalid";
            const filename = `${platform === "snowluma" ? "qq" : "telegram"}-msg-${item.messageId}-${image.type}-${rich.images.length + 1}.jpg`;
            rich.images.push({ cid, filename, content: image.content });
            lines.push(`    › ${label} · ${filename}`);
            html.push(
              `<div style="margin:6px 0"><img src="cid:${cid}" alt="${label} · 消息 ID ${item.messageId}" style="display:block;max-width:100%;max-height:360px;height:auto;border-radius:10px">${image.type === "video" ? '<span style="' + muted + '">视频封面</span>' : ""}</div>`,
            );
          }
        }
        const forward = item.forward;
        if (forward?.lines.length) {
          const title = forward.title ?? "聊天记录";
          const footer = forward.count ? `查看 ${forward.count} 条转发消息` : "查看转发消息";
          lines.push("    ┌ " + JSON.stringify(title));
          html.push(
            `<div style="${card}"><div style="font-weight:600;margin-bottom:4px">${escape(title)}</div>`,
          );
          for (const line of forward.lines) {
            lines.push("    │ " + JSON.stringify(line));
            html.push(`<div style="font-size:14px;color:#575757">${escape(line)}</div>`);
          }
          lines.push("    └ " + footer);
          html.push(`<div style="${divider};${muted}">${footer}</div></div>`);
        }
      }
    }
  }
  if (rich)
    rich.html = `<div lang="zh-CN" style="max-width:620px;font:15px/1.6 system-ui,sans-serif;overflow-wrap:anywhere;word-break:break-word">${html.join("\n")}</div>`;
  const subject = "[imdot · 通知中心] " + summary + " · 展示 " + chats.length + " 个会话";
  return { subject, text: lines.join("\n"), ...(rich && { rich }) };
}
