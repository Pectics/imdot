// Pin only the short-lived server leaf on the test sockets.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";

const dir = new URL(import.meta.url).searchParams.get("fixture");
const leaf = readFileSync(join(dir, "cert.pem"));
const connect = tls.connect;
tls.connect = (options, ...args) => {
  if (
    ["127.0.0.1", "localhost", "callback.imdot.test"].includes(options.host ?? options.socket?.remoteAddress)
  )
    return connect({ ...options, ca: leaf }, ...args);
  return connect(options, ...args);
};
syncBuiltinESMExports();
