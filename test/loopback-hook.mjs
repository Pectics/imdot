// Loaded only by the local fixture's daemon. Run the production DNS policy on
// synthetic records, then map the verified hostname to the test TLS socket.
// Reject any other HTTPS destination. This hook is not imported by imdot.
import dns from "node:dns/promises";
import https from "node:https";

const originalLookup = dns.lookup;
dns.lookup = async (name, options) => {
  if (name === "callback.imdot.test") return [{ address: "93.184.216.34", family: 4 }];
  if (name === "unresolved.imdot.test") throw new Error("PRIVATE_RESOLVER_FAILURE");
  if (name === "mixed.imdot.test")
    return [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ];
  if (name === "localhost" || name === "127.0.0.1") return originalLookup(name, options);
  throw new Error("Fixture refused unexpected DNS");
};

const originalRequest = https.request;
https.request = (url, options, receive) => {
  if (
    !["callback.imdot.test", "mixed.imdot.test", "unresolved.imdot.test"].includes(url.hostname) ||
    options.agent !== false ||
    !options.rejectUnauthorized ||
    !options.lookup
  ) {
    throw new Error("Fixture blocked an unexpected HTTPS request");
  }
  const lookup = (name, opts, done) =>
    options.lookup(name, opts, (err, addr) => {
      if (err) return done(err);
      if (name !== "callback.imdot.test" || (opts.all ? addr[0].address : addr) !== "93.184.216.34") {
        return done(new Error("Expected verified synthetic address"));
      }
      if (opts.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
      else done(null, "127.0.0.1", 4);
    });
  return originalRequest(url, { ...options, lookup }, receive);
};
