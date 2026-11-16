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
  download: true;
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
  fetch?: typeof fetch;
  fetchOptions?: Omit<RequestInit, "body" | "headers" | "method" | "signal">;
  redirect?: RequestRedirect;
  retry?: false | Partial<RetryConfig>;
  breaker?: false | Partial<BreakerConfig>;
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
  retry: false | RetryConfig;
  breaker: false | BreakerConfig;
}
export interface ExiosResponse<T = any, D = any> {
  data: T;
  status: number;
  statusText: string;
  headers: Record<string, string | string[]>;
  config: InternalConfig<D>;
  request: Request;
  meta: { attempts: number };
}
