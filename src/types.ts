import type { CancelToken } from "./cancel/CancelToken";
import type { ExiosError } from "./errors/ExiosError";

export type Method =
  | "get"
  | "post"
  | "put"
  | "patch"
  | "delete"
  | "head"
  | "options"
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS";
export type ResponseType =
  | "json"
  | "text"
  | "blob"
  | "arraybuffer"
  | "formData"
  | "stream";
export type HeaderValue = string | number | boolean | null | undefined;
export type RawHeaders = Record<string, HeaderValue> | Headers;
/** Per-method header buckets on `defaults.headers` (axios shape); every bucket always exists. */
export type HeadersDefaults = { common: Record<string, HeaderValue> } & Record<
  Lowercase<Method>,
  Record<string, HeaderValue>
>;

export type AdapterName = "xhr" | "http" | "fetch";
export type AdapterFn = (config: InternalConfig) => Promise<ExiosResponse>;
export type AdapterConfig = AdapterName | AdapterFn | Array<AdapterName | AdapterFn>;
export interface ProxyConfig {
  protocol?: string;
  host: string;
  port: number;
  auth?: { username: string; password: string };
}

export interface Outcome {
  error?: ExiosError;
  response?: ExiosResponse;
} // raw attempt outcome
export interface RetryConfig {
  retries: number;
  methods: Lowercase<Method>[];
  statusCodes: number[];
  retryOnNetworkError: boolean;
  baseDelayMs: number;
  maxDelayMs: number;
  factor: number;
  jitter: "full" | "none";
  respectRetryAfter: boolean;
  maxElapsedMs?: number;
  shouldRetry?: (
    ctx: Outcome & { attempt: number; config: InternalConfig },
  ) => boolean | Promise<boolean>;
  onRetry?: (ctx: Outcome & { attempt: number; delayMs: number }) => void;
}
export interface BreakerConfig {
  failureThreshold: number;
  windowMs?: number;
  minRequests: number;
  failureRateThreshold: number;
  resetTimeoutMs: number;
  halfOpenMaxRequests: number;
  successThreshold: number;
  isFailure?: (o: Outcome) => boolean;
  key?: (config: InternalConfig) => string;
  onStateChange?: (key: string, from: BreakerState, to: BreakerState) => void;
}
export type BreakerState = "closed" | "open" | "half-open";
export type RequestBreakerOverride =
  | false
  | Pick<Partial<BreakerConfig>, "key" | "isFailure">;

export interface ProgressEvent {
  loaded: number;
  total?: number;
  progress?: number;
  bytes: number;
  rate?: number;
  estimated?: number;
  upload?: true;
  download?: true;
  event?: undefined;
}
export type Transformer = (
  this: InternalConfig,
  data: any,
  headers: Record<string, string>,
  status?: number,
) => any;

export interface ExiosRequestConfig<D = any> {
  url?: string;
  method?: Method;
  baseURL?: string;
  allowAbsoluteUrls?: boolean;
  headers?:
    | RawHeaders
    | (Partial<HeadersDefaults> &
        Record<string, HeaderValue | Record<string, HeaderValue>>);
  params?: any;
  paramsSerializer?:
    | ((params: any) => string)
    | {
        serialize?: (p: any) => string;
        indexes?: boolean | null;
        encode?: (s: string) => string;
      };
  data?: D;
  transformRequest?: Transformer | Transformer[];
  transformResponse?: Transformer | Transformer[];
  timeout?: number;
  timeoutErrorMessage?: string;
  withCredentials?: boolean;
  auth?: { username: string; password: string };
  responseType?: ResponseType;
  responseEncoding?: string;
  validateStatus?: ((status: number) => boolean) | null;
  signal?: AbortSignal;
  onDownloadProgress?: (e: ProgressEvent) => void;
  maxContentLength?: number;
  maxBodyLength?: number;
  transitional?: { silentJSONParsing?: boolean; clarifyTimeoutError?: boolean };
  adapter?: AdapterConfig;
  onUploadProgress?: (e: ProgressEvent) => void;
  xsrfCookieName?: string;
  xsrfHeaderName?: string;
  withXSRFToken?: boolean | ((config: InternalConfig) => boolean | undefined);
  /** @deprecated Use `signal` (AbortController), as in axios. */
  cancelToken?: CancelToken;
  /** Node http adapter: proxy server, or `false` to ignore HTTP(S)_PROXY env vars. */
  proxy?: ProxyConfig | false;
  /** Node http adapter: `http.Agent` used for http: URLs. */
  httpAgent?: unknown;
  /** Node http adapter: `https.Agent` used for https: URLs. */
  httpsAgent?: unknown;
  /** Node http adapter: redirects to follow (default 21; 0 = return the 3xx). */
  maxRedirects?: number;
  beforeRedirect?: (
    options: Record<string, any>,
    responseDetails: { headers: Record<string, string | string[]>; statusCode: number },
  ) => void;
  /** Node http adapter: unix socket path. */
  socketPath?: string | null;
  /** Node http adapter: decode gzip/deflate/br responses (default true). */
  decompress?: boolean;
  insecureHTTPParser?: boolean;
  fetch?: typeof fetch;
  fetchOptions?: Omit<RequestInit, "body" | "headers" | "method" | "signal">;
  redirect?: RequestRedirect;
  retry?: false | Partial<RetryConfig>;
  breaker?: false | Partial<BreakerConfig>;
  /** Id of this logical request (retries share it). Generated when not set. */
  requestId?: string;
  /** Id that ties this request to a wider operation; often set on an instance. */
  correlationId?: string;
  /**
   * Send `correlationId` (or `requestId` when there is none) in this header, e.g. "x-correlation-id".
   * Off by default: an extra header can trigger a CORS preflight. A header the caller already set wins.
   */
  correlationIdHeader?: string;
  /** Free-form data that travels with the request: readable in interceptors, events and adapters. Never sent. */
  metadata?: Record<string, unknown>;
  /**
   * Time limit (ms) for the whole logical request: every attempt, retry and backoff sleep.
   * `timeout` still limits each attempt. 0 / undefined = no limit. For `responseType: 'stream'` it ends
   * when the headers arrive.
   */
  totalTimeout?: number;
  /** Share one in-flight request between identical concurrent requests (GET/HEAD by default). Off by default. */
  dedupe?: boolean | DedupeConfig;
  /** Cache successful responses (GET/HEAD by default). Off by default. */
  cache?: boolean | Partial<CacheConfig>;
}

export interface DedupeConfig {
  /** Methods that may be deduplicated. Default: ["get", "head"]. */
  methods?: Lowercase<Method>[];
  /** Custom key; return undefined to not deduplicate this request. Default: method + URL + params + headers. */
  key?: (config: InternalConfig) => string | undefined;
}

/** What a cache provider stores for one response. */
export interface CacheEntry {
  status: number;
  statusText: string;
  headers: Record<string, string | string[]>;
  data: unknown;
  /** `Date.now()` when stored. */
  storedAt: number;
  /** `Date.now()` after which the entry is stale and is not used. */
  expiresAt: number;
}

/** Storage for cached responses. Methods may be sync or async. */
export interface CacheProvider {
  get(key: string): CacheEntry | undefined | Promise<CacheEntry | undefined>;
  set(key: string, entry: CacheEntry): void | Promise<void>;
  delete(key: string): void | Promise<void>;
  clear(): void | Promise<void>;
  /** Needed only for `instance.cache.invalidate()`. */
  keys?(): Iterable<string> | Promise<Iterable<string>>;
}

export interface CacheConfig {
  /** Time to live in ms. Default 60000. */
  ttl: number;
  /** Methods whose responses may be cached. Default: ["get", "head"]. */
  methods: Lowercase<Method>[];
  /** Custom key; return undefined to not cache this request. Default: method + URL + params + headers. */
  key?: (config: InternalConfig) => string | undefined;
  /** Where entries live. Default: the instance's in-memory LRU cache (100 entries). */
  provider?: CacheProvider;
  /** Honour Cache-Control (`no-store`, `no-cache`, `max-age`) on the request and the response. Default true. */
  respectCacheControl: boolean;
}
/**
 * Type of `instance.defaults`: like a request config, but every header bucket, `retry` and `breaker`
 * always exist. Partial retry/breaker objects are allowed; unset fields fall back to the library defaults.
 */
export interface ExiosDefaults<D = any> extends Omit<
  ExiosRequestConfig<D>,
  "headers" | "retry" | "breaker"
> {
  headers: HeadersDefaults &
    Record<string, HeaderValue | Record<string, HeaderValue>>;
  retry: false | Partial<RetryConfig>;
  breaker: false | Partial<BreakerConfig>;
}
export interface InternalConfig<D = any> extends Omit<
  ExiosRequestConfig<D>,
  "headers" | "retry" | "breaker"
> {
  method: Lowercase<Method>;
  headers: Record<string, string>; // flattened, lowercase keys
  /** Always set by the time a request reaches an adapter. */
  requestId?: string;
  retry: false | RetryConfig;
  breaker: false | BreakerConfig;
}
export interface ExiosResponse<T = any, D = any> {
  data: T;
  status: number;
  statusText: string;
  headers: Record<string, string | string[]>;
  config: InternalConfig<D>;
  /** XMLHttpRequest (xhr), ClientRequest (http) or Request (fetch). */
  request: any;
  meta: ResponseMeta;
}

/** Diagnostics attached to a response. Fields other than `attempts` are set by exios ≥ 3. */
export interface ResponseMeta {
  /** Attempts made, retries included. */
  attempts: number;
  requestId?: string;
  correlationId?: string;
  /** Whole logical request, retries and backoff included (ms). */
  durationMs?: number;
  /** The final attempt only (ms). */
  responseTimeMs?: number;
  /** Served from the cache (no network request was made). */
  cached?: boolean;
  /** Shared with an identical request already in flight. */
  deduped?: boolean;
}

/** Diagnostics attached to an ExiosError. Fields other than `attempts` are set by exios ≥ 3. */
export interface ErrorMeta {
  attempts: number;
  requestId?: string;
  correlationId?: string;
  method?: Lowercase<Method>;
  /** baseURL + url, without the serialized `params`. */
  url?: string;
  durationMs?: number;
}
