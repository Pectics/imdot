import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import dns from "node:dns/promises";
import https from "node:https";
import type { Readable } from "node:stream";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { PublicError } from "../errors.js";

export interface Destination {
  id: string;
  url: string;
  secret: string;
  previous?: { secret: string; until: number };
}

type Reason =
  | "invalid_url"
  | "blocked_address"
  | "timeout"
  | "challenge_failed"
  | "connection_failed"
  | "redirect"
  | "payload_too_large";
function callbackError(reason: Reason) {
  return new PublicError("Webhook 回调失败（" + reason + "）。", -32015, reason);
}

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

export function callbackUrl(value: string, hosts?: string[]): URL {
  if (!/^https:\/\//i.test(value) || !URL.canParse(value) || /[\s\\#]/.test(value))
    throw callbackError("invalid_url");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port === "0")
    throw callbackError("invalid_url");
  if (hosts && !hosts.some((host) => host.toLowerCase() === url.hostname))
    throw callbackError("blocked_address");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // Node skips lookup for literal IPs. Check them here as well.
  if ((isIP(host) && !isPublicAddress(host)) || /(^|\.)(localhost|local|internal)\.?$/i.test(host)) {
    throw callbackError("blocked_address");
  }
  return url;
}

async function publicAddresses(host: string) {
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length || !records.every((row) => isPublicAddress(row.address)))
    throw callbackError("blocked_address");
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

export function signedHeaders(row: Destination, id: string, body: string, now = Date.now()) {
  const timestamp = String(Math.floor(now / 1000));
  const keys = [row.secret];
  if (row.previous && row.previous.until > now) keys.push(row.previous.secret);
  const signature = keys
    .map((key) => {
      const digest = createHmac("sha256", Buffer.from(key.slice(6), "base64"))
        .update(id + "." + timestamp + "." + body, "utf8")
        .digest("base64");
      return "v1," + digest;
    })
    .join(" ");
  return {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(body)),
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signature,
    "X-MCP-Subscription-Id": row.id,
  };
}

export type Post = (
  row: Destination,
  id: string,
  body: string,
  verify: boolean,
) => Promise<{ status: number; body: string }>;

async function readResponse(status: number, stream: Readable, verify: boolean) {
  try {
    if (status >= 300 && status < 400) throw callbackError("redirect");
    if (!verify || status < 200 || status >= 300) return { status, body: "" };
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 4096) throw callbackError("challenge_failed");
      chunks.push(chunk);
    }
    return { status, body: Buffer.concat(chunks).toString("utf8") };
  } finally {
    stream.destroy();
  }
}

export function httpsPost(hosts?: string[]): Post {
  return async (row, id, body, verify) => {
    if (Buffer.byteLength(body) > 256 * 1024) throw callbackError("payload_too_large");
    const url = callbackUrl(row.url, hosts);
    const signal = AbortSignal.timeout(10_000);
    const headers = signedHeaders(row, id, body);
    try {
      return await new Promise((resolve, reject) => {
        const req = https.request(
          url,
          {
            agent: false,
            method: "POST",
            headers,
            lookup: safeLookup,
            signal,
            rejectUnauthorized: true,
            minVersion: "TLSv1.2",
          },
          (res) => resolve(readResponse(res.statusCode ?? 0, res, verify)),
        );
        req.on("error", reject);
        req.end(body);
      });
    } catch (error) {
      if (error instanceof PublicError) throw error;
      if (error instanceof Error && error.cause instanceof PublicError) throw error.cause;
      throw callbackError(signal.aborted ? "timeout" : "connection_failed");
    }
  };
}

export class CallbackVerifier {
  private readonly verified = new Map<string, number>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly post: Post) {}

  async verify(owner: number, destination: Destination) {
    const key = JSON.stringify([owner, destination.url]);
    const now = Date.now();
    this.prune(now);
    if (this.verified.has(key)) return;
    const active = this.pending.get(key);
    if (active) return active;
    if (this.pending.size >= 16) throw callbackError("timeout");
    const request = this.challenge(destination);
    this.pending.set(key, request);
    try {
      await request;
      if (this.verified.size >= 256) this.verified.clear();
      this.verified.set(key, Date.now() + 300_000);
    } finally {
      this.pending.delete(key);
    }
  }

  prune(now: number) {
    for (const [key, until] of this.verified) if (until <= now) this.verified.delete(key);
  }

  private async challenge(destination: Destination) {
    const challenge = randomBytes(32).toString("base64url");
    const payload = JSON.stringify({ type: "verification", challenge });
    const response = await this.post(destination, "verify_" + randomUUID(), payload, true);
    if (response.status < 200 || response.status >= 300) throw callbackError("challenge_failed");
    let actual: unknown;
    try {
      actual = JSON.parse(response.body)?.challenge;
    } catch {
      throw callbackError("challenge_failed");
    }
    if (
      typeof actual !== "string" ||
      Buffer.byteLength(actual) !== Buffer.byteLength(challenge) ||
      !timingSafeEqual(Buffer.from(actual), Buffer.from(challenge))
    )
      throw callbackError("challenge_failed");
  }
}
