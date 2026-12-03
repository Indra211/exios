import { ExiosError, isExiosError } from "../errors/ExiosError";
import type {
  ExiosResponse,
  InternalConfig,
  Outcome,
  RetryConfig,
} from "../types";
import { abortError, cancelBody, isOneShotBody } from "../adapters/shared";
import { computeDelay, parseRetryAfter } from "./backoff";

export const NEVER_RETRY = new Set([
  "ERR_CANCELED",
  "ERR_CIRCUIT_OPEN",
  "ERR_BAD_OPTION_VALUE",
  "ERR_NOT_SUPPORT",
  "ERR_FR_TOO_MANY_REDIRECTS",
]);
const RETRYABLE_ERRORS = new Set(["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT"]);

export function defaultShouldRetry(
  o: Outcome,
  cfg: RetryConfig,
  config: InternalConfig,
): boolean {
  if (!cfg.methods.includes(config.method)) return false;
  if (o.response) return cfg.statusCodes.includes(o.response.status);
  if (o.error)
    return cfg.retryOnNetworkError && RETRYABLE_ERRORS.has(o.error.code ?? "");
  return false;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryHooks {
  beforeRetry?: () => void;
  /** Internal observer (instance `retry` event); runs after `cfg.onRetry`. */
  onRetry?: (ctx: Outcome & { attempt: number; delayMs: number }) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export async function runWithRetry(
  attempt: () => Promise<ExiosResponse>,
  cfg: RetryConfig | false,
  config: InternalConfig,
  hooks: RetryHooks,
): Promise<{ outcome: Outcome; attempts: number }> {
  const sleep = hooks.sleep ?? defaultSleep;
  const now = hooks.now ?? Date.now;
  const start = now();
  const isStream =
    isOneShotBody(config.data);
  let attempts = 0;

  for (;;) {
    attempts++;
    let outcome: Outcome;
    try {
      outcome = { response: await attempt() };
    } catch (e) {
      if (!isExiosError(e)) throw e;
      outcome = { error: e as ExiosError };
    }

    if (cfg === false || attempts > cfg.retries || isStream)
      return { outcome, attempts };
    // 2xx is success: never retried, even by a custom shouldRetry
    if (
      outcome.response &&
      outcome.response.status >= 200 &&
      outcome.response.status < 300
    )
      return { outcome, attempts };
    if (NEVER_RETRY.has(outcome.error?.code ?? ""))
      return { outcome, attempts };
    let decide: boolean;
    try {
      decide = cfg.shouldRetry
        ? await cfg.shouldRetry({ ...outcome, attempt: attempts, config })
        : defaultShouldRetry(outcome, cfg, config);
    } catch (e) {
      cancelBody(outcome.response?.data); // the user's error propagates; nobody gets this body
      throw e;
    }
    if (!decide) return { outcome, attempts };

    let delay: number | undefined;
    if (cfg.respectRetryAfter) {
      const raw = outcome.response?.headers["retry-after"];
      const parsed = parseRetryAfter(Array.isArray(raw) ? raw[0] : raw, now());
      if (parsed !== undefined)
        delay = Math.min(Math.max(parsed, 0), cfg.maxDelayMs);
    }
    delay ??= computeDelay(attempts, cfg, hooks.random);

    if (
      cfg.maxElapsedMs !== undefined &&
      now() - start + delay > cfg.maxElapsedMs
    ) {
      return { outcome, attempts };
    }
    // This attempt is discarded: release an unconsumed stream body (responseType 'stream').
    cancelBody(outcome.response?.data);
    if (hooks.signal?.aborted) throw abortError(hooks.signal);
    cfg.onRetry?.({ ...outcome, attempt: attempts, delayMs: delay });
    hooks.onRetry?.({ ...outcome, attempt: attempts, delayMs: delay });
    await sleep(delay, hooks.signal);
    hooks.beforeRetry?.();
  }
}
