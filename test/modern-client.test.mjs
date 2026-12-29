import assert from "node:assert/strict";
import { dirname } from "node:path";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { allReads, allWrites, toolName } from "../dist/snowluma/extended/index.js";
import manifest from "../package.json" with { type: "json" };
import { webhook } from "./notifications.mjs";
import { daemonReady, group, incoming, snowFixture, status } from "./snowluma.mjs";
import { cli, configFile, freePort, headers, httpFrontend, until } from "./support.mjs";
import { localTls } from "./tls.mjs";

const protocolVersion = "2026-07-28";

for (const transport of ["stdio", "http"]) {
  const label = transport === "http" ? "Streamable HTTP" : "stdio";
  test(`MCP ${protocolVersion} over ${label} discovers imdot, calls SnowLuma and manages events`, async (t) => {
    const snow = await snowFixture(t);
    const cert = localTls(t);
    const hook = await webhook(t, cert.tls);
    const port = transport === "http" ? await freePort() : undefined;
    const file = configFile(t, {
      version: 1,
      mcp: { transport, port },
      snowluma: { ...snow.config, reads: allReads, writes: allWrites },
    });
    await daemonReady(t, file, {
      NODE_OPTIONS: cert.client + " --import=" + new URL("./loopback-hook.mjs", import.meta.url).href,
    });
    if (port) await httpFrontend(t, file);

    const events = new EventsClientExtension({ webhook: { url: hook.url } });
    const client = new Client(
      { name: "imdot-modern-fixture", version: "1" },
      { versionNegotiation: { mode: { pin: protocolVersion } }, extensions: [events] },
    );
    t.after(() => client.close());
    const connection = port
      ? new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
          requestInit: { headers: { Authorization: headers.Authorization }, redirect: "error" },
        })
      : new StdioClientTransport({
          command: process.execPath,
          args: [cli, "mcp", "--config", file, "--transport", "stdio"],
          env: { HOME: dirname(file) },
          stderr: "pipe",
        });
    await client.connect(connection, { timeout: 5000 });
    assert.equal(client.getProtocolEra(), "modern");
    assert.equal(client.getNegotiatedProtocolVersion(), protocolVersion);
    assert.ok(client.getDiscoverResult()?.supportedVersions.includes(protocolVersion));
    assert.equal(client.getServerVersion()?.name, "imdot");
    assert.equal(client.getServerVersion()?.version, manifest.version);

    // The SDK probes stdio on a separate process. Discover again on the live connection.
    const discovery = await client.discover();
    assert.ok(discovery.supportedVersions.includes(protocolVersion));
    assert.deepEqual(discovery._meta?.["io.modelcontextprotocol/serverInfo"], client.getServerVersion());
    assert.ok(discovery.capabilities.tools);
    assert.ok(discovery.capabilities.extensions?.[events.id]);
    assert.equal(events.supported, true);

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [...allReads, ...allWrites].map(toolName).sort());
    const alias = "snowluma__ocr_image";
    assert.ok(tools.some((t) => t.name === alias && t.annotations?.readOnlyHint));
    snow.respond = ({ action, params }, reply) => {
      assert.equal(action, ".ocr_image");
      assert.deepEqual(params, { image: "fixture-image" });
      reply({ texts: [] });
    };
    const recognized = await client.callTool({ name: alias, arguments: { image: "fixture-image" } });
    assert.deepEqual(recognized.structuredContent?.data, { texts: [] });
    const name = "snowluma_get_status";
    assert.ok(tools.some((tool) => tool.name === name));
    const result = await client.callTool({ name, arguments: {} });
    assert.ok(!result.isError);
    assert.deepEqual(result.structuredContent, {
      status: "ok",
      retcode: 0,
      data: { online: true, good: true, time: 60 },
    });

    const eventName = "snowluma.group_message";
    const { events: descriptors } = await events.list();
    assert.ok(descriptors.find((event) => event.name === eventName)?.delivery.includes("webhook"));
    const subscription = await events.subscribe({
      name: eventName,
      arguments: { group_id: group },
      delivery: "webhook",
      // The SDK only sends maxAgeMs when resuming from a cursor.
      cursor: "synthetic-prior-event",
      maxAgeMs: 60_000,
    });
    try {
      assert.equal(subscription.deliveryMode, "webhook");
      assert.equal(subscription.cursor, null, "SnowLuma has no replay log");
      assert.equal(hook.challenges.length, 1);
      assert.equal((await status(t, file)).events.subscriptions, 1);
      snow.send({ ...incoming(-71, "modern webhook"), time: Math.floor(Date.now() / 1000) });
      await until(() => hook.events.length === 1, "SnowLuma webhook");

      // Pass the exact signed body and headers captured by the HTTPS fixture to the SDK.
      const { raw, headers } = hook.events[0];
      const receive = events.createWebhookHandler();
      const response = await receive(new Request(hook.url, { method: "POST", headers, body: raw }));
      assert.equal(response.status, 200);
      const { value } = await subscription[Symbol.asyncIterator]().next();
      assert.equal(value.name, eventName);
      assert.equal(value.data.group_id, group);
      assert.equal(value.data.message_id, -71);
    } finally {
      await subscription.cancel();
    }
    // cancel() is best effort, so check that events/unsubscribe reached the daemon.
    assert.equal((await status(t, file)).events.subscriptions, 0, "events/unsubscribe left a subscription");
  });
}
