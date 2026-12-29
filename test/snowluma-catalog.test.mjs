import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { parseConfig } from "../dist/config.js";
import { snowLumaInventory } from "../dist/snowluma/inventory.js";
import {
  allReads as reads,
  allWrites as writes,
  scopeOf,
  toolName,
} from "../dist/snowluma/extended/index.js";
import { SnowLumaTools, toolCatalog } from "../dist/snowluma/tools.js";
import { child } from "./support.mjs";

const all = snowLumaInventory();
const settings = { url: "ws://127.0.0.1:1", selfId: 10001, events: false, writes, reads };
const config = (opts) => parseConfig({ version: 1, snowluma: { ...settings, ...opts } }).snowluma;

test("offline inventory partitions all 230 SDK names exactly once and identifies the local inbox", async (t) => {
  const result = await child(t, "catalog", "/does-not-exist.json", ["--snowluma"]).done;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(JSON.stringify(all)));
  assert.deepEqual(all.counts, { sdk: 230, mapped: 208, local: 1, reads: 95, writes: 114 });
  assert.deepEqual(all.local, ["list_pending_requests"]);
  const mapped = all.tools.map((t) => t.action).filter((n) => !all.local.includes(n));
  const names = [...mapped, ...all.excluded.flatMap((v) => v.actions)].sort();
  assert.equal(new Set(names).size, 230);
  assert.equal(names.length, 230);
  // SHA-256 of sorted action names joined with LF, without a trailing LF.
  // Extracted from @snowluma/sdk@2.4.2 dist/types/actions.d.ts, including aliases.
  assert.equal(
    createHash("sha256").update(names.join("\n")).digest("hex"),
    "a59ef7ce1350a274d5b47f30dc237a5429edbdee4b8dc9e21a905f5ff9c22f79",
  );
  for (const [alias, canonical] of Object.entries(all.aliases)) {
    assert.ok(names.includes(alias) && names.includes(canonical));
    assert.equal(mapped.includes(alias), mapped.includes(canonical));
  }
  for (const g of all.excluded) for (const name of g.alternatives ?? []) assert.ok(writes.includes(name));
  assert.equal((await child(t, "start", "/does-not-exist.json", ["--snowluma"]).done).code, 1);
});

test("every selectable grant is independent, has one callable name and a closed Draft 7 schema", async () => {
  const tools = toolCatalog(config({}));
  const names = tools.map((t) => t.name);
  assert.deepEqual([...names].sort(), [...reads, ...writes].map(toolName).sort());
  assert.equal(new Set(names).size, tools.length);
  const validator = new AjvJsonSchemaValidator();
  const routes = new SnowLumaTools(settings, async () => assert.fail("invalid calls must never dispatch"));
  for (const { action, access, name, annotations, inputSchema, outputSchema, title } of all.tools) {
    const reading = access === "read";
    assert.equal(reading, annotations.readOnlyHint, name);
    assert.match(name, /^[\w-]{1,64}$/);
    assert.match(title, /^QQ · .+/);
    assert.equal(inputSchema.type, "object");
    assert.equal(inputSchema.additionalProperties, false, name);
    assert.equal(!!inputSchema.properties.idempotency_key, !reading, name);
    for (const [key, property] of Object.entries(inputSchema.properties))
      assert.ok(property.description, name + "." + key);
    assert.equal(validator.getValidator(inputSchema)({ unknown: true }).valid, false, name);
    assert.equal(
      validator.getValidator(outputSchema)({ status: "ok", retcode: 0, data: null }).valid,
      true,
      name,
    );
    const single = config({ reads: reading ? [action] : [], writes: reading ? [] : [action] });
    assert.deepEqual(
      toolCatalog(single).map((t) => t.name),
      [name],
    );
    assert.throws(() => config(reading ? { writes: [action] } : { reads: [action] }));
    await assert.rejects(routes.call({ name, arguments: { unknown: true } }), { code: -32602 });
  }
  const limited = toolCatalog(config({ writeTargets: { users: [101], groups: [102] } }));
  assert.deepEqual(
    limited.map((t) => t.name),
    all.tools.filter((t) => scopeOf(t.action) !== "account").map((t) => t.name),
  );
  const plain = config({ reads: undefined, writes: [] });
  assert.deepEqual(
    toolCatalog(plain)
      .map((t) => t.name)
      .sort(),
    all.defaultReads.map(toolName).sort(),
  );
  assert.equal(all.defaultReads.length, 53);
});

test("no grant combination or spelling can expose excluded or arbitrary actions", async () => {
  const routes = new SnowLumaTools(settings, async () => assert.fail("forbidden actions must not dispatch"));
  for (const action of [
    ...all.excluded.flatMap((g) => g.actions),
    "raw",
    "invoke_action",
    "constructor",
    "__proto__",
  ]) {
    for (const field of ["reads", "writes"]) assert.throws(() => config({ [field]: [action] }));
    for (const name of new Set([toolName(action), "snowluma_" + action]))
      await assert.rejects(routes.call({ name, arguments: {} }), /未授权/);
  }
});

test("a missing source of approval IDs or file handles returns a specific error, without granting access", async () => {
  const setup = config({ reads: [], writes: ["set_friend_add_request", "upload_video_to_qun_album"] });
  const tools = new SnowLumaTools(setup, async () => assert.fail("no usable origin for this request"));
  await assert.rejects(
    tools.call({ name: "snowluma_set_friend_add_request", arguments: {} }),
    /list_pending_requests/,
  );
  await assert.rejects(
    tools.call({ name: "snowluma_upload_video_to_qun_album", arguments: {} }),
    /upload_file_stream/,
  );
  assert.equal(toolCatalog(setup).length, 2);
});

test("the packaged action guide covers each extension and all omitted SDK names exactly once in its index", () => {
  const guide = readFileSync("docs/snowluma-actions.md", "utf8").split("## 扩展权限索引")[1];
  const [sections, excluded] = guide.split("## 未注册项");
  const covered = [...sections.matchAll(/\x60([a-z_0-9.]+)\x60/g)].map((m) => m[1]);
  assert.deepEqual(
    covered.sort(),
    all.tools
      .filter((t) => t.category !== "基础工具")
      .map((t) => t.action)
      .sort(),
  );
  const omissions = excluded
    .split("\n")
    .filter((l) => l.startsWith("| "))
    .flatMap((l) => [...l.split("|")[1].matchAll(/\x60([a-z_0-9.]+)\x60/g)].map((m) => m[1]));
  assert.deepEqual(omissions.sort(), all.excluded.flatMap((g) => g.actions).sort());
  const sample = JSON.parse(readFileSync("examples/qq-requests.json", "utf8"));
  const qq = parseConfig(sample).snowluma;
  assert.equal(grantedSample(qq, "set_friend_add_request"), true);
  assert.equal(grantedSample(qq, "list_pending_requests"), true);
  assert.equal(grantedSample(qq, "send_msg"), false);
  assert.deepEqual(qq.writeTargets, { users: [30001], groups: [20001] });
  function grantedSample(config, name) {
    return toolCatalog(config).some((t) => t.name === toolName(name));
  }
});
