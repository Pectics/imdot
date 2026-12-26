import { checkbox, confirm, input, password, select } from "@inquirer/prompts";
import { createInterface } from "node:readline";
import { z } from "zod";
import { PublicError } from "./errors.js";

const cancelled = () => new PublicError("已取消，当前修改未保存。");
type Choice<T> = { value: T; name: string; description?: string; disabled?: string };

// Terminals get Inquirer's raw-mode controls. Scripts and integration tests can
// still supply one line per answer without readline echoing any credentials.
export class Questions {
  readonly interactive = !!process.stdin.isTTY;
  private readonly reader = this.interactive ? undefined : createInterface({ input: process.stdin });
  private readonly lines = this.reader?.[Symbol.asyncIterator]();

  close() {
    this.reader?.close();
  }

  private async line(message: string, hidden = false) {
    process.stdout.write(message + " › ");
    const next = await this.lines!.next();
    if (next.done || (!hidden && next.value.trim() === ":q")) throw cancelled();
    return hidden ? next.value : next.value.trim();
  }

  async ask<T>(message: string, schema: z.ZodType<T>, hint: string, fallback?: string): Promise<T> {
    const label = message + (fallback === "" ? "（可留空）" : "");
    const validate = (v: string) =>
      v.trim() === "?" ? hint : schema.safeParse(v.trim()).success || "格式不正确。" + hint;
    if (this.interactive) {
      const value = await input({
        message: label,
        default: fallback || undefined,
        validate: (v) => v.trim() === ":q" || validate(v),
        theme: { validationFailureMode: "clear" },
      });
      if (value.trim() === ":q") throw cancelled();
      return schema.parse(value.trim());
    }
    for (;;) {
      const value = (await this.line(label + (fallback ? " [" + fallback + "]" : ""))) || fallback || "";
      const valid = validate(value);
      if (valid === true) return schema.parse(value);
      console.log(valid);
    }
  }

  async credential(message: string, validate: (v: string) => true | string) {
    if (this.interactive) return password({ message, mask: "•", toggleMask: false, validate });
    for (;;) {
      const value = await this.line(message, true);
      const valid = validate(value);
      if (valid === true) return value;
      console.log(valid);
    }
  }

  async yes(message: string, initial = false) {
    if (this.interactive)
      return confirm({
        message,
        default: initial,
        transformer: (value) => (value ? "是" : "否"),
        theme: { keywords: { error: () => "请输入 y 或 n。" } },
      });
    const answer = await this.ask(message, z.enum(["y", "n"]), "输入 y 或 n。", initial ? "y" : "n");
    return answer === "y";
  }

  async choose<const T extends string>(
    message: string,
    choices: Choice<T>[],
    initial?: NoInfer<T>,
  ): Promise<T> {
    const fallback = initial ?? choices.find((c) => !c.disabled)!.value;
    if (this.interactive)
      return select<T>({
        message,
        choices,
        default: fallback,
        theme: {
          style: { keysHelpTip: () => "↑↓ 选择 · 回车确认" },
          i18n: { disabledError: "此选项暂未开放。" },
        },
      });
    const menu = choices
      .map((c, i) => i + 1 + " " + c.name + (c.disabled ? "（" + c.disabled + "）" : ""))
      .join("  ");
    for (;;) {
      const value = (await this.line(message + "  " + menu)) || fallback;
      if (value === "?") {
        console.log(choices.map((c) => c.description ?? c.name).join("\n"));
        continue;
      }
      const item = choices.find((c) => c.value === value) ?? choices[Number(value) - 1];
      if (item && !item.disabled) return item.value;
      console.log(item?.disabled ?? "请选择有效选项。");
    }
  }

  async multi<T extends string>(message: string, choices: Choice<T>[], initial: T[]) {
    if (this.interactive)
      return checkbox<T>({
        message,
        choices: choices.map((c) => ({ ...c, checked: initial.includes(c.value) })),
        theme: { style: { keysHelpTip: () => "空格切换 · 回车确认 · 不选即只读" } },
      });
    const fallback = choices.flatMap((c, i) => (initial.includes(c.value) ? [i + 1] : [])).join(",") || "0";
    const value = await this.ask(
      message + " " + choices.map((c, i) => i + 1 + " " + c.name).join("  "),
      z.string().regex(/^(0|[1-4](?:,[1-4])*)$/),
      "用逗号分隔编号，0 只读。",
      fallback,
    );
    return choices.filter((_, i) => value.split(",").includes(String(i + 1))).map((c) => c.value);
  }
}
