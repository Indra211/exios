import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import type { InternalConfig, ProxyConfig } from "../../types";

function env(name: string): string | undefined {
  return process.env[name] ?? process.env[name.toLowerCase()];
}

/** NO_PROXY: comma list; `*` = all; `example.com` / `.example.com` match the domain and subdomains; optional `:port`. */
function bypassed(target: URL): boolean {
  const list = env("NO_PROXY");
  if (!list) return false;
  const host = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  return list
    .split(/[\s,]+/)
    .filter(Boolean)
    .some((raw) => {
      if (raw === "*") return true;
      const m = raw.toLowerCase().match(/^(.+?)(?::(\d+))?$/);
      if (!m) return false;
      const [, name, p] = m;
      if (p && p !== port) return false;
      const bare = name.replace(/^\*?\./, "");
      return host === bare || host.endsWith(`.${bare}`);
    });
}

function fromUrl(raw: string): ProxyConfig | null {
  try {
    const u = new URL(raw.includes("://") ? raw : `http://${raw}`);
    const proxy: ProxyConfig = {
      protocol: u.protocol.replace(/:$/, ""),
      host: u.hostname,
      port: Number(u.port) || (u.protocol === "https:" ? 443 : 80),
    };
    if (u.username || u.password)
      proxy.auth = { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
    return proxy;
  } catch {
    return null;
  }
}

/** The proxy for `target`: `config.proxy` if set, `false` = none, else HTTP(S)_PROXY minus NO_PROXY. */
export function resolveProxy(target: URL, config: InternalConfig): ProxyConfig | null {
  if (config.proxy === false) return null;
  if (config.proxy) return config.proxy;
  const raw = target.protocol === "https:" ? env("HTTPS_PROXY") : env("HTTP_PROXY");
  if (!raw || bypassed(target)) return null;
  return fromUrl(raw);
}

export function proxyAuthorization(proxy: ProxyConfig): string | undefined {
  if (!proxy.auth) return undefined;
  return `Basic ${Buffer.from(`${proxy.auth.username}:${proxy.auth.password}`).toString("base64")}`;
}

/** TLS options of a user-supplied https.Agent (ca, rejectUnauthorized, cert, key, ...). */
function agentTlsOptions(agent: unknown): tls.ConnectionOptions {
  return ((agent as { options?: tls.ConnectionOptions } | undefined)?.options ?? {}) as tls.ConnectionOptions;
}

/** An https.Agent that reaches every origin through `CONNECT` on an HTTP proxy, then speaks TLS. */
export class TunnelAgent extends https.Agent {
  constructor(
    private readonly proxy: ProxyConfig,
    private readonly tlsOptions: tls.ConnectionOptions,
  ) {
    super({ keepAlive: false });
  }

  // Async form of Agent#createConnection (the callback receives the socket once the tunnel is up).
  override createConnection(
    options: any,
    cb?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const target = `${options.host}:${options.port}`;
    const headers: Record<string, string> = { host: target };
    const auth = proxyAuthorization(this.proxy);
    if (auth) headers["proxy-authorization"] = auth;
    const connectReq = http.request({
      host: this.proxy.host,
      port: this.proxy.port,
      method: "CONNECT",
      path: target,
      headers,
    });
    connectReq.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        cb?.(new Error(`Proxy responded ${res.statusCode} to CONNECT ${target}`), socket);
        return;
      }
      const secure = tls.connect({
        ...this.tlsOptions,
        ...options,
        socket,
        servername: options.servername || options.host,
      });
      cb?.(null, secure);
    });
    connectReq.once("error", (err) => cb?.(err, undefined as unknown as Duplex));
    connectReq.end();
    return undefined;
  }
}

/** Rewrite request options so the request goes through `proxy`. */
export function applyProxy(
  options: http.RequestOptions,
  target: URL,
  proxy: ProxyConfig,
  config: InternalConfig,
): void {
  const headers = (options.headers ?? {}) as Record<string, string>;
  if (target.protocol === "https:") {
    options.agent = new TunnelAgent(proxy, agentTlsOptions(config.httpsAgent));
    return;
  }
  // Plain HTTP: absolute-form request line to the proxy.
  options.hostname = proxy.host;
  options.port = proxy.port;
  options.path = target.href;
  headers.host = target.host;
  const auth = proxyAuthorization(proxy);
  if (auth) headers["proxy-authorization"] = auth;
  options.headers = headers;
}
