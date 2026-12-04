import { isOneShotBody, whenBodyDone } from "../adapters/shared";
import { combineSignals } from "../adapters/signals";
import { ExiosError, isCancel, isExiosError } from "../errors/ExiosError";
import { BreakerRegistry } from "../resilience/breaker";
import type {
  BreakerState,
  CacheConfig,
  CacheEntry,
  CacheProvider,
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
import { InflightRequests } from "./dedupe";
import { type ExiosPlugin, PluginRegistry } from "./plugins";
import {
  cloneData,
  keyFor,
  keyURL,
  MemoryCache,
  parseCacheControl,
  reportCacheError,
  requestTarget,
  resolveCache,
  resolveDedupe,
} from "./requestCache";
import { createRequestId } from "./requestId";
import { bad, resolveBreaker } from "./resilienceConfig";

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
  private readonly memoryCache = new MemoryCache();
  private readonly inflight = new InflightRequests();
  private readonly plugins = new PluginRegistry();
  /** The callable instance wrapping this context (given to plugin `setup`). */
  instance?: ExiosStatic;
  /** The instance cache: `defaults.cache.provider`, or the built-in in-memory cache. */
  cache: ExiosCache;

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
    const provider = (): CacheProvider => {
      const c = this.defaults.cache;
      return (typeof c === "object" && c?.provider) || this.memoryCache;
    };
    this.cache = {
      clear: async () => {
        await provider().clear();
      },
      delete: async (key) => {
        await provider().delete(key);
      },
      key: (cfg = {}) => {
        const resolved = finalizeConfig(resolveConfig(mergeConfig(this.defaults, cfg)));
        const c = resolveCache(resolved.cache) || resolveCache(true);
        return c ? keyFor(resolved, c) : undefined;
      },
      invalidate: async (match) => {
        const p = provider();
        if (typeof p.keys !== "function")
          throw new ExiosError(
            "cache.invalidate needs a cache provider with keys()",
            ExiosError.ERR_NOT_SUPPORT,
          );
        let test: (key: string) => boolean;
        if (typeof match === "function") test = match;
        else if (match instanceof RegExp) test = (k) => match.test(k);
        else {
          // A URL (resolved against baseURL): the entry for it and everything below it.
          const target = requestTarget({ ...this.defaults, url: match, params: undefined });
          const prefix = target.slice(target.indexOf(" ") + 1);
          test = (k) => {
            const u = keyURL(k);
            return (
              u !== undefined &&
              (u === prefix || u.startsWith(prefix + "/") || u.startsWith(prefix + "?"))
            );
          };
        }
        let n = 0;
        for (const k of [...(await p.keys())]) {
          if (test(k)) {
            await p.delete(k);
            n++;
          }
        }
        return n;
      },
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
    const dispatch = (c: InternalConfig) => {
      const finalized = finalizeConfig(c);
      if (this.plugins.size === 0) return this.dispatch(finalized);
      // Plugins may edit the config too: re-normalise once more after their beforeRequest hooks.
      return this.plugins.run(finalized, (pc) => this.dispatch(finalizeConfig(pc)));
    };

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

  /** Register a plugin; returns a function that ejects it. Plugins are not inherited by `create()`. */
  use(plugin: ExiosPlugin): () => void {
    return this.plugins.add(plugin, this.instance!);
  }

  /** Remove a plugin by name or by object (its `setup` teardown runs). True if it was registered. */
  eject(nameOrPlugin: string | ExiosPlugin): boolean {
    return this.plugins.remove(nameOrPlugin);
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

  /**
   * After request interceptors: ids → cache read → dedupe → network → cache write.
   * Cache hits and deduplicated followers make no network request and emit no lifecycle events.
   */
  private async dispatch(config: InternalConfig): Promise<ExiosResponse> {
    const start = Date.now();
    config.requestId ??= createRequestId();
    const totalTimeout = config.totalTimeout ?? 0;
    if (typeof totalTimeout !== "number" || !(totalTimeout >= 0) || !Number.isFinite(totalTimeout))
      bad("totalTimeout", totalTimeout, "a non-negative finite number");
    const cacheCfg = resolveCache(config.cache);
    const dedupeCfg = resolveDedupe(config.dedupe);

    // Keys come from the request as the caller built it, before exios adds its own headers.
    const cacheKey = cacheCfg ? keyFor(config, cacheCfg) : undefined;
    const dedupeKey = dedupeCfg ? keyFor(config, dedupeCfg, "dedupe") : undefined;
    const provider = cacheCfg ? (cacheCfg.provider ?? this.memoryCache) : undefined;
    const reqCC =
      cacheCfg && cacheCfg.respectCacheControl
        ? parseCacheControl(config.headers["cache-control"])
        : undefined;

    if (cacheKey !== undefined && provider && !reqCC?.has("no-cache") && !reqCC?.has("no-store")) {
      let entry: CacheEntry | undefined;
      try {
        entry = await provider.get(cacheKey);
      } catch (e) {
        reportCacheError("get", e);
      }
      if (entry && entry.expiresAt > Date.now()) {
        const copy = cloneData(entry.data);
        return this.localResponse(config, start, {
          data: copy.value,
          status: entry.status,
          statusText: entry.statusText,
          headers: { ...entry.headers },
          request: null,
          meta: { attempts: 0, cached: true },
        });
      }
    }

    const header = config.correlationIdHeader?.toLowerCase();
    if (header && config.headers[header] === undefined)
      config.headers = { ...config.headers, [header]: config.correlationId ?? config.requestId };

    const network = async (c: InternalConfig): Promise<ExiosResponse> => {
      const response = await this.network(c, start, totalTimeout);
      if (cacheKey !== undefined && provider && cacheCfg && !reqCC?.has("no-store"))
        this.store(provider, cacheKey, response, cacheCfg);
      return response;
    };
    if (dedupeKey === undefined) return network(config);

    const { response, leader } = await this.inflight.join(dedupeKey, config, (signal) =>
      network({ ...config, signal, cancelToken: undefined }),
    );
    if (leader) return response;
    const copy = cloneData(response.data);
    return this.localResponse(config, start, {
      ...response,
      data: copy.value,
      headers: { ...response.headers },
      meta: { attempts: response.meta.attempts, deduped: true },
    });
  }

  /** A response made without a network request of its own (cache hit, deduplicated follower). */
  private localResponse(
    config: InternalConfig,
    start: number,
    r: Omit<ExiosResponse, "config">,
  ): ExiosResponse {
    r.meta.requestId = config.requestId;
    if (config.correlationId !== undefined) r.meta.correlationId = config.correlationId;
    r.meta.durationMs = Date.now() - start;
    return { ...r, config };
  }

  /** Store a successful response; provider failures are reported, never thrown. */
  private store(
    provider: CacheProvider,
    key: string,
    response: ExiosResponse,
    cfg: CacheConfig,
  ): void {
    if (response.status < 200 || response.status >= 300) return;
    let ttl = cfg.ttl;
    if (cfg.respectCacheControl) {
      const cc = parseCacheControl(response.headers["cache-control"]);
      if (cc.has("no-store") || cc.has("no-cache")) return;
      const maxAge = Number(cc.get("max-age"));
      if (cc.has("max-age") && Number.isFinite(maxAge)) ttl = Math.min(ttl, maxAge * 1000);
    }
    if (ttl <= 0) return;
    const copy = cloneData(response.data); // the caller may mutate its own response.data
    if (!copy.ok) return; // uncloneable data is never shared
    const now = Date.now();
    try {
      const r = provider.set(key, {
        status: response.status,
        statusText: response.statusText,
        headers: { ...response.headers },
        data: copy.value,
        storedAt: now,
        expiresAt: now + ttl,
      });
      if (isThenable(r)) Promise.resolve(r).catch((e) => reportCacheError("set", e));
    } catch (e) {
      reportCacheError("set", e);
    }
  }

  /** totalTimeout, timing, error context and lifecycle events around dispatchRequest. */
  private async network(
    config: InternalConfig,
    start: number,
    totalTimeout: number,
  ): Promise<ExiosResponse> {
    const requestId = config.requestId!;
    const { correlationId, metadata } = config;
    const hub = this.events;
    const url = buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls);
    const base = (): RequestEventBase => ({
      requestId,
      correlationId,
      method: config.method,
      url,
      config,
      metadata,
      timestamp: Date.now(),
    });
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
            kind: "attempt",
            attempt,
            timeoutMs: config.timeout ?? 0,
            error,
          }));
      },
    };

    // totalTimeout: one timer for the whole logical request, joined with the caller's signal.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let totalFired = false;
    let joined: ReturnType<typeof combineSignals> | undefined;
    let dispatchConfig = config;
    if (totalTimeout > 0) {
      const ac = new AbortController();
      timer = setTimeout(() => {
        totalFired = true;
        ac.abort(new Error("totalTimeout"));
      }, totalTimeout);
      joined = combineSignals(config.signal, ac.signal);
      dispatchConfig = { ...config, signal: joined.signal };
    }
    let deferCleanup = false;

    hub.emit("request", base);
    try {
      let response: ExiosResponse;
      try {
        response = await dispatchRequest(dispatchConfig, this.registry, observer);
      } catch (e) {
        if (!totalFired || config.signal?.aborted || !isCancel(e)) throw e;
        // Our timer aborted the request: report a timeout, not a cancellation.
        const err = new ExiosError(
          `total timeout of ${totalTimeout}ms exceeded`,
          config.transitional?.clarifyTimeoutError ? ExiosError.ETIMEDOUT : ExiosError.ECONNABORTED,
          config,
          e.request,
        );
        err.cause = e;
        err.meta.attempts = e.meta.attempts;
        hub.emit("timeout", () => ({
          ...base(),
          kind: "total",
          attempt: err.meta.attempts,
          timeoutMs: totalTimeout,
          error: err,
        }));
        throw err;
      }
      if (joined && isOneShotBody(response.data)) {
        // The caller's signal must keep reaching a stream body after the headers.
        response.data = whenBodyDone(response.data, joined.cleanup);
        deferCleanup = true;
      }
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
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (joined && !deferCleanup) joined.cleanup();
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
  "use",
  "eject",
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

/** `instance.cache`: manage the instance's cache provider. */
export interface ExiosCache {
  /** Remove every entry. */
  clear(): Promise<void>;
  /** Remove one entry by key. */
  delete(key: string): Promise<void>;
  /** The default cache key a request config would get (undefined if it is not cacheable). */
  key(config?: ExiosRequestConfig): string | undefined;
  /**
   * Remove entries: a URL (resolved against baseURL; the URL itself, its query variants and sub-paths),
   * a RegExp tested against keys, or a predicate. Resolves with the number removed.
   */
  invalidate(match: string | RegExp | ((key: string) => boolean)): Promise<number>;
}

export interface ExiosStatic extends Pick<
  Exios,
  (typeof METHODS)[number] | "defaults" | "interceptors" | "breaker" | "cache"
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
    "metadata",
    "cache",
    "dedupe",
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
  context.instance = instance;
  instance.interceptors = context.interceptors;
  instance.breaker = context.breaker;
  instance.cache = context.cache;
  instance.create = (cfg?: ExiosRequestConfig) =>
    createInstance(detachDefaults(mergeConfig(context.defaults, cfg)));
  return instance;
}
