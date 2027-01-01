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
class TunnelUnavailable extends Error {}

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
        if ([408, 502, 503, 504].includes(status)) return reject(new TunnelUnavailable());
        return reject(status >= 500 || status === 429 ? new Error() : new ProxyRejected());
      }
      resolve(socket);
    });
    req.end();
  });
}

// Keep the resolver's preferred family and order within each family. A stalled
// route must not hold up all addresses of the other family.
async function candidates(host: string) {
  if (isIP(host)) return [host];
  const records = await publicAddresses(host);
  const first = records[0]!.family;
  const preferred = new Set<string>();
  const alternate = new Set<string>();
  for (const { family, address } of records) (family === first ? preferred : alternate).add(address);
  const next = alternate.values();
  const ordered: string[] = [];
  for (const address of preferred) {
    ordered.push(address);
    const other = next.next();
    if (!other.done) ordered.push(other.value);
  }
  return ordered.concat([...next]);
}

// Only transport failures qualify. Certificate errors, proxy policy/auth failures,
// rate limits and malformed CONNECT responses terminate this request.
const transientCodes = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETDOWN",
  "ERR_SSL_UNEXPECTED_EOF_WHILE_READING",
]);

async function connectProxy(
  proxy: URL,
  host: string,
  port: number,
  signal: AbortSignal,
  progress?: Progress,
) {
  progress?.("dns");
  const addresses = await candidates(host);
  for (const [index, ip] of addresses.entries()) {
    signal.throwIfAborted();
    const last = index === addresses.length - 1;
    // The caller's original deadline covers DNS, all attempts and the response.
    // Reserve time for another route even in the 2.5 s media preview window.
    const limit = new AbortController();
    const timer = last ? undefined : setTimeout(() => limit.abort(), 1200);
    const attempt = last ? signal : AbortSignal.any([signal, limit.signal]);
    let socket: Duplex | undefined;
    try {
      socket = await tunnel(proxy, ip, port, attempt, progress);
      attempt.throwIfAborted();
      progress?.("tls");
      const secure = tls.connect({
        socket,
        host,
        servername: isIP(host) ? undefined : host,
        checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert),
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
      });
      socket = secure;
      await once(secure, "secureConnect", { signal: attempt });
      attempt.throwIfAborted();
      return secure;
    } catch (error) {
      socket?.destroy();
      signal.throwIfAborted();
      const retry =
        limit.signal.aborted ||
        error instanceof TunnelUnavailable ||
        (error instanceof Error &&
          "code" in error &&
          typeof error.code === "string" &&
          transientCodes.has(error.code));
      if (last || !retry) throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new BlockedAddress();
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
      // Address fallback ends before the first origin HTTP request exists.
      const secure = await connectProxy(new URL(proxy), host, port, signal, progress);
      socket = secure;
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
