import { buildFullPath } from "./buildURL";
import type { ExiosPlugin } from "./plugins";
import type { RequestEventBase } from "./events";
import { redactHeaders, redactURL } from "./redact";

export type LogLevel = "debug" | "info" | "warn" | "error";

/** Anything with level methods taking `(message, fields)`: `console`, winston, consola, ... */
export interface ExiosLogger {
  debug?(message: string, fields: LogFields): void;
  info?(message: string, fields: LogFields): void;
  warn?(message: string, fields: LogFields): void;
  error?(message: string, fields: LogFields): void;
}

/** Structured fields of one log entry. Secrets are never included. */
export interface LogFields {
  event:
    | "request"
    | "response"
    | "error"
    | "retry"
    | "timeout"
    | "canceled"
    | "cache"
    | "circuitOpen"
    | "circuitHalfOpen"
    | "circuitClose";
  requestId?: string;
  correlationId?: string;
  method?: string;
  /** baseURL + url (without params); credentials removed. */
  url?: string;
  status?: number;
  code?: string;
  attempt?: number;
  attempts?: number;
  delayMs?: number;
  durationMs?: number;
  timeoutMs?: number;
  /** "cached" or "deduped" for `event: 'cache'`. */
  source?: string;
  /** Circuit breaker key and transition. */
  key?: string;
  from?: string;
  to?: string;
  /** Request headers, sensitive ones redacted (only with `headers: true`). */
  headers?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface LoggerPluginOptions {
  /** Where entries go. Default `console`. */
  logger?: ExiosLogger;
  /** Instead of `logger`: one function for every entry (e.g. pino: `(l, m, f) => pino[l](f, m)`). */
  log?: (level: LogLevel, message: string, fields: LogFields) => void;
  /** Lowest level written. Default `'info'`; `'silent'` writes nothing. */
  level?: LogLevel | "silent";
  /** Add the request headers (sensitive ones redacted) to `request` entries. Default false. */
  headers?: boolean;
  /** Add `config.metadata` to every request entry. Default false. */
  metadata?: boolean;
  /** Plugin name, to register more than one logger on an instance. Default `'logger'`. */
  name?: string;
}

const RANK: Record<LogLevel | "silent", number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

/**
 * Structured request logging, built on lifecycle events: request (debug), response (info, or warn for a
 * 4xx/5xx accepted by validateStatus), retry and timeout (warn), error (error), canceled (debug), cache
 * hits and deduplicated requests (debug), circuit breaker transitions (warn when opening, info otherwise).
 * Never logs bodies, credentials, sensitive headers or credential-like query values.
 */
export function createLoggerPlugin(options: LoggerPluginOptions = {}): ExiosPlugin {
  const min = RANK[options.level ?? "info"];
  if (min === undefined) throw new TypeError(`createLoggerPlugin: unknown level ${String(options.level)}`);
  const target = options.logger ?? (typeof console !== "undefined" ? (console as ExiosLogger) : undefined);
  const write = (level: LogLevel, message: string, fields: LogFields) => {
    if (RANK[level] < min) return;
    if (options.log) return options.log(level, message, fields);
    const fn = target?.[level];
    if (typeof fn === "function") fn.call(target, message, fields);
  };

  const base = (e: RequestEventBase): LogFields & { label: string } => {
    const url = redactURL(e.url);
    const fields: LogFields & { label: string } = {
      label: `${e.method.toUpperCase()} ${url}`,
      event: "request",
      requestId: e.requestId,
      method: e.method.toUpperCase(),
      url,
    };
    if (e.correlationId !== undefined) fields.correlationId = e.correlationId;
    if (options.metadata && e.metadata) fields.metadata = e.metadata;
    return fields;
  };
  const entry = (level: LogLevel, msg: (label: string) => string, f: LogFields & { label: string }) => {
    const { label, ...fields } = f;
    write(level, `[exios] ${msg(label)}`, fields);
  };

  return {
    name: options.name ?? "logger",
    setup(instance) {
      if (min === RANK.silent) return;
      const offs = [
        instance.on("request", (e) => {
          const f = base(e);
          if (options.headers) f.headers = redactHeaders(e.config.headers as Record<string, unknown>);
          entry("debug", (l) => `→ ${l}`, f);
        }),
        instance.on("response", (e) => {
          const f = { ...base(e), event: "response" as const, status: e.status, attempts: e.attempts, durationMs: e.durationMs };
          const retries = e.attempts > 1 ? `, ${e.attempts} attempts` : "";
          entry(e.status >= 400 ? "warn" : "info", (l) => `← ${e.status} ${l} (${e.durationMs}ms${retries})`, f);
        }),
        instance.on("retry", (e) => {
          const reason = e.status !== undefined ? `status ${e.status}` : (e.error?.code ?? "error");
          const f = { ...base(e), event: "retry" as const, attempt: e.attempt, delayMs: e.delayMs };
          if (e.status !== undefined) f.status = e.status;
          if (e.error?.code) f.code = e.error.code;
          entry("warn", (l) => `↻ ${l} attempt ${e.attempt} failed (${reason}), retrying in ${e.delayMs}ms`, f);
        }),
        instance.on("timeout", (e) => {
          const f = { ...base(e), event: "timeout" as const, attempt: e.attempt, timeoutMs: e.timeoutMs };
          if (e.error.code) f.code = e.error.code;
          entry("warn", (l) => `⏱ ${l} ${e.kind === "total" ? "total timeout" : "timeout"} of ${e.timeoutMs}ms`, f);
        }),
        instance.on("error", (e) => {
          const f = { ...base(e), event: "error" as const, attempts: e.attempts, durationMs: e.durationMs };
          if (e.status !== undefined) f.status = e.status;
          if (e.code !== undefined) f.code = e.code;
          const what = e.status !== undefined ? `${e.status}` : (e.code ?? "failed");
          entry("error", (l) => `✕ ${l} ${what} (${e.durationMs}ms)`, f);
        }),
        instance.on("canceled", (e) => {
          entry("debug", (l) => `⊘ ${l} canceled`, { ...base(e), event: "canceled", attempts: e.attempts, durationMs: e.durationMs });
        }),
        ...(["circuitOpen", "circuitHalfOpen", "circuitClose"] as const).map((name) =>
          instance.on(name, (e) => {
            const fields: LogFields = { event: name, key: e.key, from: e.from, to: e.to };
            write(name === "circuitOpen" ? "warn" : "info", `[exios] circuit ${e.key} ${e.from} → ${e.to}`, fields);
          }),
        ),
      ];
      return () => {
        for (const off of offs) off();
      };
    },
    // Cache hits and deduplicated followers make no network request, so they emit no events.
    afterResponse(response, config) {
      const source = response.meta.cached ? "cached" : response.meta.deduped ? "deduped" : undefined;
      if (!source || RANK.debug < min) return;
      const c = response.config ?? config; // the dispatched config: it carries the request id
      const url = redactURL(buildFullPath(c.baseURL, c.url, c.allowAbsoluteUrls));
      const fields: LogFields = { event: "cache", source, method: c.method.toUpperCase(), url, status: response.status };
      if (c.requestId !== undefined) fields.requestId = c.requestId;
      if (c.correlationId !== undefined) fields.correlationId = c.correlationId;
      write("debug", `[exios] ⚡ ${fields.method} ${url} ${source} (${response.status})`, fields);
    },
  };
}
