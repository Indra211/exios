/** The parts of a URL exios needs (breaker keys, tracing). */
export interface UrlParts {
  href: string;
  /** With the trailing colon, lower case: `https:`. */
  protocol: string;
  /** Lower case, IPv6 without brackets. */
  hostname: string;
  /** Empty for the scheme's default port, like `URL#port`. */
  port: string;
  /** `protocol//host[:port]`, like `URL#origin`. */
  origin: string;
}

const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443", "ws:": "80", "wss:": "443" };
const ABSOLUTE = /^([a-z][a-z\d+\-.]*:)\/\/(?:[^/?#@]*@)?(\[[^\]]*\]|[^/?#:]*)(?::(\d*))?([/?#][^]*)?$/i;

/**
 * Parse with the platform `URL` when it is complete; otherwise (React Native's URL implements little
 * more than `href`) parse absolute http(s)-style URLs by hand. Undefined when the URL cannot be parsed.
 */
export function parseUrl(url: string, base?: string): UrlParts | undefined {
  try {
    const u = base === undefined ? new URL(url) : new URL(url, base);
    // Reading every part: an incomplete URL implementation throws here.
    const parts = { href: u.href, protocol: u.protocol, hostname: u.hostname, port: u.port, origin: u.origin };
    if (typeof parts.protocol === "string" && typeof parts.hostname === "string") {
      parts.hostname = parts.hostname.replace(/^\[|\]$/g, "");
      return parts;
    }
  } catch {
    // fall through to the manual parser
  }
  const m = ABSOLUTE.exec(url.trim());
  if (!m) return undefined;
  const protocol = m[1]!.toLowerCase();
  const rawHost = m[2]!.toLowerCase();
  let port = m[3] ?? "";
  if (port === DEFAULT_PORTS[protocol]) port = "";
  const host = port ? `${rawHost}:${port}` : rawHost;
  return {
    href: `${protocol}//${host}${m[4] ?? "/"}`,
    protocol,
    hostname: rawHost.replace(/^\[|\]$/g, ""),
    port,
    origin: `${protocol}//${host}`,
  };
}
