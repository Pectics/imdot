import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import tls from "node:tls";
import { loadConfig } from "../dist/config.js";
import { MandatoryEmail, outgoingMail } from "../dist/email.js";
import { configFile, until } from "./support.mjs";
import { localTls } from "./tls.mjs";

const dot = "dot@example.invalid";
const owner = "owner@example.invalid";

// Each transaction can have different RCPT replies and a different final DATA
// reply. Closing after the terminating dot simulates a lost acknowledgment.
async function smtp(t, replies) {
  const { tls: cert } = localTls(t);
  const logs = [];
  t.mock.method(process.stderr, "write", (line) => !!logs.push(line));
  const transactions = [];
  const sockets = new Set();
  let connections = 0;
  const server = tls
    .createServer(cert, (socket) => {
      connections++;
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => sockets.delete(socket));
      const say = (line) => socket.write(line + "\r\n");
      const lines = createInterface({ input: socket, crlfDelay: Infinity });
      let transaction;
      let plan;
      let data = false;
      say("220 imdot.test");
      lines.on("line", (line) => {
        if (data) {
          if (line !== ".") return;
          data = false;
          transaction.complete = true;
          if (plan.end === "lost") socket.destroy();
          else if (plan.end !== "hold") say((plan.end ?? 250) + " private-data");
        } else if (line.startsWith("EHLO ")) say("250-imdot.test\r\n250 AUTH PLAIN");
        else if (line.startsWith("AUTH PLAIN ")) say("235 OK");
        else if (line.startsWith("MAIL FROM:")) {
          plan = replies[transactions.length] ?? {};
          transaction = { recipients: [], complete: false };
          transactions.push(transaction);
          say("250 OK");
        } else if (line.startsWith("RCPT TO:")) {
          const address = line.includes(dot) ? dot : owner;
          transaction.recipients.push(address);
          say((plan[address] ?? 250) + " private-address " + address);
        } else if (line === "DATA") {
          data = true;
          say("354 send body");
        } else if (line === "QUIT") socket.end("221 bye\r\n");
        else if (line === "RSET" || line === "NOOP") say("250 OK");
        else say("500 unexpected command");
      });
    })
    .listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const port = server.address().port;
  const connect = tls.connect;
  t.mock.method(tls, "connect", (options, ...args) => {
    assert.equal(options.host, "127.0.0.1");
    assert.equal(options.port, port);
    return connect({ ...options, ca: cert.cert }, ...args);
  });
  const file = configFile(t, {
    version: 1,
    snowluma: { url: "ws://localhost:1234", selfId: 1 },
    mandatory: {
      rules: [{ message_type: "private" }],
      email: {
        host: "127.0.0.1",
        port,
        tls: "implicit",
        sentCopy: "bcc-owner",
        passwordEnv: "IMDOT_TEST_LOCAL_SMTP_PASSWORD",
        owner,
        dot,
      },
    },
  });
  writeFileSync(join(dirname(file), ".env"), "IMDOT_TEST_LOCAL_SMTP_PASSWORD=private-password");
  const ctx = loadConfig(file);
  const channel = new MandatoryEmail(ctx, ctx.config.mandatory);
  t.after(() => channel.close());
  const send = () =>
    channel.enqueue(
      outgoingMail(ctx.config.mandatory.email, {
        subject: "private-subject",
        text: "private-text",
      }),
    );
  return { channel, send, transactions, sockets, logs, connections: () => connections };
}

test("SMTP rotates pooled connections without losing queued work or carrying a refusal forward", async (t) => {
  const state = await smtp(t, [{ end: 550 }]);
  const { channel, send, transactions } = state;
  send();
  await until(() => !channel.status.pending, "initial refusal");
  assert.equal(channel.status.rejected, 1);
  for (let i = 0; i < 120; i++) assert.equal(send(), true);
  await channel.drain(10000);
  assert.equal(transactions.length, 121);
  assert.ok(state.connections() >= 3, "connections must rotate after 50 messages");
  assert.equal(channel.status.accepted, 120);
  assert.equal(channel.status.failed, 1);
  assert.equal(channel.status.pending, 0);
  assert.equal(channel.status.retries, 0);
  assert.ok(channel.status.lastAcceptedAt >= channel.status.lastProblemAt);
  channel.close();
  await until(() => !state.sockets.size, "pool release");
});

test("an explicit 451 after DATA may retry, a lost final acknowledgment must not", async (t) => {
  const { channel, send, transactions, logs } = await smtp(t, [{ end: 451 }, {}, { end: "lost" }]);
  send();
  await until(() => channel.status.waiting === 1, "SMTP backoff");
  await until(() => channel.status.accepted === 1, "SMTP second attempt");
  send();
  await channel.drain(5000);
  assert.equal(transactions.length, 3);
  assert.ok(transactions.every((row) => row.complete));
  assert.equal(channel.status.attempts, 2);
  assert.equal(channel.status.retries, 1);
  assert.equal(channel.status.unknown, 1);
  assert.equal(channel.status.failed, 1);
  assert.equal(channel.status.accepted, 1);
  assert.match(channel.status.problem, /结果未知/);
  assert.doesNotMatch(JSON.stringify([logs, channel.status]), /private-|example\.invalid/);
});

test("a deferred Dot recipient can retry alone after Bcc was accepted", async (t) => {
  const { channel, send, transactions } = await smtp(t, [{ [dot]: 450 }, {}]);
  send();
  await channel.drain(5000);
  assert.deepEqual(transactions, [
    { recipients: [dot, owner], complete: true },
    { recipients: [dot], complete: true },
  ]);
  assert.equal(channel.status.accepted, 1);
  assert.equal(channel.status.retries, 1);
  assert.equal(channel.status.copyFailures, 0);
  assert.equal(channel.status.failed, 0);
});

test("per-recipient refusals govern retries, a failed copy cannot trigger another Dot submission", async (t) => {
  const { channel, send, transactions, logs } = await smtp(t, [
    { [dot]: 550, [owner]: 451 },
    { [owner]: 450 },
    { [dot]: 451, [owner]: 550 },
    {},
  ]);
  send();
  await until(() => !channel.status.pending, "permanent Dot refusal");
  assert.equal(channel.status.failed, 1);
  assert.equal(channel.status.retries, 0);
  assert.match(channel.status.problem, /550/);
  send();
  await until(() => !channel.status.pending, "Bcc-only failure");
  assert.equal(channel.status.accepted, 1);
  assert.equal(channel.status.copyFailures, 1);
  assert.equal(channel.status.retries, 0);
  send();
  await channel.drain(5000);
  assert.equal(channel.status.retries, 1);
  assert.equal(channel.status.accepted, 2);
  assert.equal(channel.status.copyFailures, 2);
  assert.equal(channel.status.failed, 1);
  assert.equal(channel.status.unknown, 0);
  assert.equal(transactions.length, 4);
  assert.deepEqual(transactions[3].recipients, [dot]);
  assert.doesNotMatch(JSON.stringify([logs, channel.status]), /private-|example\.invalid/);
});

test("forced close stops SMTP sockets and discards the queue without pool requeues", async (t) => {
  const { channel, send, transactions, sockets } = await smtp(t, [{ end: "hold" }, { end: "hold" }]);
  for (let i = 0; i < 8; i++) send();
  await until(() => transactions.filter((row) => row.complete).length === 2, "two blocked SMTP sockets");
  await channel.drain(10);
  channel.close();
  await until(() => !sockets.size, "closed SMTP sockets");
  assert.equal(transactions.length, 2);
  assert.equal(channel.status.cancelled, 6);
  assert.equal(channel.status.unknown, 2);
  assert.equal(channel.status.failed, 8);
  assert.equal(channel.status.pending, 0);
  assert.equal(channel.status.retries, 0);
});
