import type { ExiosRequestConfig, Method, RawHeaders } from "../types";

export const HEADER_BUCKETS = [
  "common",
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
] as const;

export function normalizeHeaders(h?: RawHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  if (typeof Headers !== "undefined" && h instanceof Headers) {
    h.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    return out;
  }
  for (const [k, v] of Object.entries(h)) {
    if (v === null || v === undefined || v === false) continue;
    out[k.toLowerCase()] = String(v);
  }
  return out;
}

export function flattenHeaders(
  h: ExiosRequestConfig["headers"],
  method: Lowercase<Method>,
): Record<string, string> {
  if (!h) return {};
  if (typeof Headers !== "undefined" && h instanceof Headers)
    return normalizeHeaders(h);
  const src = h as Record<string, unknown>;
  const isBucket = (k: string) =>
    (HEADER_BUCKETS as readonly string[]).includes(k.toLowerCase());
  const bucket = (name: string) => {
    const key = Object.keys(src).find((k) => k.toLowerCase() === name);
    const v = key === undefined ? undefined : src[key];
    return v && typeof v === "object" ? (v as RawHeaders) : undefined;
  };
  const top: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (isBucket(k)) continue;
    Object.assign(top, normalizeHeaders({ [k]: v as any }));
  }
  return {
    ...normalizeHeaders(bucket("common")),
    ...normalizeHeaders(bucket(method)),
    ...top,
  };
}

/**
 * Normalise headers that user code may have edited after resolve (e.g. in a request interceptor):
 * lowercase keys, last write wins, a null/undefined/false value removes the header. Bucket keys
 * (`common`, `get`, ...) are flattened first so they never become literal header values.
 */
export function finalizeHeaders(
  h: unknown,
  method: Lowercase<Method>,
): Record<string, string> {
  if (!h || typeof h !== "object") return {};
  if (typeof Headers !== "undefined" && h instanceof Headers)
    return normalizeHeaders(h);
  const src = h as Record<string, unknown>;
  const isBucket = (k: string) =>
    (HEADER_BUCKETS as readonly string[]).includes(k.toLowerCase());
  const out: Record<string, string> = {};
  for (const name of ["common", method]) {
    for (const [k, v] of Object.entries(src)) {
      if (k.toLowerCase() === name && v && typeof v === "object")
        Object.assign(out, normalizeHeaders(v as RawHeaders));
    }
  }
  for (const [k, v] of Object.entries(src)) {
    if (isBucket(k)) continue;
    const lk = k.toLowerCase();
    if (v === null || v === undefined || v === false) delete out[lk];
    else out[lk] = String(v);
  }
  return out;
}

export function headersToObject(h: Headers): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  h.forEach((v, k) => {
    if (k.toLowerCase() !== "set-cookie") out[k.toLowerCase()] = v;
  });
  if (h.has("set-cookie")) {
    const cookies = (h as any).getSetCookie?.() as string[] | undefined;
    out["set-cookie"] = cookies ?? (h.get("set-cookie") as string);
  }
  return out;
}
