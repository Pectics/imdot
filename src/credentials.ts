import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { PublicError } from "./errors.js";

export function envPath(configFile: string) {
  return join(dirname(configFile), ".env");
}

export function readLocal(path: string): string | undefined {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw new Error();
    return readFileSync(path, "utf8");
  } catch {
    throw new PublicError("无法读取本地文件，请检查权限并使用普通文件 · " + path);
  }
}

// Stage private files next to their targets. Commit JSON last, rolling back earlier
// writes if a later target changed or could not be created.
export type Update = { path: string; before?: string; after: string };
function replace({ path, before, after }: Update) {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, after, { flag: "wx", mode: 0o600, flush: true });
    if (before === undefined) linkSync(temp, path);
    else {
      if (readLocal(path) !== before) throw new Error();
      renameSync(temp, path);
    }
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      /* already renamed or not created */
    }
  }
}

export function commit(updates: Update[]) {
  const written: Update[] = [];
  try {
    for (const update of updates) {
      replace(update);
      written.push(update);
    }
  } catch {
    for (const { path, before, after } of written.reverse()) {
      try {
        if (readLocal(path) !== after) continue;
        if (before === undefined) unlinkSync(path);
        else replace({ path, before: after, after: before });
      } catch {
        throw new PublicError("保存及回滚失败，请核对配置、.env 和授权缓存。");
      }
    }
    throw new PublicError("无法保存，文件已变化或不可写。请检查配置目录和文件权限。");
  }
}

// Use Node's .env grammar, including #, whitespace and literal backslashes.
function assignment(name: string, value: string) {
  if (!value || /[\r\n\0]/.test(value)) throw new PublicError("凭据必须是非空的单行文本。");
  for (const quote of ["'", '"', "`", ""]) {
    if (quote && value.includes(quote)) continue;
    const line = name + "=" + quote + value + quote;
    if (parseEnv(line)[name] === value) return line;
  }
  // A literal # combined with all three quote delimiters has no lossless
  // representation in Node's grammar. Mark only these lines for local decoding.
  return name + "=" + Buffer.from(value).toString("base64url") + " # imdot:base64url";
}

export function updateEnv(file: string, before: string | undefined, changes: Map<string, string>): Update {
  const original = before ?? "";
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  let after = original;
  const expected = parseEnv(original);
  for (const [name, value] of changes) {
    const line = assignment(name, value);
    // Only replace single-line assignments. Leave unrelated variables and comments intact.
    const re = new RegExp("^[ \\t]*(?:export[ \\t]+)?" + name + "[ \\t]*=[^\\r\\n]*", "gm");
    if (Object.hasOwn(expected, name)) {
      const matches = after.match(re);
      if (matches?.length !== 1 || parseEnv(matches[0]!)[name] !== expected[name])
        throw new PublicError(".env 中的 " + name + " 有重复或跨行定义，请先整理该项。");
      after = after.replace(re, () => line);
    } else {
      if (after && !after.endsWith("\n")) after += newline;
      after += line + newline;
    }
    expected[name] = parseEnv(line)[name];
  }
  const result = parseEnv(after);
  if (
    Object.keys(result).length !== Object.keys(expected).length ||
    Object.entries(expected).some(([key, value]) => result[key] !== value)
  )
    throw new PublicError("无法安全更新 .env，请检查引号和换行。");
  return { path: envPath(file), before, after };
}

export function localSettings(source: string) {
  const values = parseEnv(source);
  for (const match of source.matchAll(/^([A-Z_][A-Z0-9_]*)=([\w-]+) # imdot:base64url$/gm)) {
    const [, name, encoded] = match;
    if (name && encoded && values[name] === encoded)
      values[name] = Buffer.from(encoded, "base64url").toString("utf8");
  }
  return values;
}

// Look up only the requested setting. Never import a config directory's environment
// into process.env, and never read credentials from loadConfig / doctor --offline.
export function setting(file: string, name: string) {
  return process.env[name] ?? localSettings(readLocal(envPath(file)) ?? "")[name];
}
