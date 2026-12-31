import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { PublicError } from "./errors.js";

function proxyUrl(value: string | undefined, name: string) {
  if (!value) return;
  try {
    if (!/^https?:\/\/[^\s\\/?#]+\/?$/i.test(value)) throw new Error();
    const url = new URL(value);
    if (!url.hostname || url.port === "0") throw new Error();
    // Validate credentials now, before any client can print a parser error.
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return url.href;
  } catch {
    throw new PublicError(name + " 代理地址无效，请提供 http:// 或 https:// 网关地址及可选端口。");
  }
}

const local = ["localhost", ".localhost", "127.0.0.1", "[::1]", ".local", ".internal"];

function bareHost(host: string) {
  return host.toLowerCase().replace(/^\[|\]$|\.$/g, "");
}

function bypass(host: string, port: number, rule: string) {
  const match = /^(\[.+\]|[^:]+):(\d+)$/.exec(rule);
  if (match && Number(match[2]) !== port) return false;
  const pattern = bareHost(match?.[1] ?? rule);
  if (pattern === "*") return true;
  const suffix = pattern.replace(/^\*?\./, "");
  return (!pattern.startsWith("*") && host === suffix) || host.endsWith("." + suffix);
}

// Take one snapshot per CLI process. Native fetch (including MSAL) and the
// transports with their own sockets share the same gateway and bypass list.
export class ProxyPolicy {
  private readonly httpProxy?: string;
  private readonly httpsProxy?: string;
  private readonly exceptions: string[];

  constructor(env: NodeJS.ProcessEnv) {
    this.httpProxy = proxyUrl(env.http_proxy || env.HTTP_PROXY, "HTTP_PROXY");
    this.httpsProxy = proxyUrl(env.https_proxy || env.HTTPS_PROXY, "HTTPS_PROXY") ?? this.httpProxy;
    const exceptions = (env.no_proxy || env.NO_PROXY || "").split(/[,\s]+/).filter(Boolean);
    this.exceptions = [...new Set([...local, ...exceptions])];
  }

  // The read-only WSS probe starts its daemon with an allowlisted environment.
  environment(): http.ProxyEnv {
    return {
      HTTP_PROXY: this.httpProxy,
      HTTPS_PROXY: this.httpsProxy,
      NO_PROXY: this.exceptions.join(","),
    };
  }

  install() {
    if (!this.httpsProxy) return;
    try {
      http.setGlobalProxyFromEnv(this.environment());
    } catch {
      throw new PublicError("无法启用出站代理，请检查 Node.js 版本及 HTTP_PROXY、HTTPS_PROXY 设置。");
    }
  }

  forTls(hostname: string, port: number) {
    if (!this.httpsProxy) return;
    const host = bareHost(hostname);
    if (isIP(host)) {
      const range = ipaddr.process(host).range();
      if (
        ["loopback", "linkLocal", "private", "carrierGradeNat", "uniqueLocal", "unspecified"].includes(range)
      )
        return;
    } else if (!host.includes(".")) return;
    if (this.exceptions.some((rule) => bypass(host, port, rule))) return;
    return this.httpsProxy;
  }

  webSocketAgent(address: string) {
    const url = new URL(address);
    if (url.protocol === "ws:") return new http.Agent();
    const proxy = this.forTls(url.hostname, Number(url.port || 443));
    return new https.Agent({ proxyEnv: { HTTPS_PROXY: proxy } });
  }
}

let policy: ProxyPolicy | undefined;
export function outbound() {
  return (policy ??= new ProxyPolicy(process.env));
}
