import type { ExiosError } from "../errors/ExiosError";
import type {
  BreakerState,
  ExiosResponse,
  InternalConfig,
  Method,
} from "../types";

/** Fields every request lifecycle event carries. */
export interface RequestEventBase {
  requestId: string;
  correlationId?: string;
  method: Lowercase<Method>;
  /** baseURL + url, without the serialized `params`. */
  url: string;
  config: InternalConfig;
  /** `config.metadata`, for convenience. */
  metadata?: Record<string, unknown>;
  /** `Date.now()` when the event was emitted. */
  timestamp: number;
}

export type RequestEvent = RequestEventBase;

export interface ResponseEvent extends RequestEventBase {
  response: ExiosResponse;
  status: number;
  attempts: number;
  /** Whole logical request, retries and backoff included. */
  durationMs: number;
  /** The final attempt only. */
  responseTimeMs: number;
}

export interface ErrorEvent extends RequestEventBase {
  /** Usually an ExiosError; a value thrown by user code (e.g. `retry.shouldRetry`) is passed as is. */
  error: unknown;
  code?: string;
  status?: number;
  attempts: number;
  durationMs: number;
}

export interface RetryEvent extends RequestEventBase {
  /** The attempt that failed (1 = the first try). */
  attempt: number;
  delayMs: number;
  error?: ExiosError;
  status?: number;
}

export interface TimeoutEvent extends RequestEventBase {
  /** "attempt": one attempt hit `timeout` (it may be retried). "total": `totalTimeout` ended the request. */
  kind: "attempt" | "total";
  attempt: number;
  timeoutMs: number;
  error: ExiosError;
}

export interface CanceledEvent extends RequestEventBase {
  error: ExiosError;
  attempts: number;
  durationMs: number;
}

export interface CircuitEvent {
  /** Breaker key (by default the request origin). */
  key: string;
  from: BreakerState;
  to: BreakerState;
  timestamp: number;
}

export interface ExiosEventMap {
  request: RequestEvent;
  response: ResponseEvent;
  error: ErrorEvent;
  retry: RetryEvent;
  timeout: TimeoutEvent;
  canceled: CanceledEvent;
  circuitOpen: CircuitEvent;
  circuitHalfOpen: CircuitEvent;
  circuitClose: CircuitEvent;
}
export type ExiosEventName = keyof ExiosEventMap;
export type ExiosEventListener<K extends ExiosEventName> = (
  event: ExiosEventMap[K],
) => void;

/**
 * Minimal typed event hub, one per instance. Listeners run synchronously; a throwing listener is
 * reported with console.error and never affects the request.
 */
export class EventHub {
  private listeners = new Map<ExiosEventName, Set<(e: never) => void>>();

  on<K extends ExiosEventName>(
    name: K,
    listener: ExiosEventListener<K>,
  ): () => void {
    if (typeof listener !== "function")
      throw new TypeError(`exios: listener for "${name}" must be a function`);
    let set = this.listeners.get(name);
    if (!set) this.listeners.set(name, (set = new Set()));
    set.add(listener as (e: never) => void);
    return () => this.off(name, listener);
  }

  once<K extends ExiosEventName>(
    name: K,
    listener: ExiosEventListener<K>,
  ): () => void {
    const off = this.on(name, (e) => {
      off();
      listener(e);
    });
    return off;
  }

  off<K extends ExiosEventName>(name: K, listener?: ExiosEventListener<K>): void {
    const set = this.listeners.get(name);
    if (!set) return;
    if (listener === undefined) set.clear();
    else set.delete(listener as (e: never) => void);
    if (set.size === 0) this.listeners.delete(name);
  }

  has(name: ExiosEventName): boolean {
    return this.listeners.has(name);
  }

  listenerCount(name: ExiosEventName): number {
    return this.listeners.get(name)?.size ?? 0;
  }

  /** Build the payload only when someone listens: `emit('x', () => ({ ... }))`. */
  emit<K extends ExiosEventName>(name: K, payload: () => ExiosEventMap[K]): void {
    const set = this.listeners.get(name);
    if (!set) return;
    const event = payload();
    // Copy: a listener may unsubscribe itself (or others) while we iterate.
    for (const l of [...set]) {
      try {
        (l as ExiosEventListener<K>)(event);
      } catch (err) {
        if (typeof console !== "undefined")
          console.error(`[exios] "${name}" listener threw:`, err);
      }
    }
  }
}
