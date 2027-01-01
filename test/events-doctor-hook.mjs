// Loaded only by the doctor's subprocess fixtures. Keep the actual SDK and
// schemas, change one property at a time and fail on any unexpected I/O.
import { Socket } from "node:net";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { eventDefinitions } from "../dist/events/protocol.js";

const forbidden = () => {
  process.stderr.write("unexpected doctor I/O\n");
  process.exit(2);
};
const read = fs.readFileSync;
fs.readFileSync = function (path, ...options) {
  if (typeof path === "string" && /(?:\/\.env$|\/\.imdot\/|\/synthetic-token$)/.test(path)) forbidden();
  return read.call(this, path, ...options);
};
syncBuiltinESMExports();
globalThis.fetch = forbidden;
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const [opts] = Array.isArray(args[0]) ? args[0] : args;
  if (!opts?.path?.endsWith("/daemon.sock") || !process.env.IMDOT_FIXTURE_IPC) forbidden();
  return connect.apply(this, args);
};

switch (process.env.IMDOT_SCHEMA_FIXTURE) {
  case "draft7":
    for (const event of eventDefinitions) {
      for (const key of ["inputSchema", "payloadSchema"])
        event[key].$schema = "http://json-schema.org/draft-07/schema#";
    }
    break;
  case "invalid":
    eventDefinitions[0].inputSchema.properties = { value: { type: "PRIVATE_SCHEMA" } };
    eventDefinitions[1].payloadSchema.properties = { value: { $ref: "https://private.invalid/schema" } };
    break;
  case "webhook":
    eventDefinitions[0].delivery = ["poll"];
    break;
  case "explicit":
    eventDefinitions[0].inputSchema.$schema = "https://json-schema.org/draft/2020-12/schema";
    break;
}
