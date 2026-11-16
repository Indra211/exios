import type { RetryConfig } from "../types";

export function computeDelay(
  attempt: number,
  cfg: RetryConfig,
  random: () => number = Math.random,
): number {
  const capped = Math.min(
    cfg.maxDelayMs,
    cfg.baseDelayMs * cfg.factor ** (attempt - 1),
  );
  return cfg.jitter === "full" ? Math.floor(random() * capped) : capped;
}

export function parseRetryAfter(
  value: string | undefined,
  now: number = Date.now(),
): number | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  // HTTP-date shape only (IMF-fixdate, RFC 850, asctime): Date.parse is too lenient for arbitrary strings
  if (!/^[A-Za-z]{3,9},? /.test(v)) return undefined;
  const date = Date.parse(v);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}
