import type { Hop } from "./index";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const CREDENTIALS = ["authorization", "cookie", "proxy-authorization"];
const BODY_HEADERS = ["content-type", "content-length", "transfer-encoding"];

/**
 * The next hop for a redirect response, or null when `status` is not a redirect we follow.
 * 303 → GET; 301/302 after POST → GET (as browsers and axios do); 307/308 keep method and body.
 * A different host or port drops credentials so they never leak to another server.
 */
export function nextRedirect(
  hop: Hop,
  status: number,
  location: string | undefined,
): Hop | null {
  if (!REDIRECTS.has(status) || !location) return null;
  const url = new URL(location, hop.url);
  const headers = { ...hop.headers };
  let { method, body } = hop;
  if (
    (status === 303 && method !== "HEAD") ||
    ((status === 301 || status === 302) && method === "POST")
  ) {
    method = "GET";
    body = {};
    for (const h of BODY_HEADERS) delete headers[h];
  }
  // Another host/port, or a downgrade away from https, must not receive credentials.
  const downgrade = hop.url.protocol === "https:" && url.protocol !== "https:";
  if (url.host !== hop.url.host || downgrade) for (const h of CREDENTIALS) delete headers[h];
  return { url, method, headers, body };
}

/** 307/308 must resend the body; a one-shot stream cannot be resent. */
export function canReplay(next: Hop): boolean {
  return next.body.data === undefined || Buffer.isBuffer(next.body.data);
}
