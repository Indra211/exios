import { CanceledError } from "../errors/ExiosError";
import type { InternalConfig } from "../types";

export type Canceler = (
  message?: string,
  config?: InternalConfig,
  request?: any,
) => void;
export interface CancelTokenSource {
  token: CancelToken;
  cancel: Canceler;
}
type Listener = (reason: CanceledError) => void;

/**
 * axios-compatible cancel token, built on AbortSignal.
 * @deprecated Use `signal` with an AbortController (same as axios).
 */
export class CancelToken {
  reason?: CanceledError;
  readonly promise: Promise<CanceledError>;
  private listeners: Listener[] = [];

  constructor(executor: (cancel: Canceler) => void) {
    if (typeof executor !== "function")
      throw new TypeError("executor must be a function.");
    let resolve!: (r: CanceledError) => void;
    this.promise = new Promise((r) => (resolve = r));
    executor((message, config, request) => {
      if (this.reason) return; // the first cancel wins
      this.reason = new CanceledError(message ?? "canceled", config, request);
      resolve(this.reason);
      const ls = this.listeners;
      this.listeners = [];
      for (const l of ls) l(this.reason);
    });
  }

  throwIfRequested(): void {
    if (this.reason) throw this.reason;
  }

  subscribe(listener: Listener): void {
    if (this.reason) listener(this.reason);
    else this.listeners.push(listener);
  }

  unsubscribe(listener: Listener): void {
    this.listeners = this.listeners.filter((l) => l !== listener);
  }

  /** An AbortSignal that aborts with the reason; call `signal.unsubscribe()` when done with it. */
  toAbortSignal(): AbortSignal & { unsubscribe(): void } {
    const ac = new AbortController();
    const abort: Listener = (reason) => ac.abort(reason);
    this.subscribe(abort);
    return Object.assign(ac.signal, { unsubscribe: () => this.unsubscribe(abort) });
  }

  static source(): CancelTokenSource {
    let cancel!: Canceler;
    const token = new CancelToken((c) => (cancel = c));
    return { token, cancel };
  }
}
