import { createServer as httpsServer } from "node:https";
import { createServer as netServer } from "node:net";
import { createServer as tlsServer, TLSSocket, createSecureContext } from "node:tls";
import { once } from "node:events";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";

const sender = "owner@example.invalid",
  recipient = "dot@example.invalid";
export const password = "fixture-password-do-not-log";
export const key = (i) => "whsec_" + Buffer.alloc(32, i).toString("base64");

export async function localSmtp(t, tls, starttls = false) {
  const sockets = new Set();
  const state = {
    mails: [],
    auth: 0,
    failures: 0,
    reject: false,
    rejectRecipient: "",
    hold: false,
    release: [],
  };
  function serve(socket, upgraded = false) {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let received = "",
      inData = false,
      lines = [],
      from,
      recipients = [];
    function send(line) {
      socket.write(line + "\r\n");
    }
    if (!upgraded) send("220 imdot.test SMTP ready");
    function consume(bytes) {
      received += bytes.toString();
      while (received.includes("\r\n")) {
        const cut = received.indexOf("\r\n");
        const line = received.slice(0, cut);
        received = received.slice(cut + 2);
        if (inData) {
          if (line !== ".") {
            lines.push(line);
            continue;
          }
          inData = false;
          const item = { from, recipients: [...recipients], raw: lines.join("\r\n") };
          if (state.reject) {
            state.failures++;
            send("550 Message declined by fixture");
          } else {
            state.mails.push(item);
            if (state.hold) state.release.push(() => send("250 OK"));
            else send("250 OK");
          }
        } else if (line.startsWith("EHLO ")) {
          send("250-imdot.test\r\n" + (socket.encrypted ? "250 AUTH PLAIN" : "250 STARTTLS"));
        } else if (line === "STARTTLS" && !socket.encrypted) {
          send("220 TLS ready");
          socket.off("data", consume);
          serve(new TLSSocket(socket, { isServer: true, secureContext: createSecureContext(tls) }), true);
          return;
        } else if (line.startsWith("AUTH PLAIN ") && socket.encrypted) {
          const credentials = Buffer.from(line.slice(11), "base64").toString();
          if (credentials === "\0" + sender + "\0" + password) {
            state.auth++;
            send("235 Auth OK");
          } else send("535 Invalid user");
        } else if (line.startsWith("MAIL FROM:")) {
          assert.ok(socket.encrypted, "mail sent only through TLS");
          from = line;
          recipients = [];
          send("250 OK");
        } else if (line.startsWith("RCPT TO:")) {
          if (state.rejectRecipient && line.includes(state.rejectRecipient)) send("550 No such recipient");
          else {
            recipients.push(line);
            send("250 OK");
          }
        } else if (line === "DATA") {
          lines = [];
          inData = true;
          send("354 end with dot");
        } else if (line === "QUIT") {
          send("221 bye");
          socket.end();
        } else if (line === "RSET" || line === "NOOP") send("250 OK");
        else send("500 unexpected SMTP command");
      }
    }
    socket.on("data", consume);
  }
  const srv = (starttls ? netServer(serve) : tlsServer(tls, serve)).listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    srv.close();
  });
  state.config = {
    host: "127.0.0.1",
    port: srv.address().port,
    tls: starttls ? "starttls" : "implicit",
    owner: sender,
    dot: recipient,
    includeText: true,
  };
  return state;
}

export async function webhook(t, tls) {
  const state = { events: [], challenges: [], responses: [], badChallenge: false };
  const srv = httpsServer(tls, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const parsed = JSON.parse(raw);
    const item = { raw, body: parsed, headers: req.headers, servername: req.socket.servername };
    res.setHeader("Content-Type", "application/json");
    if (parsed.type === "verification") {
      state.challenges.push(item);
      res.end(JSON.stringify({ challenge: state.badChallenge ? "bad" : parsed.challenge }));
    } else {
      state.events.push(item);
      res.statusCode = state.responses.shift() ?? 202;
      if (res.statusCode === 302) res.setHeader("Location", state.url + "/redirect");
      res.end("{}");
    }
  }).listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => {
    srv.close();
    srv.closeAllConnections();
  });
  state.url = "https://callback.imdot.test:" + srv.address().port + "/receive/secret-url-do-not-log";
  return state;
}

export function verifySigned(record, id, ...keys) {
  const h = record.headers;
  assert.equal(h["x-mcp-subscription-id"], id);
  assert.equal(h["content-type"], "application/json");
  assert.ok(/^\d+$/.test(h["webhook-timestamp"]));
  assert.ok(Math.abs(Number(h["webhook-timestamp"]) - Date.now() / 1000) < 60);
  if (record.body.type === "verification") assert.ok(h["webhook-id"].startsWith("verify_"));
  else assert.equal(h["webhook-id"], record.body.eventId);
  const data = [h["webhook-id"], h["webhook-timestamp"], record.raw].join(".");
  const signatures = keys.map(
    (key) =>
      "v1," +
      createHmac("sha256", Buffer.from(key.substring(6), "base64"))
        .update(data)
        .digest("base64"),
  );
  assert.equal(h["webhook-signature"], signatures.join(" "));
}

export function mailText(item) {
  const [head, ...rest] = item.raw.split("\r\n\r\n");
  const body = rest.join("\r\n\r\n");
  if (/content-transfer-encoding: base64/i.test(head)) return Buffer.from(body, "base64").toString();
  if (/content-transfer-encoding: quoted-printable/i.test(head)) {
    const bytes = body
      .replace(/=\r\n/g, "")
      .replace(/=([\da-f]{2})/gi, (_, pair) => String.fromCharCode(parseInt(pair, 16)));
    return Buffer.from(bytes, "latin1").toString("utf8");
  }
  return body;
}

// Nodemailer generates a separate boundary for every multipart container.
// Decode a leaf using its own transfer encoding, never the outer header.
export function mimeParts(raw) {
  const split = raw.indexOf("\r\n\r\n");
  assert.ok(split > 0);
  const head = raw.slice(0, split).replace(/\r\n[ \t]+/g, " ");
  const body = raw.slice(split + 4);
  const type = head.match(/^Content-Type:\s*([^;\s]+)/im)?.[1];
  const boundary = head.match(/boundary="([^"]+)"/i)?.[1];
  if (boundary)
    return body
      .split("--" + boundary)
      .slice(1, -1)
      .flatMap((part) => mimeParts(part.trim()));
  const bytes = /content-transfer-encoding: base64/i.test(head)
    ? Buffer.from(body, "base64")
    : Buffer.from(mailText({ raw }), "utf8");
  return [{ type, head, body: bytes.toString(), bytes }];
}
