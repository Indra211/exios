import { CircuitOpenError, ExiosError } from "../errors/ExiosError";
import type {
  BreakerConfig,
  BreakerState,
  InternalConfig,
  Outcome,
} from "../types";

const FAILURE_CODES = new Set<string>([
  ExiosError.ERR_NETWORK,
  ExiosError.ECONNABORTED,
  ExiosError.ETIMEDOUT,
]);

export function defaultIsFailure(o: Outcome): boolean {
  const code = o.error?.code;
  if (code === ExiosError.ERR_CANCELED) return false;
  if (code !== undefined && FAILURE_CODES.has(code)) return true;
  const status = o.response?.status ?? o.error?.response?.status;
  if (status === undefined) return false;
  return status >= 500 || status === 408 || status === 429;
}

/**
 * Handle for one logical request. `epoch` stamps the breaker generation at
 * acquire time (incremented on every transition) so stale outcomes are ignored.
 */
export type Ticket = {
  probe: boolean;
  done: boolean;
  epoch: number;
  at: number;
};

/** Internal observer for state transitions (instance events); runs after `onStateChange`. */
export type TransitionHook = (key: string, from: BreakerState, to: BreakerState) => void;

export class CircuitBreaker {
  private _state: BreakerState = "closed";
  private epoch = 0;
  private openedAt = 0;
  private consecutive = 0;
  private samples: { t: number; failed: boolean }[] = [];
  private probes = new Set<Ticket>();
  private windowFailures = 0;
  private probeSuccesses = 0;

  constructor(
    private readonly key: string,
    private readonly cfg: BreakerConfig,
    private readonly now: () => number = Date.now,
    private readonly onTransition?: TransitionHook,
  ) {}

  /** Stored state; open -> half-open happens lazily on `acquire` (no timers). */
  get state(): BreakerState {
    return this._state;
  }

  retryAt(): number {
    return this.openedAt + this.cfg.resetTimeoutMs;
  }

  acquire(config?: InternalConfig): Ticket {
    if (this._state === "open") {
      if (this.now() < this.retryAt())
        throw new CircuitOpenError(this.key, this.retryAt(), config);
      this.transition("half-open");
    }
    if (this._state === "half-open") {
      // A probe that never settled is treated as failed so the origin cannot wedge.
      const cutoff = this.now() - this.cfg.resetTimeoutMs;
      for (const p of this.probes) {
        if (p.at <= cutoff) {
          this.transition("open");
          throw new CircuitOpenError(this.key, this.retryAt(), config);
        }
      }
      if (this.probes.size >= this.cfg.halfOpenMaxRequests) {
        // Probe slots full: retryAt is now() (a slot may free any moment).
        throw new CircuitOpenError(this.key, this.now(), config);
      }
      const probe: Ticket = {
        probe: true,
        done: false,
        epoch: this.epoch,
        at: this.now(),
      };
      this.probes.add(probe);
      return probe;
    }
    return { probe: false, done: false, epoch: this.epoch, at: this.now() };
  }

  /** Called before each retry: a non-probe ticket may not continue unless closed. */
  check(ticket: Ticket): void {
    if (
      this._state === "closed" ||
      (ticket.probe && ticket.epoch === this.epoch)
    )
      return;
    throw new CircuitOpenError(
      this.key,
      this._state === "open" ? this.retryAt() : this.now(),
    );
  }

  record(ticket: Ticket, failed: boolean): void {
    if (ticket.done) return;
    ticket.done = true;
    if (ticket.epoch !== this.epoch) return; // stale: belongs to a previous period
    if (ticket.probe) {
      this.probes.delete(ticket);
      if (this._state !== "half-open") return;
      if (failed) return this.transition("open");
      if (++this.probeSuccesses >= this.cfg.successThreshold)
        this.transition("closed");
      return;
    }
    if (this._state !== "closed") return;
    if (this.cfg.windowMs !== undefined) {
      const t = this.now();
      this.samples.push({ t, failed });
      if (failed) this.windowFailures++;
      let i = 0;
      while (
        i < this.samples.length &&
        t - this.samples[i].t > this.cfg.windowMs
      ) {
        if (this.samples[i].failed) this.windowFailures--;
        i++;
      }
      if (i > 0) this.samples.splice(0, i);
      if (
        this.samples.length >= this.cfg.minRequests &&
        this.windowFailures / this.samples.length >=
          this.cfg.failureRateThreshold
      ) {
        this.transition("open");
      }
      return;
    }
    this.consecutive = failed ? this.consecutive + 1 : 0;
    if (this.consecutive >= this.cfg.failureThreshold) this.transition("open");
  }

  /** No outcome (cancel): frees a probe slot, never changes state. */
  release(ticket: Ticket): void {
    if (ticket.done) return;
    ticket.done = true;
    if (ticket.probe && ticket.epoch === this.epoch) this.probes.delete(ticket);
  }

  private transition(to: BreakerState): void {
    const from = this._state;
    this._state = to;
    this.epoch++;
    this.probes = new Set();
    this.windowFailures = 0;
    this.probeSuccesses = 0;
    this.consecutive = 0;
    this.samples = [];
    if (to === "open") this.openedAt = this.now();
    try {
      this.cfg.onStateChange?.(this.key, from, to);
    } catch {
      // a throwing observer must not break breaker state handling
    }
    this.onTransition?.(this.key, from, to); // EventHub isolates its own listeners
  }
}

export class BreakerRegistry {
  private breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly getConfig: () => false | BreakerConfig,
    private readonly now: () => number = Date.now,
    private readonly onTransition?: TransitionHook,
  ) {}

  get(key: string): CircuitBreaker | null {
    const cfg = this.getConfig();
    if (cfg === false) return null;
    let b = this.breakers.get(key);
    if (!b) {
      b = new CircuitBreaker(key, cfg, this.now, this.onTransition);
      this.breakers.set(key, b);
    }
    return b;
  }

  state(key: string): BreakerState {
    return this.breakers.get(key)?.state ?? "closed";
  }

  reset(key?: string): void {
    if (key === undefined) this.breakers.clear();
    else this.breakers.delete(key);
  }
}
