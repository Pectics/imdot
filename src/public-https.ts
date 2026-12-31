import dns from "node:dns/promises";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import ipaddr from "ipaddr.js";
import { outbound } from "./proxy.js";

export class BlockedAddress extends Error {}
export class ProxyRejected extends Error {}

export const connectionPhases = [
  "dns",
  "tcp",
  "proxy_tcp",
  "proxy_tls",
  "proxy_connect",
  "tls",
  "request",
] as const;
type Progress = (phase: (typeof connectionPhases)[number]) => void;

export function isPublicAddress(address: string): boolean {
  if (!isIP(address) || address.includes("%")) return false;
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast") return false;
  if (ip instanceof ipaddr.IPv4) return true;
  return (
    ip.match(ipaddr.IPv6.parseCIDR("2000::/3")) &&
    !ip.match(ipaddr.IPv6.parseCIDR("2001::/23")) &&
    !ip.match(ipaddr.IPv6.parseCIDR("3fff::/20"))
  );
}

async function publicAddresses(host: string) {
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length || !records.every((row) => isPublicAddress(row.address))) throw new BlockedAddress();
  return records;
}

// Hand validated addresses directly to the TCP connector. No second resolution.
export const safeLookup: LookupFunction = (host, options, done) => {
  void publicAddresses(host).then(
    (records) => {
      const first = records[0]!;
      if (options.all) done(null, records);
      else done(null, first.address, first.family);
    },
    (error) => done(new Error("resolution", { cause: error }), ""),
  );
};

function observedLookup(progress: Progress): LookupFunction {
  return (host, options, done) => {
    progress("dns");
    safeLookup(host, options, (error, address, family) => {
      if (!error) progress("tcp");
      done(error, address, family);
    });
  };
}

// The gateway is trusted configuration. It receives only a previously
// checked numeric endpoint and its own credentials, never the origin request.
function tunnel(proxy: URL, ip: string, port: number, signal: AbortSignal, progress?: Progress) {
  if (!isPublicAddress(ip)) throw new BlockedAddress();
  const endpoint = (isIP(ip) === 6 ? "[" + ip + "]" : ip) + ":" + port;
  const headers: http.OutgoingHttpHeaders = { Host: endpoint };
  if (proxy.username || proxy.password) {
    const auth = decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password);
    headers["Proxy-Authorization"] = "Basic " + Buffer.from(auth).toString("base64");
  }
  const secure = proxy.protocol === "https:";
  const gatewayHost = proxy.hostname.replace(/^\[|\]$/g, "");
  progress?.("proxy_tcp");
  return new Promise<Duplex>((resolve, reject) => {
    const gateway = secure ? https : http;
    const options: https.RequestOptions = {
      hostname: gatewayHost,
      // Bind the gateway TLS identity explicitly because Host names the destination.
      servername: isIP(gatewayHost) ? "" : gatewayHost,
      checkServerIdentity: (_, cert) => tls.checkServerIdentity(gatewayHost, cert),
      port: Number(proxy.port || (secure ? 443 : 80)),
      method: "CONNECT",
      path: endpoint,
      headers,
      agent: false,
      signal,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    };
    const req = gateway.request(options);
    if (progress)
      req.once("socket", (socket) => {
        socket.once("connect", () => progress(secure ? "proxy_tls" : "proxy_connect"));
        if (secure) socket.once("secureConnect", () => progress("proxy_connect"));
      });
    req.on("error", reject);
    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200 || head.length || signal.aborted) {
        socket.destroy();
        const status = res.statusCode ?? 0;
        return reject(status >= 500 || status === 408 || status === 429 ? new Error() : new ProxyRejected());
      }
      resolve(socket);
    });
    req.end();
  });
}

type Request = {
  headers: http.OutgoingHttpHeaders;
  body?: string;
  signal: AbortSignal;
  progress?: Progress;
};

// Both signed callbacks and allowlisted media bind DNS to the connection.
// Each request owns its socket through response consumption, including aborts.
export async function publicHttps<T>(
  url: URL,
  { headers, body, signal, progress }: Request,
  read: (response: http.IncomingMessage) => Promise<T>,
) {
  signal.throwIfAborted();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "https:" || url.username || url.password || (isIP(host) && !isPublicAddress(host)))
    throw new BlockedAddress();
  const port = Number(url.port || 443);
  const proxy = outbound().forTls(host, port);
  const options: https.RequestOptions = {
    headers,
    signal,
    defaultPort: 443,
    rejectUnauthorized: true,
    minVersion: "TLSv1.2",
  };
  let socket: Duplex | undefined;
  try {
    if (proxy) {
      progress?.("dns");
      const ip = isIP(host) ? host : (await publicAddresses(host))[0]!.address;
      signal.throwIfAborted();
      socket = await tunnel(new URL(proxy), ip, port, signal, progress);
      signal.throwIfAborted();
      progress?.("tls");
      // Complete TLS first. The HTTP client checks a connected socket for
      // pending data, which can otherwise race the server's handshake.
      const secure = tls.connect({
        socket,
        host,
        servername: isIP(host) ? undefined : host,
        checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert),
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
      });
      socket = secure;
      await once(secure, "secureConnect", { signal });
      signal.throwIfAborted();
      options.createConnection = () => secure;
      progress?.("request");
    } else {
      if (isIP(host)) progress?.("tcp");
      options.agent = false;
      options.lookup = progress ? observedLookup(progress) : safeLookup;
    }
    return await new Promise<T>((resolve, reject) => {
      const receive = (res: http.IncomingMessage) => void read(res).then(resolve, reject);
      const req =
        body === undefined
          ? https.get(url.href, options, receive)
          : https.request(url, { ...options, method: "POST" }, receive);
      if (progress && !proxy)
        req.once("socket", (stream) => {
          stream.once("connect", () => progress("tls"));
          stream.once("secureConnect", () => progress("request"));
        });
      req.on("error", reject);
      if (body !== undefined) req.end(body);
    });
  } finally {
    socket?.destroy();
  }
}
