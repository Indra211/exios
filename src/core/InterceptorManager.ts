import type { InternalConfig } from "../types";

export interface InterceptorOptions {
  synchronous?: boolean;
  runWhen?: (config: InternalConfig) => boolean;
}

export interface InterceptorHandler<V> {
  fulfilled?: ((value: V) => V | Promise<V>) | null;
  rejected?: ((error: any) => any) | null;
  synchronous: boolean;
  runWhen: ((config: InternalConfig) => boolean) | null;
}

/** axios-style interceptor registry: ids are array indexes, ejected slots become null. */
export class InterceptorManager<V> {
  private handlers: (InterceptorHandler<V> | null)[] = [];

  use(
    onFulfilled?: ((value: V) => V | Promise<V>) | null,
    onRejected?: ((error: any) => any) | null,
    opts?: InterceptorOptions,
  ): number {
    this.handlers.push({
      fulfilled: onFulfilled,
      rejected: onRejected,
      synchronous: opts?.synchronous ?? false,
      runWhen: opts?.runWhen ?? null,
    });
    return this.handlers.length - 1;
  }

  eject(id: number): void {
    if (this.handlers[id]) this.handlers[id] = null;
  }

  clear(): void {
    this.handlers = [];
  }

  forEach(fn: (handler: InterceptorHandler<V>) => void): void {
    for (const h of this.handlers) if (h) fn(h);
  }
}
