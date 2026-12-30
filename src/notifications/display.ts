const segmenter = new Intl.Segmenter();

// Copy the bounded prefix so a short excerpt cannot retain a complete packet.
export function line(value: string, limit: number) {
  return Buffer.from(value.slice(0, limit))
    .toString()
    .replace(/[\p{Cc}\p{Bidi_Control}\u200b\u2060\s]+/gu, " ")
    .trim();
}

export function excerpt(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return;
  const text = line(value, 512);
  if (!text) return;
  let length = 0;
  for (const { index } of segmenter.segment(text)) {
    if (length++ === limit) return text.slice(0, index) + "…";
  }
  return value.length > 512 ? text + "…" : text;
}

export function named(name: string | undefined, id: string) {
  return name ? JSON.stringify(name) + "（" + id + "）" : id;
}

export const defaultTimeZone = "Asia/Shanghai";

export function digestTime(timeZone = defaultTimeZone) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  });
  return (timestamp: string) => {
    const ms = Date.parse(timestamp);
    if (!Number.isFinite(ms)) return { date: "", zone: "", time: "时间未知" };
    const parts = Object.fromEntries(formatter.formatToParts(ms).map(({ type, value }) => [type, value]));
    const date = `${parts.year}-${parts.month}-${parts.day}`;
    const time = `${parts.hour}:${parts.minute}:${parts.second}`;
    const zone = parts.timeZoneName!.replace("GMT", "UTC");
    return { date, time, zone };
  };
}
