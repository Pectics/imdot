import { closeSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Context } from "./config.js";
import { prepareDir } from "./ipc.js";

// Create the file with private permissions before SQLite opens it. The containing
// directory is owner-only and checked independently of the file's mode.
export function openPrivateDb(
  ctx: Context,
  name: "authorization.sqlite" | "writes.sqlite" | "notifications.sqlite" | "listen.sqlite",
  schema: string,
) {
  prepareDir(ctx);
  const path = join(ctx.dir, name);
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error();
  const db = new DatabaseSync(path, { timeout: 1000, enableForeignKeyConstraints: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;");
    db.exec(schema);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
