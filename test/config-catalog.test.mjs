import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { child } from "./support.mjs";
import { parseConfig } from "../dist/config.js";
import { catalog } from "../dist/catalog.js";
import { reads, writes } from "../dist/snowluma/actions.js";
import { telegramReads, telegramWrites } from "../dist/telegram/config.js";

test("schema needs no config or credentials and validates the shipped v1 configurations", async (t) => {
  const result = await child(t, "schema", "/does-not-exist.json").done;
  assert.equal(result.code, 0, result.stderr);
  const schema = JSON.parse(result.stdout);
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  for (const path of readdirSync("examples").filter(
    (name) => name.endsWith(".json") && !name.endsWith("-event.json"),
  )) {
    const data = JSON.parse(readFileSync("examples/" + path, "utf8"));
    data.$schema = "./imdot.schema.json";
    assert.ok(validate(data).valid, path);
    assert.doesNotThrow(() => parseConfig(data));
  }
  assert.equal(validate({ version: 1, unknown: true }).valid, false);
  assert.equal(validate({ version: 1, telegram: { botId: 70001, writes: ["getMe"] } }).valid, false);
});

test("all declared permissions resolve to native tool names and valid input and output schemas", () => {
  const config = parseConfig({
    version: 1,
    telegram: { botId: 70001, polling: true, events: true, writes: telegramWrites },
    snowluma: { url: "ws://127.0.0.1:1", selfId: 10001, writes },
  });
  const { tools, events } = catalog(config, true);
  const validate = new AjvJsonSchemaValidator();
  const names = [
    ...[...reads, ...writes].map((action) => "snowluma_" + action),
    ...[...telegramReads, ...telegramWrites].map((method) => "telegram_" + method),
  ];
  assert.deepEqual(tools.map((tool) => tool.name).sort(), names.sort());
  for (const tool of tools) {
    validate.getValidator(tool.inputSchema);
    const correct = tool.name.startsWith("telegram_")
      ? { ok: true, result: true }
      : { status: "ok", retcode: 0, data: null };
    assert.ok(validate.getValidator(tool.outputSchema)(correct).valid, tool.name);
    assert.equal(validate.getValidator(tool.outputSchema)({}).valid, false);
  }
  for (const event of events) {
    assert.ok(validate.getValidator(event.inputSchema)({}).valid, event.name);
    assert.equal(validate.getValidator(event.payloadSchema)({}).valid, false);
  }
});

test("a nested config mistake reports the actual field without echoing user-provided data", () => {
  const config = {
    version: 1,
    telegram: { botId: 77, polling: true },
    mandatory: {
      rules: [{ telegram: "message", chat_id: "SECRET_ID" }],
      email: {
        provider: "gmail",
        clientId: "SECRET_CLIENT",
        owner: "private@example.invalid",
        dot: "dot@example.invalid",
      },
    },
  };
  assert.throws(
    () => parseConfig(config),
    (error) => {
      assert.match(error.message, /mandatory.rules.0.chat_id/);
      assert.match(error.message, /mandatory.email.clientId/);
      assert.doesNotMatch(error.message, /SECRET|@example/);
      return true;
    },
  );
});
