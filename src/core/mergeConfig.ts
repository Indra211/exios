import { assertEncoding } from "../adapters/shared";
import { ExiosError } from "../errors/ExiosError";
import type { ExiosRequestConfig, InternalConfig } from "../types";
import { DEFAULT_BREAKER, DEFAULT_RETRY } from "./defaults";
import {
  finalizeHeaders,
  flattenHeaders,
  HEADER_BUCKETS,
  normalizeHeaders,
} from "./headers";
import { defined, resolveBreaker, resolveRetry } from "./resilienceConfig";

type AnyObj = Record<string, any>;

const isPlainObject = (v: unknown): v is AnyObj => {
  if (typeof v !== "object" || v === null) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
const isBucket = (k: string) =>
  (HEADER_BUCKETS as readonly string[]).includes(k.toLowerCase());
const SHALLOW_MERGE = new Set([
  "auth",
  "transitional",
  "fetchOptions",
  "metadata",
  "cache",
  "dedupe",
]);

/** Set k on target, replacing any existing key that differs only by case. */
function setCI(target: AnyObj, k: string, v: unknown): void {
  const lk = k.toLowerCase();
  for (const existing of Object.keys(target)) {
    if (existing.toLowerCase() === lk) delete target[existing];
  }
  target[k] = v;
}

function toPlainHeaders(h: unknown): AnyObj {
  if (!h) return {};
  if (typeof Headers !== "undefined" && h instanceof Headers)
    return normalizeHeaders(h);
  return h as AnyObj;
}

function mergeFlat(a: AnyObj, b: AnyObj): AnyObj {
  const out: AnyObj = { ...a };
  for (const [k, v] of Object.entries(b)) setCI(out, k, v);
  return out;
}

function mergeHeaders(a: unknown, b: unknown): AnyObj {
  const pa = toPlainHeaders(a);
  const pb = toPlainHeaders(b);
  const out: AnyObj = {};
  for (const [k, v] of Object.entries(pa))
    setCI(out, k, isBucket(k) && isPlainObject(v) ? { ...v } : v);
  for (const [k, v] of Object.entries(pb)) {
    const existingKey = Object.keys(out).find(
      (e) => e.toLowerCase() === k.toLowerCase(),
    );
    const existing = existingKey === undefined ? undefined : out[existingKey];
    if (isBucket(k) && isPlainObject(v) && isPlainObject(existing))
      setCI(out, k, mergeFlat(existing, v));
    else setCI(out, k, isBucket(k) && isPlainObject(v) ? { ...v } : v);
  }
  return out;
}

export function mergeRetry(
  a: ExiosRequestConfig["retry"],
  b: ExiosRequestConfig["retry"],
): ExiosRequestConfig["retry"] {
  if (b === false) return false;
  if (b === undefined) return a;
  return { ...(a || DEFAULT_RETRY), ...defined(b) };
}

export function mergeBreaker(
  a: ExiosRequestConfig["breaker"],
  b: ExiosRequestConfig["breaker"],
): ExiosRequestConfig["breaker"] {
  if (b === false) return false;
  if (b === undefined) return a;
  return { ...(a || DEFAULT_BREAKER), ...defined(b) };
}

export function mergeConfig(
  a: ExiosRequestConfig,
  b: ExiosRequestConfig = {},
): ExiosRequestConfig {
  const out: AnyObj = {};
  const A = a as AnyObj;
  const B = b as AnyObj;
  for (const k of new Set([...Object.keys(A), ...Object.keys(B)])) {
    if (
      k === "url" ||
      k === "method" ||
      k === "data" ||
      k === "headers" ||
      k === "retry" ||
      k === "breaker"
    )
      continue;
    if (SHALLOW_MERGE.has(k) && isPlainObject(A[k]) && isPlainObject(B[k]))
      out[k] = { ...A[k], ...B[k] };
    else out[k] = B[k] !== undefined ? B[k] : A[k];
  }
  out.url = B.url;
  out.method = B.method;
  out.data = B.data;
  out.headers = mergeHeaders(A.headers, B.headers);
  const retry = mergeRetry(a.retry, b.retry);
  const breaker = mergeBreaker(a.breaker, b.breaker);
  if (retry !== undefined) out.retry = retry;
  if (breaker !== undefined) out.breaker = breaker;
  return out as ExiosRequestConfig;
}

/** Throws ExiosError ERR_BAD_OPTION_VALUE on an invalid retry/breaker value. */
export function resolveConfig(merged: ExiosRequestConfig): InternalConfig {
  const method = (
    merged.method ?? "get"
  ).toLowerCase() as InternalConfig["method"];
  const { retry, breaker, headers: _h, ...rest } = merged;
  return {
    ...rest,
    method,
    headers: normalizeHeaders(flattenHeaders(merged.headers, method)),
    retry: resolveRetry(retry),
    breaker: resolveBreaker(breaker),
  };
}

/**
 * Re-resolve a config after request interceptors ran: interceptors may set mixed-case headers,
 * an upper-case method, or replace retry/breaker with partial objects. Same validation as resolveConfig.
 */
export function finalizeConfig(config: InternalConfig): InternalConfig {
  assertEncoding(config);
  const method = (
    config.method ?? "get"
  ).toLowerCase() as InternalConfig["method"];
  return {
    ...config,
    method,
    headers: finalizeHeaders(config.headers, method),
    retry: resolveRetry(config.retry),
    breaker: resolveBreaker(config.breaker),
  };
}

export function assertRequestBreaker(b: unknown): void {
  if (b === undefined || b === false) return;
  if (typeof b !== "object" || b === null) {
    throw new ExiosError(
      "Per-request breaker must be false or an object",
      ExiosError.ERR_BAD_OPTION_VALUE,
    );
  }
  const bad = Object.keys(b).filter((k) => k !== "key" && k !== "isFailure");
  if (bad.length) {
    throw new ExiosError(
      `ERR_BAD_OPTION_VALUE: per-request breaker only accepts "key" and "isFailure" (got ${bad.join(", ")})`,
      ExiosError.ERR_BAD_OPTION_VALUE,
    );
  }
}
