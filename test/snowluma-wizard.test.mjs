import test from "node:test";
import assert from "node:assert/strict";
import { qqChoices } from "../dist/wizard-qq.js";
import { allWrites, allWriteNames, grantHints, sectionOf } from "../dist/snowluma/extended/index.js";
import { child, configFile } from "./support.mjs";

const choices = allWrites.map((value, i) => ({ value, name: allWriteNames[i] }));
test("editing one permission group preserves other choices and never selects a whole category", async () => {
  const groups = [sectionOf("set_group_card"), sectionOf("delete_friend"), "done"];
  const current = ["send_private_msg", "set_group_ban"];
  const selected = await qqChoices(
    {
      interactive: true,
      async choose(_, options) {
        assert.equal(options.length, 9);
        return groups.shift();
      },
      async multi(section, items, initial) {
        assert.ok(items.every((v) => sectionOf(v.value) === section));
        assert.ok(initial.includes("send_private_msg"));
        if (section === sectionOf("set_group_card")) return ["set_group_card"];
        assert.match(items.find((v) => v.value === "set_qq_avatar").name, /账号级/);
        return ["delete_friend"];
      },
    },
    "选择",
    choices,
    current,
  );
  assert.deepEqual(selected, ["send_private_msg", "delete_friend", "set_group_card"]);
  assert.deepEqual(current, ["send_private_msg", "set_group_ban"]);
});
test("noninteractive access selection keeps the original action order", async () => {
  const initial = ["send_group_msg"];
  const selected = await qqChoices(
    {
      interactive: false,
      multi: async (_, items, current) => {
        assert.deepEqual(
          items.slice(0, 4).map((c) => c.value),
          ["send_group_msg", "send_private_msg", "set_msg_emoji_like", "delete_msg"],
        );
        return current;
      },
    },
    "权限",
    choices,
    initial,
  );
  assert.deepEqual(selected, initial);
});
test("offline doctor explains missing approval sources and hidden account grants", async (t) => {
  const snowluma = {
    url: "ws://127.0.0.1:1",
    selfId: 101,
    events: false,
    reads: [],
    writes: ["set_qq_profile", "set_friend_add_request"],
    writeTargets: { users: [102] },
  };
  const file = configFile(t, { version: 1, snowluma });
  const info = await child(t, "doctor", file, ["--offline"]).done;
  assert.equal(info.code, 0, info.stderr);
  assert.match(info.stdout, /已隐藏 1 项账号级/);
  assert.match(info.stdout, /set_friend_add_request.*list_pending_requests/);
  assert.deepEqual(
    grantHints({ ...snowluma, reads: ["list_pending_requests"], writeTargets: undefined }),
    [],
  );
});

test("pairing reports only the effective QQ grants and names the default read count", async (t) => {
  const file = configFile(t, {
    version: 1,
    mcp: { transport: "http", publicOrigin: "https://example.invalid" },
    snowluma: {
      url: "ws://127.0.0.1:1",
      selfId: 101,
      events: false,
      writes: ["set_qq_profile", "set_group_name"],
      writeTargets: { groups: [4001] },
    },
  });
  const result = await child(t, "pair", file).done;
  assert.equal(result.code, 0, result.stderr);
  const summary = result.stdout.split("\n").find((line) => line.startsWith("SnowLuma"));
  assert.equal(summary, "SnowLuma · 读取 53 项，允许写入 set_group_name");
});
