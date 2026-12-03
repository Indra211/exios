import { isCancel, isExiosError } from "../errors/ExiosError";
import { BreakerRegistry } from "../resilience/breaker";
import type {
  BreakerState,
  ExiosDefaults,
  ExiosRequestConfig,
  ExiosResponse,
  InternalConfig,
  Method,
} from "../types";
import { buildFullPath, buildURL } from "./buildURL";
import {
  createHeaderBuckets,
  DEFAULT_BREAKER,
  DEFAULT_RETRY,
} from "./defaults";
import { type DispatchObserver, dispatchRequest } from "./dispatchRequest";
import {
  EventHub,
  type ExiosEventListener,
  type ExiosEventName,
  type RequestEventBase,
} from "./events";
import { HEADER_BUCKETS, normalizeHeaders } from "./headers";
import {
  type InterceptorHandler,
  InterceptorManager,
} from "./InterceptorManager";
import {
  assertRequestBreaker,
  finalizeConfig,
  mergeConfig,
  resolveConfig,
} from "./mergeConfig";
import { createRequestId } from "./requestId";
import { resolveBreaker } from "./resilienceConfig";

type Cfg<D> = ExiosRequestConfig<D>;

const CIRCUIT_EVENTS = {
  open: "circuitOpen",
  "half-open": "circuitHalfOpen",
  closed: "circuitClose",
} as const;
const TIMEOUT_CODES = new Set(["ECONNABORTED", "ETIMEDOUT"]);

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { then?: unknown }).then === "function";

export class Exios {
  defaults: ExiosDefaults;
  interceptors = {
    request: new InterceptorManager<InternalConfig>(),
    response: new InterceptorManager<ExiosResponse>(),
  };
  breaker: { state(key: string): BreakerState; reset(key?: string): void };
  private readonly registry: BreakerRegistry;
  private readonly events = new EventHub();

  constructor(defaults: ExiosDefaults) {
    this.defaults = defaults;
    // Reads the CURRENT instance breaker config each time a breaker is created for a new key
    // (undefined fields keep the defaults; invalid values reject with ERR_BAD_OPTION_VALUE).
    this.registry = new BreakerRegistry(
      () => resolveBreaker(this.defaults.breaker),
      Date.now,
      (key, from, to) =>
        this.events.emit(CIRCUIT_EVENTS[to], () => ({
          key,
          from,
          to,
          timestamp: Date.now(),
        })),
    );
    this.breaker = {
      state: (key) => this.registry.state(key),
      reset: (key) => this.registry.reset(key),
    };
  }

  async request<T = any, R = ExiosResponse<T>, D = any>(
    configOrUrl: string | Cfg<D>,
    config?: Cfg<D>,
  ): Promise<R> {
    const cfg: Cfg<D> =
      typeof configOrUrl === "string"
        ? { ...config, url: configOrUrl }
        : { ...configOrUrl };
    assertRequestBreaker(cfg.breaker);
    const resolved = resolveConfig(mergeConfig(this.defaults, cfg));

    // axios order: request interceptors LIFO (runWhen-filtered), response interceptors FIFO.
    const requestChain: InterceptorHandler<InternalConfig>[] = [];
    let synchronous = true;
    this.interceptors.request.forEach((h) => {
      if (h.runWhen && h.runWhen(resolved) === false) return;
      synchronous = synchronous && h.synchronous;
      requestChain.unshift(h);
    });
    // Interceptors may have edited headers/method/retry/breaker: re-normalise and re-validate first.
    const dispatch = (c: InternalConfig) => this.dispatch(finalizeConfig(c));

    let promise: Promise<any>;
    if (synchronous) {
      promise = this.runSync(requestChain, resolved, dispatch);
    } else {
      promise = Promise.resolve(resolved);
      for (const h of requestChain)
        promise = promise.then(
          h.fulfilled ?? undefined,
          h.rejected ?? undefined,
        );
      promise = promise.then(dispatch);
    }
    this.interceptors.response.forEach((h) => {
      promise = promise.then(h.fulfilled ?? undefined, h.rejected ?? undefined);
    });
    return promise;
  }

  /** Subscribe to a lifecycle event; returns a function that unsubscribes. */
  on<K extends ExiosEventName>(name: K, listener: ExiosEventListener<K>): () => void {
    return this.events.on(name, listener);
  }

  /** Like `on`, but the listener runs at most once. */
  once<K extends ExiosEventName>(name: K, listener: ExiosEventListener<K>): () => void {
    return this.events.once(name, listener);
  }

  /** Remove one listener, or every listener of `name` when `listener` is omitted. */
  off<K extends ExiosEventName>(name: K, listener?: ExiosEventListener<K>): void {
    this.events.off(name, listener);
  }

  /** Ids, correlation header, timing, error context and lifecycle events around dispatchRequest. */
  private async dispatch(config: InternalConfig): Promise<ExiosResponse> {
    const requestId = (config.requestId ??= createRequestId());
    const { correlationId } = config;
    const header = config.correlationIdHeader?.toLowerCase();
    if (header && config.headers[header] === undefined)
      config.headers = { ...config.headers, [header]: correlationId ?? requestId };

    const hub = this.events;
    const url = buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls);
    const base = (): RequestEventBase => ({
      requestId,
      correlationId,
      method: config.method,
      url,
      config,
      timestamp: Date.now(),
    });
    const start = Date.now();
    const observer: DispatchObserver = {
      onRetry: (o) =>
        hub.emit("retry", () => ({
          ...base(),
          attempt: o.attempt,
          delayMs: o.delayMs,
          error: o.error,
          status: o.response?.status ?? o.error?.response?.status,
        })),
      onAttemptError: (attempt, error) => {
        if (TIMEOUT_CODES.has(error.code ?? ""))
          hub.emit("timeout", () => ({
            ...base(),
            attempt,
            timeoutMs: config.timeout ?? 0,
            error,
          }));
      },
    };

    hub.emit("request", base);
    try {
      const response = await dispatchRequest(config, this.registry, observer);
      const durationMs = Date.now() - start;
      const meta = response.meta;
      meta.requestId = requestId;
      if (correlationId !== undefined) meta.correlationId = correlationId;
      meta.durationMs = durationMs;
      hub.emit("response", () => ({
        ...base(),
        response,
        status: response.status,
        attempts: meta.attempts,
        durationMs,
        responseTimeMs: meta.responseTimeMs ?? durationMs,
      }));
      return response;
    } catch (e) {
      const durationMs = Date.now() - start;
      let attempts = 0;
      if (isExiosError(e)) {
        const meta = e.meta;
        meta.requestId ??= requestId;
        if (correlationId !== undefined) meta.correlationId ??= correlationId;
        meta.method ??= config.method;
        meta.url ??= url;
        meta.durationMs ??= durationMs;
        attempts = meta.attempts;
      }
      if (isCancel(e)) {
        hub.emit("canceled", () => ({ ...base(), error: e, attempts, durationMs }));
      } else {
        hub.emit("error", () => ({
          ...base(),
          error: e,
          code: isExiosError(e) ? e.code : undefined,
          status: isExiosError(e) ? (e.status ?? e.response?.status) : undefined,
          attempts,
          durationMs,
        }));
      }
      throw e;
    }
  }

  /** Runs every request interceptor in this tick with promise-chain semantics, then dispatches. */
  private runSync(
    chain: InterceptorHandler<InternalConfig>[],
    config: InternalConfig,
    dispatch: (c: InternalConfig) => Promise<ExiosResponse>,
  ): Promise<ExiosResponse> {
    let value: unknown = config;
    let failed = false;
    let error: unknown;
    for (const h of chain) {
      try {
        if (!failed) {
          if (h.fulfilled) value = h.fulfilled(value as InternalConfig);
        } else if (h.rejected) {
          value = h.rejected(error);
          failed = false;
        }
      } catch (e) {
        failed = true;
        error = e;
      }
    }
    if (failed) return Promise.reject(error);
    return isThenable(value)
      ? Promise.resolve(value).then((c) => dispatch(c as InternalConfig))
      : dispatch(value as InternalConfig);
  }

  getUri(config?: ExiosRequestConfig): string {
    const c = mergeConfig(this.defaults, config);
    return buildURL(
      buildFullPath(c.baseURL, c.url, c.allowAbsoluteUrls),
      c.params,
      c.paramsSerializer,
    );
  }

  private noData<T, R, D>(
    method: Method,
    url: string,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.request<T, R, D>({ ...config, method, url });
  }

  private withData<T, R, D>(
    method: Method,
    url: string,
    data: D | undefined,
    config?: Cfg<D>,
    form = false,
  ): Promise<R> {
    const c: Cfg<D> = { ...config, method, url, data };
    if (form) {
      const h = config?.headers;
      const plain =
        typeof Headers !== "undefined" && h instanceof Headers
          ? normalizeHeaders(h)
          : h;
      c.headers = {
        ...(plain as object),
        "content-type": "multipart/form-data",
      } as Cfg<D>["headers"];
    }
    return this.request<T, R, D>(c);
  }

  get<T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.noData<T, R, D>("get", url, config);
  }
  delete<T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.noData<T, R, D>("delete", url, config);
  }
  head<T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.noData<T, R, D>("head", url, config);
  }
  options<T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.noData<T, R, D>("options", url, config);
  }
  post<T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.withData<T, R, D>("post", url, data, config);
  }
  put<T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.withData<T, R, D>("put", url, data, config);
  }
  patch<T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.withData<T, R, D>("patch", url, data, config);
  }
  postForm<T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.withData<T, R, D>("post", url, data, config, true);
  }
  putForm<T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.withData<T, R, D>("put", url, data, config, true);
  }
  patchForm<T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    data?: D,
    config?: Cfg<D>,
  ): Promise<R> {
    return this.withData<T, R, D>("patch", url, data, config, true);
  }
}

const METHODS = [
  "request",
  "on",
  "once",
  "off",
  "getUri",
  "get",
  "delete",
  "head",
  "options",
  "post",
  "put",
  "patch",
  "postForm",
  "putForm",
  "patchForm",
] as const;

export interface ExiosStatic extends Pick<
  Exios,
  (typeof METHODS)[number] | "defaults" | "interceptors" | "breaker"
> {
  <T = any, R = ExiosResponse<T>, D = any>(
    config: ExiosRequestConfig<D>,
  ): Promise<R>;
  <T = any, R = ExiosResponse<T>, D = any>(
    url: string,
    config?: ExiosRequestConfig<D>,
  ): Promise<R>;
  create(config?: ExiosRequestConfig): ExiosStatic;
}
export type ExiosInstance = ExiosStatic;

type AnyObj = Record<string, any>;
const isPlainObject = (v: unknown): v is AnyObj =>
  typeof v === "object" &&
  v !== null &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v));

/**
 * Turn a merged config into instance defaults: mergeConfig copies header buckets; copy the other
 * mutable nested defaults so a child never aliases its parent, and make sure every header bucket,
 * retry and breaker exist (axios idioms like `defaults.headers.post[...] = ...` must not throw).
 */
function detachDefaults(d: ExiosRequestConfig): ExiosDefaults {
  const out: AnyObj = { ...d };
  const headers: AnyObj = isPlainObject(out.headers)
    ? out.headers
    : normalizeHeaders(out.headers);
  out.headers = Object.assign(createHeaderBuckets(), headers);
  for (const b of HEADER_BUCKETS) {
    const existing = Object.keys(headers).find((k) => k.toLowerCase() === b);
    if (existing !== undefined && existing !== b) {
      out.headers[b] = out.headers[existing];
      delete out.headers[existing];
    }
  }
  out.retry ??= { ...DEFAULT_RETRY };
  out.breaker ??= { ...DEFAULT_BREAKER };
  for (const k of [
    "transitional",
    "fetchOptions",
    "auth",
    "breaker",
  ] as const) {
    if (isPlainObject(out[k])) out[k] = { ...out[k] };
  }
  if (isPlainObject(out.retry)) {
    out.retry = { ...out.retry };
    if (Array.isArray(out.retry.methods))
      out.retry.methods = [...out.retry.methods];
    if (Array.isArray(out.retry.statusCodes))
      out.retry.statusCodes = [...out.retry.statusCodes];
  }
  for (const k of ["transformRequest", "transformResponse"] as const) {
    if (Array.isArray(out[k])) out[k] = [...out[k]];
  }
  return out as ExiosDefaults;
}

export function createInstance(defaults: ExiosDefaults): ExiosStatic {
  const context = new Exios(defaults);
  const instance = ((
    configOrUrl: string | ExiosRequestConfig,
    config?: ExiosRequestConfig,
  ) => context.request(configOrUrl, config)) as ExiosStatic;
  for (const m of METHODS)
    (instance as AnyObj)[m] = (context[m] as (...a: unknown[]) => unknown).bind(
      context,
    );
  Object.defineProperty(instance, "defaults", {
    get: () => context.defaults,
    set: (v: ExiosDefaults) => (context.defaults = v),
    enumerable: true,
  });
  instance.interceptors = context.interceptors;
  instance.breaker = context.breaker;
  instance.create = (cfg?: ExiosRequestConfig) =>
    createInstance(detachDefaults(mergeConfig(context.defaults, cfg)));
  return instance;
}
