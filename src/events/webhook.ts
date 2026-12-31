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

const reasons = [
  "invalid_url",
  "blocked_address",
  "timeout",
  "challenge_failed",
  "connection_failed",
  "redirect",
  "payload_too_large",
  "cancelled",
] as const;
type Reason = (typeof reasons)[number];
function callbackError(reason: Reason) {
  return new PublicError("Webhook 回调失败（" + reason + "）。", -32015, reason);
}

// 即使是自定义的投递实现，也只接受固定的错误分类，不转发异常消息。
export function callbackReason(error: unknown): Reason {
  return (error instanceof PublicError && knownCallbackReason(error.reason)) || "connection_failed";
}

export function knownCallbackReason(value: unknown) {
  return reasons.find((reason) => reason === value);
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

const transportPhases = ["dns", "tcp", "tls", "request", "response"] as const;
type TransportPhase = (typeof transportPhases)[number];
type Progress = (phase: TransportPhase, status?: number, oversized?: boolean) => void;

export type Post = (
  row: Destination,
  id: string,
  body: string,
  verify: boolean,
  signal?: AbortSignal,
  progress?: Progress,
) => Promise<{ status: number; body: string }>;

const timeout = 10_000;

async function interruptible<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(callbackError("cancelled"));
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// 验证与事件使用同一时限，覆盖 DNS、TLS 和挑战响应体。即使底层没有
// 及时响应 abort，也必须释放队列并发位，忽略迟到的结果。
export async function postWithDeadline(
  post: Post,
  row: Destination,
  id: string,
  body: string,
  verify: boolean,
  parent: AbortSignal,
  progress?: Progress,
) {
  if (parent.aborted) throw callbackError("cancelled");
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeout);
  const signal = AbortSignal.any([parent, deadline.signal]);
  try {
    const response = await interruptible(post(row, id, body, verify, signal, progress), signal);
    if (!Number.isInteger(response.status) || response.status < 100 || response.status > 599)
      throw callbackError("connection_failed");
    return response;
  } catch (error) {
    if (parent.aborted) throw callbackError("cancelled");
    throw callbackError(deadline.signal.aborted ? "timeout" : callbackReason(error));
  } finally {
    clearTimeout(timer);
  }
}

async function readResponse(status: number, stream: Readable, verify: boolean, progress?: Progress) {
  try {
    progress?.("response", status);
    if (status >= 300 && status < 400) throw callbackError("redirect");
    if (!verify || status < 200 || status >= 300) return { status, body: "" };
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 4096) {
        progress?.("response", status, true);
        throw callbackError("challenge_failed");
      }
      chunks.push(chunk);
    }
    return { status, body: Buffer.concat(chunks).toString("utf8") };
  } finally {
    stream.destroy();
  }
}

function observedLookup(progress: Progress): LookupFunction {
  return (host, options, done) => {
    progress("dns");
    safeLookup(host, options, (error, address, family) => {
      if (!error) progress("tcp");
      done(error, address, family);
    });
  };
}

export function httpsPost(hosts?: string[]): Post {
  return async (row, id, body, verify, signal = AbortSignal.timeout(timeout), progress) => {
    if (Buffer.byteLength(body) > 256 * 1024) throw callbackError("payload_too_large");
    const url = callbackUrl(row.url, hosts);
    const headers = signedHeaders(row, id, body);
    try {
      return await new Promise((resolve, reject) => {
        if (progress && isIP(url.hostname.replace(/^\[|\]$/g, ""))) progress("tcp");
        const req = https.request(
          url,
          {
            agent: false,
            method: "POST",
            headers,
            lookup: progress ? observedLookup(progress) : safeLookup,
            signal,
            rejectUnauthorized: true,
            minVersion: "TLSv1.2",
          },
          (res) => void readResponse(res.statusCode ?? 0, res, verify, progress).then(resolve, reject),
        );
        // Observe transitions on the original verified socket; do not resolve or connect again.
        if (progress)
          req.once("socket", (socket) => {
            socket.once("connect", () => progress("tls"));
            socket.once("secureConnect", () => progress("request"));
          });
        req.on("error", reject);
        req.end(body);
      });
    } catch (error) {
      if (signal.aborted) throw callbackError("timeout");
      throw callbackError(callbackReason(error instanceof Error && error.cause ? error.cause : error));
    }
  };
}

type ChallengeResponse = {
  phase?: "transport" | TransportPhase | "challenge";
  status?: number;
  detail?: "http_status" | "invalid_json" | "mismatch" | "body_too_large";
};
export type ChallengeReport = ChallengeResponse & {
  outcome:
    | "not_started"
    | "not_required"
    | "passed"
    | "cached"
    | "shared"
    | "failed"
    | "timeout"
    | "cancelled"
    | "busy";
};
type Pending = {
  controller: AbortController;
  request: Promise<void>;
  users: number;
  response: ChallengeResponse;
};

export class CallbackVerifier {
  private readonly verified = new Map<string, number>();
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly post: Post) {}

  async verify(
    owner: number,
    destination: Destination,
    signal?: AbortSignal,
    grant?: string,
    report: ChallengeReport = { outcome: "not_started" },
  ) {
    if (signal?.aborted) throw callbackError("cancelled");
    const key = JSON.stringify([owner, destination.url, grant]);
    const now = Date.now();
    this.prune(now);
    if (this.verified.has(key)) {
      report.outcome = "cached";
      return;
    }
    let active = this.pending.get(key);
    const shared = !!active;
    if (!active) {
      if (this.pending.size >= 16) {
        report.outcome = "busy";
        throw callbackError("timeout");
      }
      const controller = new AbortController();
      const response: ChallengeResponse = { phase: "transport" };
      const request = this.challenge(destination, controller.signal, response).then(() => {
        if (controller.signal.aborted) throw callbackError("cancelled");
        if (this.verified.size >= 256) this.verified.clear();
        this.verified.set(key, Date.now() + 300_000);
      });
      active = { controller, request, users: 0, response };
      this.pending.set(key, active);
    }
    // 取消时同步解绑，避免紧接着的重订阅复用已作废的挑战。
    // 同一回调可以被多个筛选条件共用，仅最后一个等待者可终止请求。
    active.users++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (--active.users === 0) {
        this.pending.delete(key);
        if (signal?.aborted) active.controller.abort();
      }
    };
    signal?.addEventListener("abort", release, { once: true });
    try {
      await (signal ? interruptible(active.request, signal) : active.request);
      report.outcome = shared ? "shared" : "passed";
    } catch (error) {
      const reason = callbackReason(error);
      report.outcome = reason === "timeout" || reason === "cancelled" ? reason : "failed";
      report.phase = active.response.phase;
      throw error;
    } finally {
      // Each waiter has its own outcome. A late response must not mutate a cancelled request's report.
      report.status = active.response.status;
      report.detail = active.response.detail;
      signal?.removeEventListener("abort", release);
      release();
    }
  }

  prune(now: number) {
    for (const [key, until] of this.verified) if (until <= now) this.verified.delete(key);
  }

  close() {
    for (const { controller } of this.pending.values()) controller.abort();
    this.verified.clear();
  }

  private async challenge(destination: Destination, signal: AbortSignal, report: ChallengeResponse) {
    const challenge = randomBytes(32).toString("base64url");
    const payload = JSON.stringify({ type: "verification", challenge });
    const response = await postWithDeadline(
      this.post,
      destination,
      "verify_" + randomUUID(),
      payload,
      true,
      signal,
      (phase, status, oversized) => {
        if (transportPhases.includes(phase)) report.phase = phase;
        if (status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599)
          report.status = status;
        if (oversized) report.detail = "body_too_large";
      },
    );
    report.status = response.status;
    if (response.status < 200 || response.status >= 300) {
      report.phase = "response";
      report.detail = "http_status";
      throw callbackError("challenge_failed");
    }
    report.phase = "challenge";
    let actual: unknown;
    try {
      actual = JSON.parse(response.body)?.challenge;
    } catch {
      report.detail = "invalid_json";
      throw callbackError("challenge_failed");
    }
    if (
      typeof actual !== "string" ||
      Buffer.byteLength(actual) !== Buffer.byteLength(challenge) ||
      !timingSafeEqual(Buffer.from(actual), Buffer.from(challenge))
    ) {
      report.detail = "mismatch";
      throw callbackError("challenge_failed");
    }
  }
}
