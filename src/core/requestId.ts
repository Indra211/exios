let seq = 0;

/** Unique id for one logical request: a UUID where `crypto.randomUUID` exists, else time + counter + random. */
export function createRequestId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof c?.randomUUID === "function") {
    try {
      return c.randomUUID(); // throws in some insecure browser contexts
    } catch {
      // fall through
    }
  }
  seq = (seq + 1) % Number.MAX_SAFE_INTEGER;
  return `${Date.now().toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
