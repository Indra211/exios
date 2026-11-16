export function combineSignals(...signals: (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  cleanup(): void;
} {
  const controller = new AbortController();
  const active = signals.filter((s): s is AbortSignal => !!s);
  const listeners: Array<() => void> = [];
  const cleanup = () => {
    for (const off of listeners.splice(0)) off();
  };
  for (const s of active) {
    if (s.aborted) {
      controller.abort(s.reason);
      cleanup();
      return { signal: controller.signal, cleanup };
    }
  }
  for (const s of active) {
    const onAbort = () => {
      controller.abort(s.reason);
      cleanup();
    };
    s.addEventListener("abort", onAbort, { once: true });
    listeners.push(() => s.removeEventListener("abort", onAbort));
  }
  return { signal: controller.signal, cleanup };
}

export function attemptSignal(
  user: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; timedOut(): boolean; cleanup(): void } {
  const timer = new AbortController();
  let fired = false;
  let handle: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs > 0) {
    handle = setTimeout(() => {
      fired = true;
      timer.abort(new Error("timeout"));
    }, timeoutMs);
  }
  const combined = combineSignals(user, timer.signal);
  return {
    signal: combined.signal,
    timedOut: () => fired,
    cleanup() {
      if (handle !== undefined) clearTimeout(handle);
      handle = undefined;
      combined.cleanup();
    },
  };
}
