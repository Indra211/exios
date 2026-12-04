import type { ExiosRequestConfig } from "../types";

const ABSOLUTE_URL = /^([a-z][a-z\d+\-.]*:)?\/\//i;

export function encode(s: string): string {
  return encodeURIComponent(s)
    .replace(/%3A/gi, ":")
    .replace(/%24/g, "$")
    .replace(/%2C/gi, ",")
    .replace(/%20/g, "+")
    .replace(/%5B/gi, "[")
    .replace(/%5D/gi, "]");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function serializeParams(
  params: any,
  opts: { indexes?: boolean | null; encode?: (s: string) => string } = {},
): string {
  if (params === undefined || params === null) return "";
  if (params instanceof URLSearchParams) return params.toString();
  const enc = opts.encode ?? encode;
  const indexes = opts.indexes === undefined ? false : opts.indexes;
  const parts: string[] = [];

  const add = (key: string, value: unknown): void => {
    if (value === undefined || value === null) return;
    if (value instanceof Date) {
      parts.push(`${enc(key)}=${enc(value.toISOString())}`);
    } else if (Array.isArray(value)) {
      value.forEach((item, i) =>
        add(indexes === null ? key : `${key}[${indexes ? i : ""}]`, item),
      );
    } else if (isPlainObject(value)) {
      for (const k of Object.keys(value)) add(`${key}[${k}]`, value[k]);
    } else {
      parts.push(`${enc(key)}=${enc(String(value))}`);
    }
  };

  for (const k of Object.keys(params)) add(k, params[k]);
  return parts.join("&");
}

export function buildURL(
  url: string,
  params?: any,
  serializer?: ExiosRequestConfig["paramsSerializer"],
): string {
  const hash = url.indexOf("#");
  if (hash !== -1) url = url.slice(0, hash);
  if (params === undefined || params === null) return url;

  let serialized: string;
  if (typeof serializer === "function") serialized = serializer(params);
  else if (serializer?.serialize) serialized = serializer.serialize(params);
  else serialized = serializeParams(params, serializer ?? {});

  if (!serialized) return url;
  if (url.endsWith("?") || url.endsWith("&")) return url + serialized;
  return url + (url.includes("?") ? "&" : "?") + serialized;
}

export function buildFullPath(
  baseURL: string | undefined,
  url: string | undefined,
  allowAbsoluteUrls = true,
): string {
  const u = url ?? "";
  if (!baseURL) return u;
  if (allowAbsoluteUrls && ABSOLUTE_URL.test(u)) return u;
  if (!u) return baseURL;
  return `${trimSlashes(baseURL, "end")}/${trimSlashes(u, "start")}`;
}

/** Strip leading or trailing slashes in linear time (`/\/+$/` is quadratic on long slash runs). */
function trimSlashes(s: string, side: "start" | "end"): string {
  if (side === "start") {
    let i = 0;
    while (s.charCodeAt(i) === 47) i++;
    return s.slice(i);
  }
  let j = s.length;
  while (j > 0 && s.charCodeAt(j - 1) === 47) j--;
  return s.slice(0, j);
}
