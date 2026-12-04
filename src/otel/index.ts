// @indra211/exios/otel: OpenTelemetry tracing and metrics as an exios plugin. It has no dependency of
// its own: pass the `@opentelemetry/api` module you already use (`import * as api from '@opentelemetry/api'`).
// Types below are the small structural subset of that API the plugin calls.
import exios from "@indra211/exios";
import type { ExiosPlugin, ExiosResponse, InternalConfig } from "@indra211/exios";
import { INTERNALS, type Internals } from "../core/internals";

const core = (exios as unknown as Record<symbol, Internals | undefined>)[INTERNALS];
if (!core)
  throw new Error("@indra211/exios/otel: the installed @indra211/exios is too old (needs 3.3.0 or newer)");
const { buildFullPath, buildURL, createRequestId, redactURL } = core;

/** Same shape as `AttributeValue` in @opentelemetry/api (homogeneous arrays). */
type AttributeValue =
  | string
  | number
  | boolean
  | Array<null | undefined | string>
  | Array<null | undefined | number>
  | Array<null | undefined | boolean>;
export type OtelAttributes = Record<string, AttributeValue | undefined>;

export interface OtelSpan {
  setAttribute(key: string, value: AttributeValue): unknown;
  setAttributes(attributes: OtelAttributes): unknown;
  addEvent(name: string, attributes?: OtelAttributes): unknown;
  setStatus(status: { code: number; message?: string }): unknown;
  recordException(exception: Error | string): void;
  end(): void;
}

/** The parts of `@opentelemetry/api` the plugin uses (pass the module itself). */
export interface OtelApi {
  trace: {
    getTracer(name: string, version?: string): {
      startSpan(name: string, options?: { kind?: number; attributes?: OtelAttributes }, context?: unknown): OtelSpan;
    };
    setSpan(context: unknown, span: OtelSpan): unknown;
  };
  context: { active(): unknown };
  propagation: { inject(context: unknown, carrier: unknown): void };
  metrics?: {
    getMeter(name: string, version?: string): {
      createHistogram(
        name: string,
        options?: { description?: string; unit?: string; advice?: { explicitBucketBoundaries?: number[] } },
      ): { record(value: number, attributes?: OtelAttributes): void };
    };
  };
}

export interface OtelPluginOptions {
  /** The `@opentelemetry/api` module: `import * as api from '@opentelemetry/api'`. */
  api: OtelApi;
  /** Tracer and meter name. Default `'@indra211/exios'`. */
  name?: string;
  /** Tracer and meter version. */
  version?: string;
  /**
   * Which requests get trace-context headers (`traceparent`, ... from the registered propagator).
   * Default: every request in Node and other servers; same-origin requests only in browsers (a new header
   * on a cross-origin request triggers a CORS preflight and must be allowed by the server). A RegExp is
   * tested against the full URL.
   */
  propagate?: boolean | RegExp | ((url: string) => boolean);
  /** Record the `http.client.request.duration` histogram. Default true (when the API has metrics). */
  metrics?: boolean;
  /** Span name. Default: the HTTP method, as the semantic conventions prescribe (e.g. `GET`). */
  spanName?: (config: InternalConfig) => string;
  /** Extra span attributes, e.g. from `config.metadata`. Called once, when the span starts. */
  attributes?: (config: InternalConfig) => OtelAttributes;
  /** Plugin name. Default `'otel'`. */
  pluginName?: string;
}

const SPAN_KIND_CLIENT = 2;
const STATUS_ERROR = 2;
const KNOWN_METHODS = new Set(["CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "TRACE"]);
const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

interface SpanState {
  span: OtelSpan;
  start: number;
  /** Attributes shared by the span and the duration metric. */
  common: OtelAttributes;
}

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/**
 * One CLIENT span per logical request (retries are span events on it), following the OpenTelemetry HTTP
 * client semantic conventions, plus trace-context propagation and the `http.client.request.duration`
 * histogram. Register it first, so it sees what every other plugin does.
 */
export function createOtelPlugin(options: OtelPluginOptions): ExiosPlugin {
  const api = options?.api;
  if (!api?.trace || !api.context || !api.propagation)
    throw new TypeError("createOtelPlugin: pass the @opentelemetry/api module as `api`");
  const name = options.name ?? "@indra211/exios";
  const tracer = api.trace.getTracer(name, options.version);
  const histogram =
    options.metrics !== false && api.metrics
      ? api.metrics.getMeter(name, options.version).createHistogram("http.client.request.duration", {
          description: "Duration of HTTP client requests.",
          unit: "s",
          advice: { explicitBucketBoundaries: DURATION_BUCKETS },
        })
      : undefined;
  const shouldPropagate = propagationRule(options.propagate);

  const byConfig = new WeakMap<InternalConfig, SpanState>();
  const byId = new Map<string, SpanState>();

  const finish = (
    config: InternalConfig,
    outcome: { response?: ExiosResponse; status?: number; errorType?: string; error?: unknown; attempts?: number },
  ) => {
    const state = byConfig.get(config);
    if (!state) return;
    byConfig.delete(config);
    if (config.requestId !== undefined && byId.get(config.requestId) === state) byId.delete(config.requestId);
    const { span } = state;
    const status = outcome.response?.status ?? outcome.status;
    let errorType = outcome.errorType;
    if (errorType === undefined && status !== undefined && status >= 400) errorType = String(status);
    const end: OtelAttributes = {};
    if (status !== undefined) end["http.response.status_code"] = status;
    if (errorType !== undefined) end["error.type"] = errorType;
    const meta = outcome.response?.meta;
    const attempts = meta?.attempts ?? outcome.attempts;
    if (attempts !== undefined) {
      end["exios.attempts"] = attempts;
      if (attempts > 1) end["http.request.resend_count"] = attempts - 1;
    }
    if (meta?.cached) end["exios.cached"] = true;
    if (meta?.deduped) end["exios.deduped"] = true;
    try {
      span.setAttributes(end);
      if (outcome.error !== undefined) {
        const err = outcome.error;
        span.recordException(err instanceof Error ? err : String(err));
      }
      if (errorType !== undefined && errorType !== "ERR_CANCELED") {
        const message = outcome.error instanceof Error ? outcome.error.message : undefined;
        span.setStatus(message === undefined ? { code: STATUS_ERROR } : { code: STATUS_ERROR, message });
      }
      span.end();
      histogram?.record((now() - state.start) / 1000, {
        ...state.common,
        ...(status !== undefined ? { "http.response.status_code": status } : {}),
        ...(errorType !== undefined ? { "error.type": errorType } : {}),
      });
    } catch (e) {
      report(e);
    }
  };

  return {
    name: options.pluginName ?? "otel",
    setup(instance) {
      return instance.on("retry", (e) => {
        const state = byId.get(e.requestId);
        if (!state) return;
        const attrs: OtelAttributes = { "exios.retry.attempt": e.attempt, "exios.retry.delay_ms": e.delayMs };
        if (e.status !== undefined) attrs["http.response.status_code"] = e.status;
        if (e.error?.code !== undefined) attrs["error.type"] = e.error.code;
        state.span.addEvent("exios.retry", attrs);
      });
    },
    beforeRequest(config) {
      try {
        config.requestId ??= createRequestId();
        const url = buildURL(
          buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls),
          config.params,
          config.paramsSerializer,
        );
        const method = config.method.toUpperCase();
        const common: OtelAttributes = { "http.request.method": KNOWN_METHODS.has(method) ? method : "_OTHER" };
        const target = parseURL(url);
        if (target) {
          common["server.address"] = target.hostname.replace(/^\[|\]$/g, "");
          common["server.port"] = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
          common["url.scheme"] = target.protocol.replace(/:$/, "");
        }
        const attributes: OtelAttributes = {
          ...common,
          "url.full": redactURL(target ? target.href : url),
          "exios.request_id": config.requestId,
          ...(KNOWN_METHODS.has(method) ? {} : { "http.request.method_original": method }),
          ...options.attributes?.(config),
        };
        const parent = api.context.active();
        const span = tracer.startSpan(options.spanName?.(config) ?? (KNOWN_METHODS.has(method) ? method : "HTTP"), { kind: SPAN_KIND_CLIENT, attributes }, parent);
        const state: SpanState = { span, start: now(), common };
        byConfig.set(config, state);
        byId.set(config.requestId, state);
        if (shouldPropagate(target ? target.href : url, target)) {
          const carrier: Record<string, string> = {};
          api.propagation.inject(api.trace.setSpan(parent, span), carrier);
          // A header the caller set themselves wins.
          for (const [k, v] of Object.entries(carrier))
            if (config.headers[k] === undefined) config.headers[k] = v;
        }
      } catch (e) {
        report(e); // tracing must never break a request
      }
      return config;
    },
    afterResponse(response, config) {
      finish(config, { response });
    },
    onError(error, config) {
      const e = error as { code?: string; name?: string; response?: { status?: number }; status?: number; meta?: { attempts?: number } } | undefined;
      const status = e?.response?.status ?? e?.status;
      const outcome: Parameters<typeof finish>[1] = {
        error,
        // Semantic conventions: the status code when there was an error response, else the error kind.
        errorType: status !== undefined ? String(status) : (e?.code ?? e?.name ?? "_OTHER"),
      };
      if (status !== undefined) outcome.status = status;
      if (e?.meta?.attempts !== undefined) outcome.attempts = e.meta.attempts;
      finish(config, outcome);
    },
    onCancel(error, config) {
      finish(config, { errorType: "ERR_CANCELED", attempts: error.meta.attempts });
    },
  };
}

function parseURL(url: string): URL | undefined {
  try {
    const base = typeof location !== "undefined" ? location.href : undefined;
    return base === undefined ? new URL(url) : new URL(url, base);
  } catch {
    return undefined;
  }
}

function propagationRule(rule: OtelPluginOptions["propagate"]): (url: string, target?: URL) => boolean {
  if (rule === false) return () => false;
  if (rule === true) return () => true;
  if (typeof rule === "function") return rule;
  if (rule instanceof RegExp)
    return (url) => {
      rule.lastIndex = 0;
      return rule.test(url);
    };
  if (rule !== undefined) throw new TypeError("createOtelPlugin: propagate must be a boolean, a RegExp or a function");
  // Default: browsers (pages and workers have `location`) only same-origin; everywhere else, everything.
  if (typeof location === "undefined" || !location.origin || location.origin === "null") return () => true;
  return (_url, target) => target?.origin === location.origin;
}

function report(err: unknown): void {
  if (typeof console !== "undefined") console.error("[exios] otel plugin failed:", err);
}
