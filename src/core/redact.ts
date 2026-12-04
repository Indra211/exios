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
 * Log-safe URL: `user:password@` is removed and credential-like query values are redacted. Relative
 * URLs stay relative. Anything that does not parse is returned without its query string.
 */
export function redactURL(url: string): string {
  const absolute = /^[a-z][a-z\d+\-.]*:\/\//i.test(url);
  let u: URL;
  try {
    u = absolute ? new URL(url) : new URL(url, "http://exios.invalid");
  } catch {
    const q = url.indexOf("?");
    return q === -1 ? url : url.slice(0, q);
  }
  u.username = "";
  u.password = "";
  let changed = false;
  const params = new URLSearchParams(u.search);
  for (const k of new Set(params.keys()))
    if (SENSITIVE_QUERY_PARAMS.has(k.toLowerCase())) {
      params.set(k, REDACTED);
      changed = true;
    }
  if (changed) u.search = params.toString().replaceAll("%5BREDACTED%5D", REDACTED);
  if (absolute) return u.href;
  // Relative: keep exactly the path the caller wrote (only the query may have changed).
  const q = url.indexOf("?");
  const path = q === -1 ? url : url.slice(0, q);
  return changed ? path + u.search : url;
}
