import type {
  CacheConfig,
  CacheEntry,
  CacheProvider,
  DedupeConfig,
  ExiosRequestConfig,
  InternalConfig,
  Method,
} from "../types";
import { buildFullPath, buildURL } from "./buildURL";
import { bad } from "./resilienceConfig";

const SAFE_METHODS: readonly Lowercase<Method>[] = Object.freeze(["get", "head"]);

/** In-memory LRU cache: the default provider. Expired entries are dropped when read. */
export class MemoryCache implements CacheProvider {
  private readonly map = new Map<string, CacheEntry>();
  readonly maxEntries: number;

  constructor(options: { maxEntries?: number } = {}) {
    const max = options.maxEntries ?? 100;
    if (!Number.isInteger(max) || max < 1) bad("maxEntries", max, "an integer >= 1");
    this.maxEntries = max;
  }

  get size(): number {
    return this.map.size;
  }

  get(key: string): CacheEntry | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    if (entry.expiresAt <= Date.now()) return undefined;
    this.map.set(key, entry); // most recently used goes last
    return entry;
  }

  set(key: string, entry: CacheEntry): void {
    this.map.delete(key);
    this.map.set(key, entry);
    while (this.map.size > this.maxEntries)
      this.map.delete(this.map.keys().next().value as string);
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  keys(): Iterable<string> {
    return [...this.map.keys()];
  }
}

/** cyrb53: fast, dependency-free 53-bit string hash (not cryptographic; only partitions keys). */
function hash(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Headers that steer caching itself: a refresh (`no-cache`) must update the same entry. */
const CACHE_DIRECTIVE_HEADERS = new Set(["cache-control", "pragma"]);

/** `METHOD full-url-with-params`: the readable part of a default key (used by `invalidate`). */
export function requestTarget(config: ExiosRequestConfig): string {
  const url = buildURL(
    buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls),
    config.params,
    config.paramsSerializer,
  );
  return `${(config.method ?? "get").toUpperCase()} ${url}`;
}

/**
 * Default key: method, full URL with params, and a hash of every header, `auth` and `responseType`, so
 * requests made with different credentials never share an entry. Secrets never appear in the key text.
 */
export function defaultRequestKey(config: InternalConfig): string {
  const skip = config.correlationIdHeader?.toLowerCase();
  const parts: string[] = [];
  for (const k of Object.keys(config.headers).sort())
    if (k !== skip && !CACHE_DIRECTIVE_HEADERS.has(k)) parts.push(`${k}:${config.headers[k]}`);
  if (config.auth) parts.push(`auth:${config.auth.username}:${config.auth.password}`);
  parts.push(`rt:${config.responseType ?? ""}`);
  return `${requestTarget(config)} #${hash(parts.join("\n"))}`;
}

/** The URL part of a default key, or undefined for a custom key. */
export function keyURL(key: string): string | undefined {
  const sp = key.indexOf(" ");
  const h = key.lastIndexOf(" #");
  return sp > 0 && h > sp ? key.slice(sp + 1, h) : undefined;
}

/** Key for this request, or undefined when it must not be cached / deduplicated. */
export function keyFor(
  config: InternalConfig,
  opts: { methods: readonly string[]; key?: (c: InternalConfig) => string | undefined },
): string | undefined {
  if (!opts.methods.includes(config.method)) return undefined;
  if (config.responseType === "stream") return undefined; // a body can be read only once
  if (opts.key) return opts.key(config);
  if (config.data !== undefined) return undefined; // bodies are not part of the default key
  return defaultRequestKey(config);
}

function checkMethods(name: string, m: unknown): Lowercase<Method>[] {
  if (!Array.isArray(m)) bad(name, m, "an array");
  return m.map((x) => String(x).toLowerCase()) as Lowercase<Method>[];
}

export function resolveDedupe(
  v: ExiosRequestConfig["dedupe"],
): false | { methods: Lowercase<Method>[]; key?: DedupeConfig["key"] } {
  if (v === undefined || v === false) return false;
  if (v === true) return { methods: [...SAFE_METHODS] };
  if (typeof v !== "object" || v === null) bad("dedupe", v, "a boolean or an object");
  if (v.key !== undefined && typeof v.key !== "function") bad("dedupe.key", v.key, "a function");
  return { methods: checkMethods("dedupe.methods", v.methods ?? SAFE_METHODS), key: v.key };
}

export function resolveCache(v: ExiosRequestConfig["cache"]): false | CacheConfig {
  if (v === undefined || v === false) return false;
  const o = v === true ? {} : v;
  if (typeof o !== "object" || o === null) bad("cache", v, "a boolean or an object");
  const ttl = o.ttl ?? 60_000;
  if (typeof ttl !== "number" || !(ttl > 0) || !Number.isFinite(ttl))
    bad("cache.ttl", ttl, "a finite number > 0");
  if (o.key !== undefined && typeof o.key !== "function") bad("cache.key", o.key, "a function");
  const p = o.provider;
  if (p !== undefined && (typeof p !== "object" || p === null || typeof p.get !== "function" || typeof p.set !== "function"))
    bad("cache.provider", p, "an object with get/set/delete/clear");
  return {
    ttl,
    methods: checkMethods("cache.methods", o.methods ?? SAFE_METHODS),
    key: o.key,
    provider: p,
    respectCacheControl: o.respectCacheControl ?? true,
  };
}

/** Parsed Cache-Control directives (lower-case names). */
export function parseCacheControl(value: unknown): Map<string, string | true> {
  const out = new Map<string, string | true>();
  const raw = Array.isArray(value) ? value.join(",") : value;
  if (typeof raw !== "string") return out;
  for (const part of raw.split(",")) {
    const [k, v] = part.split("=", 2).map((s) => s.trim());
    if (k) out.set(k.toLowerCase(), v === undefined ? true : v.replace(/^"|"$/g, ""));
  }
  return out;
}

/** structuredClone when possible; `ok: false` when the value cannot be cloned. */
export function cloneData(data: unknown): { ok: boolean; value: unknown } {
  if (data === null || typeof data !== "object") return { ok: true, value: data };
  if (typeof structuredClone !== "function") return { ok: false, value: data };
  try {
    return { ok: true, value: structuredClone(data) };
  } catch {
    return { ok: false, value: data };
  }
}

/** Report a provider failure without failing the request (the cache is an optimisation). */
export function reportCacheError(op: string, err: unknown): void {
  if (typeof console !== "undefined") console.error(`[exios] cache provider ${op} failed:`, err);
}
