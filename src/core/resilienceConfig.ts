import { ExiosError } from "../errors/ExiosError";
import type { BreakerConfig, ExiosRequestConfig, RetryConfig } from "../types";
import { DEFAULT_BREAKER, DEFAULT_RETRY } from "./defaults";

/** Copy of `o` without the keys whose value is `undefined` ("not set" never overrides a default). */
export function defined<T extends object>(o: T | undefined): Partial<T> {
  const out: Partial<T> = {};
  if (!o) return out;
  for (const [k, v] of Object.entries(o))
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out;
}

export function bad(name: string, value: unknown, rule: string): never {
  throw new ExiosError(
    `ERR_BAD_OPTION_VALUE: ${name} must be ${rule} (got ${String(value)})`,
    ExiosError.ERR_BAD_OPTION_VALUE,
  );
}

const isNum = (v: unknown): v is number =>
  typeof v === "number" && !Number.isNaN(v);

function check(
  name: string,
  v: unknown,
  ok: (n: number) => boolean,
  rule: string,
): void {
  if (!isNum(v) || !ok(v)) bad(name, v, rule);
}

const nonNegFinite = (n: number) => n >= 0 && Number.isFinite(n);

/** Fill a retry config from the defaults, copy its arrays, and validate the numbers. */
export function resolveRetry(
  v: ExiosRequestConfig["retry"],
): false | RetryConfig {
  if (v === false) return false;
  if (v !== undefined && (typeof v !== "object" || v === null))
    bad("retry", v, "false or an object");
  const r: RetryConfig = { ...DEFAULT_RETRY, ...defined(v) };
  if (!Array.isArray(r.methods)) bad("retry.methods", r.methods, "an array");
  if (!Array.isArray(r.statusCodes))
    bad("retry.statusCodes", r.statusCodes, "an array");
  r.methods = [...r.methods];
  r.statusCodes = [...r.statusCodes];
  check(
    "retry.retries",
    r.retries,
    nonNegFinite,
    "a non-negative finite number",
  );
  check(
    "retry.baseDelayMs",
    r.baseDelayMs,
    nonNegFinite,
    "a non-negative finite number",
  );
  check(
    "retry.maxDelayMs",
    r.maxDelayMs,
    nonNegFinite,
    "a non-negative finite number",
  );
  if (r.maxElapsedMs !== undefined) {
    check(
      "retry.maxElapsedMs",
      r.maxElapsedMs,
      nonNegFinite,
      "a non-negative finite number",
    );
  }
  check(
    "retry.factor",
    r.factor,
    (n) => n >= 1 && Number.isFinite(n),
    "a finite number >= 1",
  );
  return r;
}

/** Fill a breaker config from the defaults and validate the numbers. */
export function resolveBreaker(
  v: ExiosRequestConfig["breaker"],
): false | BreakerConfig {
  if (v === false) return false;
  if (v !== undefined && (typeof v !== "object" || v === null))
    bad("breaker", v, "false or an object");
  const b: BreakerConfig = { ...DEFAULT_BREAKER, ...defined(v) };
  const positive = (n: number) => n > 0;
  check(
    "breaker.failureThreshold",
    b.failureThreshold,
    positive,
    "a number > 0",
  );
  check("breaker.resetTimeoutMs", b.resetTimeoutMs, positive, "a number > 0");
  check("breaker.minRequests", b.minRequests, positive, "a number > 0");
  check(
    "breaker.failureRateThreshold",
    b.failureRateThreshold,
    (n) => n > 0 && n <= 1,
    "in (0, 1]",
  );
  check(
    "breaker.halfOpenMaxRequests",
    b.halfOpenMaxRequests,
    (n) => n >= 1,
    "a number >= 1",
  );
  check(
    "breaker.successThreshold",
    b.successThreshold,
    (n) => n >= 1,
    "a number >= 1",
  );
  if (b.windowMs !== undefined)
    check("breaker.windowMs", b.windowMs, positive, "a number > 0");
  return b;
}
