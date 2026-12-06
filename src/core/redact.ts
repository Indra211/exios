export const REDACTED = "[REDACTED]";

/** Lower-case header names whose values are never written to logs or `toJSON()`. */
export const SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-xsrf-token",
  "x-csrf-token",
]);

/** Copy of `headers` with sensitive values replaced (case-insensitive names). */
export function redactHeaders<V>(
  headers: Record<string, V> | undefined,
): Record<string, V | string> | undefined {
  if (!headers || typeof headers !== "object") return headers;
  const out: Record<string, V | string> = {};
  for (const [k, v] of Object.entries(headers))
    out[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) ? REDACTED : v;
  return out;
}

/** Log-safe copy of a request config: credentials, sensitive headers and the body are redacted. */
export function redactConfig<C extends object>(config: C | undefined): C | undefined {
  if (!config || typeof config !== "object") return config;
  const c = { ...config } as Record<string, any>;
  if (c.headers && typeof c.headers === "object") c.headers = redactHeaders(c.headers);
  if (c.auth) c.auth = { username: c.auth.username, password: REDACTED };
  if (c.proxy && typeof c.proxy === "object" && c.proxy.auth)
    c.proxy = { ...c.proxy, auth: { username: c.proxy.auth.username, password: REDACTED } };
  if (c.data !== undefined) c.data = REDACTED;
  return c as C;
}

/** Query parameters whose values are credentials (lower-case), redacted by `redactURL`. */
export const SENSITIVE_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "access_token",
  "api_key",
  "apikey",
  "auth",
  "client_secret",
  "id_token",
  "key",
  "password",
  "refresh_token",
  "secret",
  "sig",
  "signature",
  "token",
  "awsaccesskeyid",
  "x-amz-credential",
  "x-amz-security-token",
  "x-amz-signature",
  "x-goog-credential",
  "x-goog-signature",
]);

/**
 * Log-safe URL: `user:password@` is removed and credential-like query values are redacted. Plain string
 * work (no `URL`, which is incomplete on React Native); every other character is kept as written.
 */
export function redactURL(url: string): string {
  let out = url.replace(/^([a-z][a-z\d+\-.]*:\/\/)[^/?#@]*@/i, "$1");
  const q = out.indexOf("?");
  if (q === -1) return out;
  const h = out.indexOf("#", q);
  const end = h === -1 ? out.length : h;
  const query = out
    .slice(q + 1, end)
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      let key = rawKey;
      try {
        key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      } catch {
        // keep the raw key
      }
      return SENSITIVE_QUERY_PARAMS.has(key.toLowerCase()) ? `${rawKey}=${REDACTED}` : pair;
    })
    .join("&");
  out = out.slice(0, q + 1) + query + out.slice(end);
  return out;
}
