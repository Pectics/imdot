import { z } from "zod";
import type { Config, NotificationPlatform } from "../config.js";

export type OwnerRules = NonNullable<Config["mandatory"]>["rules"];
export type Coverage = "none" | "conditional" | "always";
export const duration = z
  .int32()
  .positive()
  .nullable()
  .optional()
  .describe("静音秒数，省略为 24 小时，null 为永久。normal 不传此项");

// Each adapter owns its target shape and valid modes. Changing the duration of
// normal is meaningless: removing an override always restores inheritance.
export function channel<const P extends NotificationPlatform, T extends z.ZodObject>(
  platform: P,
  target: T,
  modes: readonly ["muted", ...Exclude<Mode, "normal">[]],
) {
  const address = z.strictObject({ platform: z.literal(platform), target });
  return {
    address,
    restore: address.extend({ mode: z.literal("normal") }),
    change: address.extend({ mode: z.enum(modes), duration }),
  };
}

export type Mode = "normal" | "mentions_only" | "muted";
