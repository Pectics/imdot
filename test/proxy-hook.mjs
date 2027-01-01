// The fixture gateway maps CONNECT authorities to loopback sockets. Guard the
// client process as well, so a routing regression cannot leave the machine.
import dns from "node:dns/promises";
import https from "node:https";
import { Socket } from "node:net";

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const [options] = Array.isArray(args[0]) ? args[0] : args;
  if (options.host === "gateway.imdot.test")
    options.lookup = (_host, opts, done) =>
      opts.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4);
  else if (!options.path?.endsWith("/daemon.sock") && !["127.0.0.1", "::1"].includes(options.host))
    throw new Error("Fixture expected a loopback socket");
  return connect.apply(this, args);
};

// Check the handoff deterministically, independent of handshake timing.
const request = https.request;
https.request = (url, options, receive) => {
  const create = options?.createConnection;
  if (create)
    options.createConnection = (...args) => {
      const socket = create(...args);
      if (!socket.authorized) throw new Error("Expected a verified TLS tunnel");
      return socket;
    };
  return request(url, options, receive);
};

let rebound = false;
dns.lookup = async (name, options) => {
  if (!options.all || !options.verbatim) throw new Error("Expected all DNS records");
  const v4 = { family: 4, address: "93.184.216.34" };
  const v6 = { family: 6, address: "2606:4700:4700::1111" };
  if (name === "dual.imdot.test") return [v6, v6, { family: 6, address: "2606:4700:4700::1001" }, v4];
  if (name === "reverse.imdot.test") return [v4, v6];
  if (name === "rebind.imdot.test") {
    if (rebound) return [{ family: 4, address: "127.0.0.1" }];
    rebound = true;
    return [v6, v4];
  }
  if (["callback.imdot.test", "wrong.imdot.test", "gchat.qpic.cn"].includes(name)) return [v4];
  if (name === "mixed.imdot.test") return [v4, { family: 4, address: "10.0.0.1" }];
  if (name === "v6.imdot.test") return [v6];
  throw new Error("Unexpected fixture DNS");
};
