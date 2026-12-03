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
