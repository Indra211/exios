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

/**
 * Left out of default keys. Cache directives steer caching itself (a `no-cache` refresh must update the
 * same entry); trace-context headers differ on every request and never change the response.
 */
const KEY_IGNORED_HEADERS = new Set([
  "cache-control",
  "pragma",
  "traceparent",
  "tracestate",
  "baggage",
  "b3",
  "x-b3-traceid",
  "x-b3-spanid",
  "x-b3-parentspanid",
  "x-b3-sampled",
  "x-b3-flags",
  "uber-trace-id",
  "sentry-trace",
]);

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
export function defaultRequestKey(
  config: InternalConfig,
  scope: KeyScope = "cache",
): string {
  const skip = config.correlationIdHeader?.toLowerCase();
  const parts: string[] = [];
  for (const k of Object.keys(config.headers).sort())
    if (k !== skip && !KEY_IGNORED_HEADERS.has(k)) parts.push(`${k}:${config.headers[k]}`);
  if (config.auth) parts.push(`auth:${config.auth.username}:${config.auth.password}`);
  parts.push(`rt:${config.responseType ?? ""}`);
  // What shapes `data`: callers with a different transform or decoding must not share it.
  parts.push(
    `shape:${fingerprint([config.transformResponse, config.responseEncoding, config.decompress])}`,
  );
  if (scope === "dedupe") {
    // The shared request runs with ONE caller's policy; only callers with the same policy may share it.
    parts.push(
      `policy:${fingerprint([
        config.timeout,
        config.totalTimeout,
        config.validateStatus,
        config.retry,
        config.breaker,
        config.adapter,
        config.maxContentLength,
        config.maxRedirects,
        config.transitional,
      ])}`,
    );
  }
  return `${requestTarget(config)} #${hash(parts.join("\n"))}`;
}

export type KeyScope = "cache" | "dedupe";

/** Stable ids for functions: the same function always gets the same id; ids never leak functions. */
const fnIds = new WeakMap<object, number>();
let nextFnId = 0;

/**
 * Deterministic text for a config value: functions become stable ids (the same function, e.g. a shared
 * default, matches; an inline arrow function per call does not), objects are key-sorted.
 */
function fingerprint(v: unknown): string {
  if (typeof v === "function") {
    let id = fnIds.get(v);
    if (id === undefined) fnIds.set(v, (id = ++nextFnId));
    return `f${id}`;
  }
  if (v === null || typeof v !== "object") return v === undefined ? "u" : JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(fingerprint).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${k}:${fingerprint(o[k])}`)
    .join(",")}}`;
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
  scope: KeyScope = "cache",
): string | undefined {
  if (!opts.methods.includes(config.method)) return undefined;
  if (config.responseType === "stream") return undefined; // a body can be read only once
  if (opts.key) return opts.key(config);
  if (config.data !== undefined) return undefined; // bodies are not part of the default key
  return defaultRequestKey(config, scope);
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
  // structuredClone silently turns class instances into plain objects: refuse instead.
  if (!clonesFaithfully(data, new Set())) return { ok: false, value: data };
  try {
    if (typeof structuredClone === "function") return { ok: true, value: structuredClone(data) };
    return { ok: true, value: manualClone(data, new Map()) }; // e.g. React Native (no structuredClone)
  } catch {
    return { ok: false, value: data };
  }
}

/**
 * Deep copy of the values `clonesFaithfully` accepts, for runtimes without structuredClone. Blobs are
 * immutable, so they are shared; FormData (mutable, not copyable here) throws, so it is not cached.
 */
function manualClone(v: unknown, seen: Map<object, unknown>): unknown {
  if (v === null || typeof v !== "object") return v;
  if (seen.has(v)) return seen.get(v);
  const p = proto(v);
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    seen.set(v, out);
    for (const x of v) out.push(manualClone(x, seen));
    return out;
  }
  if (v instanceof Map) {
    const out = new Map();
    seen.set(v, out);
    for (const [k, x] of v) out.set(manualClone(k, seen), manualClone(x, seen));
    return out;
  }
  if (v instanceof Set) {
    const out = new Set();
    seen.set(v, out);
    for (const x of v) out.add(manualClone(x, seen));
    return out;
  }
  if (p === Date.prototype) return new Date((v as Date).getTime());
  if (p === RegExp.prototype) return new RegExp((v as RegExp).source, (v as RegExp).flags);
  if (p === ArrayBuffer.prototype) return (v as ArrayBuffer).slice(0);
  if (ArrayBuffer.isView(v)) {
    const buf = v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
    const C = v.constructor as new (b: ArrayBufferLike) => unknown;
    return new C(buf);
  }
  if (isType(v, "Blob")) return v;
  if (p === Object.prototype || p === null) {
    const out: Record<string, unknown> = p === null ? Object.create(null) : {};
    seen.set(v, out);
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const value = manualClone(x, seen);
      // An own "__proto__" key (JSON.parse makes those) must stay a key, not become the prototype.
      if (k === "__proto__") Object.defineProperty(out, k, { value, enumerable: true, writable: true, configurable: true });
      else out[k] = value;
    }
    return out;
  }
  throw new TypeError("not cloneable"); // FormData and anything unexpected
}

const proto = (v: object) => Object.getPrototypeOf(v);
const VIEW_TYPES = [
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array",
  "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "DataView",
];
const isType = (v: unknown, name: string) => {
  const C = (globalThis as Record<string, unknown>)[name];
  return typeof C === "function" && v instanceof (C as new () => unknown);
};

/** True when structuredClone(v) gives back the same kinds of values (no class instances, no functions). */
function clonesFaithfully(v: unknown, seen: Set<object>): boolean {
  if (typeof v === "function" || typeof v === "symbol") return false;
  if (v === null || typeof v !== "object") return true;
  if (seen.has(v)) return true; // structuredClone keeps cycles
  seen.add(v);
  if (Array.isArray(v)) return proto(v) === Array.prototype && v.every((x) => clonesFaithfully(x, seen));
  if (v instanceof Map) return proto(v) === Map.prototype && [...v].every(([k, x]) => clonesFaithfully(k, seen) && clonesFaithfully(x, seen));
  if (v instanceof Set) return proto(v) === Set.prototype && [...v].every((x) => clonesFaithfully(x, seen));
  const p = proto(v);
  if (p === Object.prototype || p === null)
    return Object.values(v as Record<string, unknown>).every((x) => clonesFaithfully(x, seen));
  return (
    p === Date.prototype ||
    p === RegExp.prototype ||
    p === ArrayBuffer.prototype ||
    VIEW_TYPES.some((name) => p === (globalThis as Record<string, any>)[name]?.prototype) || // exact built-ins only: byte-array subclasses would come back as Uint8Array
    isType(v, "Blob") ||
    isType(v, "FormData")
  );
}

/** Report a provider failure without failing the request (the cache is an optimisation). */
export function reportCacheError(op: string, err: unknown): void {
  if (typeof console !== "undefined") console.error(`[exios] cache provider ${op} failed:`, err);
}
