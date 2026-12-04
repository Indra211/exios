import { abortError } from "../adapters/shared";
import type { CancelToken } from "../cancel/CancelToken";
import type { ExiosResponse, InternalConfig } from "../types";

interface Flight {
  promise: Promise<ExiosResponse>;
  subscribers: number;
  controller: AbortController;
}

/**
 * Identical concurrent requests share one network request. Each caller keeps its own cancellation:
 * a caller that aborts is rejected at once, and the shared request is aborted only when every
 * caller has aborted. Entries are removed as soon as the request settles (or is abandoned).
 */
export class InflightRequests {
  private readonly flights = new Map<string, Flight>();

  get size(): number {
    return this.flights.size;
  }

  /**
   * Join the flight for `key`, starting it with `start(signal)` when there is none. `start` receives a
   * signal owned by the flight, never a caller's. Resolves with `leader: true` for the caller that started it.
   */
  join(
    key: string,
    config: InternalConfig,
    start: (signal: AbortSignal) => Promise<ExiosResponse>,
  ): Promise<{ response: ExiosResponse; leader: boolean }> {
    const token = config.cancelToken as CancelToken | undefined;
    if (token?.reason) {
      token.reason.config ??= config;
      return Promise.reject(token.reason);
    }
    const tokenSignal = token?.toAbortSignal();
    const signals = [config.signal, tokenSignal].filter((s): s is AbortSignal => !!s);
    const aborted = signals.find((s) => s.aborted);
    if (aborted) {
      tokenSignal?.unsubscribe();
      return Promise.reject(abortError(aborted, config));
    }

    let flight = this.flights.get(key);
    const leader = !flight;
    if (!flight) {
      const controller = new AbortController();
      const f: Flight = { controller, subscribers: 0, promise: undefined! };
      f.promise = start(controller.signal).finally(() => {
        if (this.flights.get(key) === f) this.flights.delete(key);
      });
      this.flights.set(key, f);
      flight = f;
    }
    const f = flight;
    f.subscribers++;

    return new Promise((resolve, reject) => {
      let settled = false;
      const detach = () => {
        settled = true;
        for (const s of signals) s.removeEventListener("abort", onAbort);
        tokenSignal?.unsubscribe();
      };
      const onAbort = (ev: Event) => {
        if (settled) return;
        detach();
        const reason = abortError(ev.target as AbortSignal, config);
        reject(reason);
        if (--f.subscribers === 0) {
          // Nobody wants the result any more: forget the flight and stop the network request.
          if (this.flights.get(key) === f) this.flights.delete(key);
          f.controller.abort(reason);
        }
      };
      for (const s of signals) s.addEventListener("abort", onAbort, { once: true });
      f.promise.then(
        (response) => {
          if (settled) return;
          detach();
          f.subscribers--;
          resolve({ response, leader });
        },
        (err: unknown) => {
          if (settled) return;
          detach();
          f.subscribers--;
          reject(err);
        },
      );
    });
  }
}
