import type {
  BreakerConfig,
  ExiosDefaults,
  HeadersDefaults,
  RetryConfig,
} from "../types";
import {
  defaultTransformRequest,
  defaultTransformResponse,
} from "./transforms";

// Frozen (arrays too) so no request or interceptor can change the library defaults; resolve copies them.
export const DEFAULT_RETRY: RetryConfig = Object.freeze({
  retries: 3,
  methods: Object.freeze([
    "get",
    "head",
    "options",
    "put",
    "delete",
  ]) as RetryConfig["methods"],
  statusCodes: Object.freeze([408, 429, 500, 502, 503, 504]) as number[],
  retryOnNetworkError: true,
  baseDelayMs: 300,
  maxDelayMs: 30000,
  factor: 2,
  jitter: "full",
  respectRetryAfter: true,
});

export const DEFAULT_BREAKER: BreakerConfig = Object.freeze({
  failureThreshold: 5,
  minRequests: 10,
  failureRateThreshold: 0.5,
  resetTimeoutMs: 30000,
  halfOpenMaxRequests: 1,
  successThreshold: 1,
});

/** Fresh `defaults.headers` with every axios bucket present. */
export function createHeaderBuckets(
  common: HeadersDefaults["common"] = {},
): HeadersDefaults {
  return {
    common,
    get: {},
    post: {},
    put: {},
    patch: {},
    delete: {},
    head: {},
    options: {},
  };
}

export function createDefaults(): ExiosDefaults {
  return {
    adapter: ["xhr", "http", "fetch"],
    xsrfCookieName: "XSRF-TOKEN",
    xsrfHeaderName: "X-XSRF-TOKEN",
    maxRedirects: 21,
    decompress: true,
    timeout: 0,
    responseType: "json",
    headers: createHeaderBuckets({
      Accept: "application/json, text/plain, */*",
    }),
    transformRequest: [defaultTransformRequest],
    transformResponse: [defaultTransformResponse],
    validateStatus: (s) => s >= 200 && s < 300,
    maxContentLength: -1,
    maxBodyLength: -1,
    transitional: { silentJSONParsing: true, clarifyTimeoutError: false },
    retry: {
      ...DEFAULT_RETRY,
      methods: [...DEFAULT_RETRY.methods],
      statusCodes: [...DEFAULT_RETRY.statusCodes],
    },
    breaker: { ...DEFAULT_BREAKER },
  };
}
