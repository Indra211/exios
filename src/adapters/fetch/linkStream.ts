const isStream = (v: unknown): v is ReadableStream =>
  typeof ReadableStream !== "undefined" && v instanceof ReadableStream;

/** Cancel a response body nobody will read (e.g. a discarded attempt before a retry). Never throws. */
export function cancelBody(data: unknown): void {
  if (isStream(data) && !data.locked) data.cancel().catch(() => {});
}

/**
 * Keep the user's abort signal linked to a `responseType: 'stream'` body after the request resolved:
 * aborting errors the returned stream with `abortError()` and cancels the underlying body. The
 * listener is removed as soon as the stream ends, errors or is cancelled, so nothing leaks.
 * The per-attempt timeout is deliberately NOT linked: it only covers getting the response.
 */
export function linkStream<T>(
  body: ReadableStream<T>,
  signal: AbortSignal | undefined,
  abortError: () => unknown,
): ReadableStream<T> {
  if (!signal) return body;
  const reader = body.getReader();
  let detach = () => {};
  const safe = (fn: () => void) => {
    try {
      fn();
    } catch {
      // controller already closed/errored (e.g. a read that settled after abort)
    }
  };
  return new ReadableStream<T>({
    start(controller) {
      const onAbort = () => {
        detach();
        safe(() => controller.error(abortError()));
        reader.cancel(signal.reason).catch(() => {});
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      detach = () => {
        detach = () => {};
        signal.removeEventListener("abort", onAbort);
      };
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          detach();
          safe(() => controller.close());
        } else safe(() => controller.enqueue(value));
      } catch (err) {
        detach();
        safe(() => controller.error(signal.aborted ? abortError() : err));
      }
    },
    cancel(reason) {
      detach();
      return reader.cancel(reason);
    },
  });
}
