import { CanceledError, ExiosError, isExiosError } from "../errors/ExiosError";
import { parseUrl } from "./url";
import { resolveAdapter } from "../adapters/registry";
import { abortError, isOneShotBody as isStreamBody, whenBodyDone } from "../adapters/shared";
import { combineSignals } from "../adapters/signals";
import type { CancelToken } from "../cancel/CancelToken";
import {
  type BreakerRegistry,
  defaultIsFailure,
  type Ticket,
} from "../resilience/breaker";
import { type RetryHooks, runWithRetry } from "../resilience/retry";
import type { ExiosResponse, InternalConfig } from "../types";
import { buildFullPath } from "./buildURL";

/**
 * Default breaker key: origin of the final URL. Relative and protocol-relative URLs resolve against
 * `location` (browsers); never throws on unparseable URLs (falls back to the raw string).
 */
export function defaultBreakerKey(config: InternalConfig): string {
  const full = buildFullPath(
    config.baseURL,
    config.url,
    config.allowAbsoluteUrls,
  );
  const parsed = parseUrl(full, (globalThis as { location?: { href?: string } }).location?.href);
  return parsed && parsed.origin !== "null" ? parsed.origin : full;
}

/** Internal per-request observer (instance events). Every hook is optional and must not throw. */
export interface DispatchObserver {
  onRetry?: RetryHooks["onRetry"];
  /** An attempt failed with an ExiosError (timeouts included); `attempt` starts at 1. */
  onAttemptError?: (attempt: number, error: ExiosError) => void;
}

/** Breaker gate → retry loop → single attempts → validateStatus. */
export async function dispatchRequest(
  config: InternalConfig,
  registry: BreakerRegistry,
  observer?: DispatchObserver,
): Promise<ExiosResponse> {
  // cancelToken joins the user's signal once per logical request: every attempt, the retry sleep
  // and the breaker release path then see it.
  const token = config.cancelToken as CancelToken | undefined;
  if (token) {
    if (token.reason) {
      token.reason.config ??= config;
      throw token.reason;
    }
    const tokenSignal = token.toAbortSignal();
    const joined = combineSignals(config.signal, tokenSignal);
    const release = () => {
      joined.cleanup();
      tokenSignal.unsubscribe();
    };
    let deferred = false;
    try {
      const response = await dispatchRequest(
        { ...config, signal: joined.signal, cancelToken: undefined },
        registry,
        observer,
      );
      // A stream body outlives this call: keep the token linked until the stream is done.
      if (isStreamBody(response.data)) {
        response.data = whenBodyDone(response.data, release);
        deferred = true;
      }
      return response;
    } catch (e) {
      if (isExiosError(e)) e.config ??= config;
      throw e;
    } finally {
      if (!deferred) release();
    }
  }
  if (config.signal?.aborted) throw abortError(config.signal, config);

  const bcfg = config.breaker;
  const breaker =
    bcfg === false
      ? null
      : registry.get(bcfg.key ? bcfg.key(config) : defaultBreakerKey(config));
  const ticket: Ticket | undefined = breaker?.acquire(config); // CircuitOpenError propagates (meta.attempts 0)

  let attempts = 0;
  let responseTimeMs: number | undefined;
  try {
    let adapter: ReturnType<typeof resolveAdapter>;
    try {
      adapter = resolveAdapter(config); // ERR_NOT_SUPPORT: before any attempt, never retried
    } catch (e) {
      if (isExiosError(e)) e.config ??= config;
      throw e;
    }
    let result: Awaited<ReturnType<typeof runWithRetry>>;
    try {
      result = await runWithRetry(
        () => {
          const n = ++attempts;
          const t0 = Date.now();
          const failed = (e: unknown): never => {
            responseTimeMs = Date.now() - t0;
            if (isExiosError(e)) observer?.onAttemptError?.(n, e);
            throw e;
          };
          let result: Promise<ExiosResponse>;
          try {
            result = Promise.resolve(adapter(config)); // custom adapters may return a plain value
          } catch (e) {
            return failed(e); // or throw synchronously
          }
          return result.then((r) => {
            responseTimeMs = Date.now() - t0;
            return r;
          }, failed);
        },
        ticket?.probe ? false : config.retry, // half-open probes get exactly one attempt
        config,
        {
          signal: config.signal,
          beforeRetry:
            breaker && ticket ? () => breaker.check(ticket) : undefined,
          onRetry: observer?.onRetry,
        },
      );
    } catch (e) {
      // CanceledError from the backoff sleep or CircuitOpenError from beforeRetry: released in finally.
      if (isExiosError(e)) {
        e.config ??= config;
        e.meta.attempts = attempts;
      }
      throw e;
    }

    const { outcome } = result;
    attempts = result.attempts;
    if (outcome.error) outcome.error.meta.attempts = attempts;
    if (outcome.error?.code === ExiosError.ERR_CANCELED) throw outcome.error; // cancellations are never recorded

    if (breaker && ticket && bcfg)
      breaker.record(ticket, (bcfg.isFailure ?? defaultIsFailure)(outcome));

    if (outcome.error) throw outcome.error;
    const response = outcome.response!;
    // Custom adapters written for axios do not know about `meta` (or always set `config`).
    response.meta ??= { attempts };
    response.config ??= config;
    response.meta.attempts = attempts;
    if (responseTimeMs !== undefined) response.meta.responseTimeMs = responseTimeMs;
    const { status } = response;
    if (config.validateStatus && !config.validateStatus(status)) {
      const err = new ExiosError(
        "Request failed with status code " + status,
        status >= 500
          ? ExiosError.ERR_BAD_RESPONSE
          : ExiosError.ERR_BAD_REQUEST,
        config,
        response.request,
        response,
      );
      err.meta.attempts = attempts;
      throw err;
    }
    return response;
  } finally {
    // No-op after record(); otherwise frees a probe slot so it can never leak.
    if (breaker && ticket) breaker.release(ticket);
  }
}
