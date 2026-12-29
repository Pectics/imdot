import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, statSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { child, configFile } from "./support.mjs";

test("private plugin archive is reproducible, includes only public OAuth metadata, and never overwrites", async (t) => {
  const config = JSON.parse(readFileSync("examples/chatgpt.json", "utf8"));
  const file = configFile(t, config);
  const dir = dirname(file);
  const origin = config.mcp.publicOrigin;
  const target = join(dir, "output.zip");
  writeFileSync(join(dir, ".env"), "IMDOT_SNOWLUMA_TOKEN=PRIVATE_EXAMPLE");
  const run = (output) => child(t, "plugin", file, ["--output", output]).done;
  const result = await run(target);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  const bytes = readFileSync(target);
  assert.ok(result.stdout.includes(createHash("sha256").update(bytes).digest("hex")));
  const members = unzipSync(bytes);
  assert.deepEqual(Object.keys(members).sort(), [".codex-plugin/plugin.json", ".mcp.json"]);
  const docs = Object.fromEntries(
    Object.entries(members).map(([path, data]) => [path, JSON.parse(strFromU8(data))]),
  );
  const manifest = docs[".codex-plugin/plugin.json"];
  assert.equal(manifest.name, "imdot");
  assert.equal(manifest.version, JSON.parse(readFileSync("package.json", "utf8")).version);
  const mcp = docs[manifest.mcpServers.slice(2)].mcpServers.imdot;
  assert.equal(mcp.url, origin + "/mcp");
  assert.deepEqual(mcp.extensions["com.openai"].auth, {
    type: "oauth",
    client: { mode: "cimd" },
    authorizationUrl: origin + "/oauth/authorize",
    tokenUrl: origin + "/oauth/token",
    resource: origin + "/mcp",
    baseScopes: ["imdot", "offline_access"],
  });
  for (const hidden of [
    "PRIVATE_EXAMPLE",
    "owner@example.invalid",
    config.snowluma.url,
    "10001",
    String(config.telegram.botId),
    "IMDOT_MCP_TOKEN",
    dir,
  ])
    assert.ok(!JSON.stringify(docs).includes(hidden));
  assert.equal((await run(target)).code, 1);
  const second = join(dir, "copy.zip");
  assert.equal((await run(second)).code, 0);
  assert.deepEqual(readFileSync(target), bytes);
  assert.deepEqual(readFileSync(second), bytes);
  assert.equal(existsSync(join(dir, ".imdot")), false);
});

test("plugin export refuses a local token service and invalid flag combinations", async (t) => {
  const file = configFile(t, { version: 1, mcp: { transport: "http" } });
  const output = join(dirname(file), "private.zip");
  for (const cmd of ["plugin", "start", "catalog"]) {
    const result = await child(t, cmd, file, ["--output", output]).done;
    assert.equal(result.code, 1);
    assert.equal(existsSync(output), false);
  }
});

test("plugin client mode selects public metadata without changing or exposing the backup", async (t) => {
  const publicOrigin = "https://dot.example.invalid";
  const file = configFile(t, { version: 1, mcp: { transport: "http", publicOrigin } });
  const dir = dirname(file);
  const path = join(dir, ".imdot", "chatgpt-client.json");
  const exportZip = async (name, mode, error) => {
    const output = join(dir, name + ".zip");
    const args = ["-o", output];
    if (mode !== undefined) args.push("--client-mode", mode);
    const result = await child(t, "plugin", file, args).done;
    if (error) {
      assert.equal(result.code, 1);
      assert.match(result.stderr, error);
      assert.equal(existsSync(output), false);
      return;
    }
    assert.equal(result.code, 0, result.stderr);
    const members = unzipSync(readFileSync(output));
    const mcp = JSON.parse(strFromU8(members[".mcp.json"])).mcpServers.imdot;
    const client = mcp.extensions["com.openai"].auth.client;
    assert.ok(result.stdout.includes(client.mode));
    const docs = Object.values(members).map((data) => strFromU8(data));
    return { client, text: result.stdout + result.stderr + docs.join("") };
  };

  await exportZip("missing", "provided", /oauth-client/);
  await exportZip("invalid", "unknown", /--client-mode/);
  assert.deepEqual((await exportZip("empty", "auto")).client, { mode: "cimd" });
  const provision = await child(t, "oauth-client", file).done;
  assert.equal(provision.code, 0, provision.stderr);
  const raw = readFileSync(path, "utf8");
  const backup = JSON.parse(raw);
  for (const mode of [undefined, "auto", "provided", "cimd"]) {
    const { client, text } = await exportZip(mode ?? "default", mode);
    assert.ok(!text.includes(backup.client_secret));
    if (mode === "cimd") {
      assert.deepEqual(client, { mode: "cimd" });
      assert.ok(!text.includes(backup.client_id));
    } else {
      assert.deepEqual(client, {
        mode: "provided",
        clientId: backup.client_id,
        tokenEndpointAuthMethod: "client_secret_basic",
      });
    }
    assert.equal(readFileSync(path, "utf8"), raw);
  }

  writeFileSync(path, JSON.stringify({ ...backup, resource: "https://other.example.invalid/mcp" }));
  await exportZip("mismatch", "provided", /oauth-client/);
  assert.deepEqual((await exportZip("fallback", "auto")).client, { mode: "cimd" });
  writeFileSync(path, "invalid JSON");
  assert.deepEqual((await exportZip("ignored", "cimd")).client, { mode: "cimd" });
  await exportZip("corrupt", "auto", /chatgpt-client\.json/);
});
