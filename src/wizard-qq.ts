import type { Questions } from "./prompts.js";
import { scopeOf, sectionOf } from "./snowluma/extended/index.js";

type Choice<T> = { name: string; value: T };
// Keep the noninteractive prompt and existing numeric indices stable. In a
// terminal only one group is edited at a time, with no implicit group grants.
export async function qqChoices<T extends string>(
  q: Questions,
  message: string,
  choices: Choice<T>[],
  initial: T[],
) {
  if (!q.interactive) return q.multi(message, choices, initial);
  const selected = new Set(initial);
  const groups = Map.groupBy(choices, (c) => sectionOf(c.value));
  for (;;) {
    const section = await q.choose(message + " · 已选 " + selected.size + " 项", [
      { value: "done", name: "完成选择" },
      ...Array.from(groups, ([value, items]) => ({
        value,
        name: value + " · " + items.filter((c) => selected.has(c.value)).length + "/" + items.length,
      })),
    ]);
    if (section === "done") return choices.filter((c) => selected.has(c.value)).map((c) => c.value);
    const items = groups.get(section)!;
    const changed = await q.multi(
      section,
      items.map((c) =>
        scopeOf(c.value) === "account"
          ? { ...c, name: c.name + "（账号级）", description: "配置会话白名单后不可用。" }
          : c,
      ),
      [...selected],
    );
    for (const { value } of items) selected.delete(value);
    for (const value of changed) selected.add(value);
  }
}
