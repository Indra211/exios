// @indra211/exios/testing: a mock adapter for unit tests. It imports the package itself (not a copy),
// so errors are the application's own ExiosError classes and the real request/response pipeline runs.
import exios from "@indra211/exios";
import type {
  AdapterFn,
  ExiosInstance,
  ExiosResponse,
  InternalConfig,
  Method,
} from "@indra211/exios";
import { INTERNALS, type Internals } from "../core/internals";
import { utf8Encode } from "../core/utf8";

const core = (exios as unknown as Record<symbol, Internals | undefined>)[INTERNALS];
if (!core)
  throw new Error("@indra211/exios/testing: the installed @indra211/exios is too old (needs 3.2.0 or newer)");
const { abortError, buildFullPath, finishResponse, prepareRequest } = core;
const { ExiosError } = exios;

/** `[status, data?, headers?]`: what a reply function returns. */
export type MockReplyTuple = [status: number, data?: unknown, headers?: Record<string, string>];
export type MockReplyFn = (config: InternalConfig) => MockReplyTuple | Promise<MockReplyTuple>;

/** Extra conditions for a handler; every given one must match. */
export interface MockMatchOptions {
  /** Deep-equal to `config.params`. */
  params?: Record<string, unknown>;
  /** Each listed header must be sent with this value (names are case-insensitive). */
  headers?: Record<string, string>;
  /** Deep-equal to the request body (a JSON string body is parsed first), or a predicate. */
  data?: unknown;
  /** Any other condition. */
  match?: (config: InternalConfig) => boolean;
}

export type MockUrlMatcher = string | RegExp | ((url: string) => boolean);

/** One recorded request. */
export interface MockRequest {
  method: Lowercase<Method>;
  /** The full URL, with params. */
  url: string;
  /** The headers as sent. */
  headers: Record<string, string>;
  /** `config.data` as given (before transformRequest). */
  data: unknown;
  /** The body as sent (after transformRequest). */
  body: unknown;
  config: InternalConfig;
}

export interface MockHandler {
  /** Respond with this status, data and headers. Plain objects and arrays are sent as JSON. */
  reply(status: number, data?: unknown, headers?: Record<string, string>): MockAdapter;
  reply(fn: MockReplyFn): MockAdapter;
  /** Like `reply`, for the next matching request only. */
  replyOnce(status: number, data?: unknown, headers?: Record<string, string>): MockAdapter;
  replyOnce(fn: MockReplyFn): MockAdapter;
  /** Fail like a refused or dropped connection (`ERR_NETWORK`, retried like a real one). */
  networkError(): MockAdapter;
  networkErrorOnce(): MockAdapter;
  /** Fail like an expired `timeout` (`ECONNABORTED`, or `ETIMEDOUT` with `transitional.clarifyTimeoutError`). */
  timeout(): MockAdapter;
  timeoutOnce(): MockAdapter;
  /** Wait this long before answering (combined with `timeout`/`signal` like a slow server). */
  delay(ms: number): MockHandler;
}

export interface MockAdapterOptions {
  /** Delay every reply (ms). Default 0. */
  delay?: number;
  /** A request no handler matches: `'throw'` (default) rejects with `ERR_MOCK_NO_MATCH`; `'404'` answers 404. */
  onNoMatch?: "throw" | "404";
}

type Reply =
  | { kind: "reply"; fn: MockReplyFn }
  | { kind: "networkError" }
  | { kind: "timeout" };

interface Handler {
  method: Lowercase<Method> | "any";
  url: MockUrlMatcher | undefined;
  options: MockMatchOptions;
  reply: Reply;
  once: boolean;
  delay: number | undefined;
}

type HistoryMap = { [M in Lowercase<Method>]: MockRequest[] } & { all: MockRequest[] };

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const;

export interface MockAdapter {
  /** Use as `config.adapter` (or `createMockAdapter(instance)` sets it for you). */
  readonly adapter: AdapterFn;
  /** Requests received, all of them and per method. */
  readonly history: HistoryMap;
  onGet(url?: MockUrlMatcher, options?: MockMatchOptions): MockHandler;
  onPost(url?: MockUrlMatcher, options?: MockMatchOptions): MockHandler;
  onPut(url?: MockUrlMatcher, options?: MockMatchOptions): MockHandler;
  onPatch(url?: MockUrlMatcher, options?: MockMatchOptions): MockHandler;
  onDelete(url?: MockUrlMatcher, options?: MockMatchOptions): MockHandler;
  onHead(url?: MockUrlMatcher, options?: MockMatchOptions): MockHandler;
  onOptions(url?: MockUrlMatcher, options?: MockMatchOptions): MockHandler;
  /** Any method. */
  onAny(url?: MockUrlMatcher, options?: MockMatchOptions): MockHandler;
  /** Remove every handler and the history. */
  reset(): void;
  resetHandlers(): void;
  resetHistory(): void;
  /** Give the instance back the adapter it had before `createMockAdapter(instance)`. */
  restore(): void;
}

/**
 * A mock adapter. With an instance, it becomes that instance's adapter (`restore()` undoes it); without
 * one, pass `mock.adapter` as `config.adapter`. The rest of exios (transforms, validateStatus, retry,
 * breaker, interceptors, plugins, events) runs for real on top of it.
 */
export function createMockAdapter(
  instance?: ExiosInstance,
  options: MockAdapterOptions = {},
): MockAdapter {
  const handlers: Handler[] = [];
  const history = emptyHistory();
  const baseDelay = options.delay ?? 0;
  checkDelay(baseDelay);
  const previous = instance ? { adapter: instance.defaults.adapter } : undefined;

  const adapter: AdapterFn = async (config) => {
    const prepared = prepareRequest(config);
    const request: MockRequest = {
      method: config.method,
      url: prepared.url,
      headers: prepared.headers,
      data: config.data,
      body: prepared.body,
      config,
    };
    history.all.push(request);
    history[config.method]?.push(request);

    const fullPath = buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls);
    const handler = handlers.find((h) => matches(h, config, request, fullPath));
    if (handler?.once) handlers.splice(handlers.indexOf(handler), 1);
    const ms = handler?.delay ?? baseDelay;
    const reqInfo = { mock: true, method: config.method, url: prepared.url };

    if (!handler) {
      if (options.onNoMatch === "404") {
        await wait(ms, config, reqInfo);
        return finishResponse(config, { status: 404, statusText: "Not Found", headers: {}, data: "", request: reqInfo });
      }
      throw new ExiosError(
        `[exios mock] no handler for ${config.method.toUpperCase()} ${prepared.url}`,
        "ERR_MOCK_NO_MATCH",
        config,
        reqInfo,
      );
    }

    const r = handler.reply;
    if (r.kind === "timeout") {
      await wait(ms, config, reqInfo);
      throw timeoutError(config, reqInfo);
    }
    await wait(ms, config, reqInfo);
    if (r.kind === "networkError") throw new ExiosError("Network Error", ExiosError.ERR_NETWORK, config, reqInfo);
    const [status, data, headers = {}] = await r.fn(config);
    const raw = toRaw(data, headers, config);
    return finishResponse(config, {
      status,
      statusText: STATUS_TEXT[status] ?? "",
      headers: raw.headers,
      data: raw.data,
      request: reqInfo,
    });
  };

  const on = (method: Handler["method"]) => (url?: MockUrlMatcher, opts: MockMatchOptions = {}): MockHandler => {
    let delay: number | undefined;
    const add = (reply: Reply, once: boolean) => {
      handlers.push({ method, url, options: opts, reply, once, delay });
      return mock;
    };
    const fnOf = (a: number | MockReplyFn, data?: unknown, headers?: Record<string, string>): MockReplyFn => {
      if (typeof a === "function") return a;
      if (!Number.isInteger(a)) throw new TypeError(`[exios mock] reply status must be an integer (got ${String(a)})`);
      return () => [a, data, headers];
    };
    const h: MockHandler = {
      reply: (a: number | MockReplyFn, data?: unknown, headers?: Record<string, string>) =>
        add({ kind: "reply", fn: fnOf(a, data, headers) }, false),
      replyOnce: (a: number | MockReplyFn, data?: unknown, headers?: Record<string, string>) =>
        add({ kind: "reply", fn: fnOf(a, data, headers) }, true),
      networkError: () => add({ kind: "networkError" }, false),
      networkErrorOnce: () => add({ kind: "networkError" }, true),
      timeout: () => add({ kind: "timeout" }, false),
      timeoutOnce: () => add({ kind: "timeout" }, true),
      delay: (ms) => {
        checkDelay(ms);
        delay = ms;
        return h;
      },
    };
    return h;
  };

  const mock: MockAdapter = {
    adapter,
    history,
    onGet: on("get"),
    onPost: on("post"),
    onPut: on("put"),
    onPatch: on("patch"),
    onDelete: on("delete"),
    onHead: on("head"),
    onOptions: on("options"),
    onAny: on("any"),
    reset() {
      handlers.length = 0;
      mock.resetHistory();
    },
    resetHandlers() {
      handlers.length = 0;
    },
    resetHistory() {
      for (const list of Object.values(history)) list.length = 0;
    },
    restore() {
      if (instance && previous && instance.defaults.adapter === adapter) instance.defaults.adapter = previous.adapter;
    },
  };
  if (instance) instance.defaults.adapter = adapter;
  return mock;
}

function emptyHistory(): HistoryMap {
  const h = { all: [] } as unknown as HistoryMap;
  for (const m of METHODS) h[m] = [];
  return h;
}

function checkDelay(ms: unknown): void {
  if (typeof ms !== "number" || !(ms >= 0) || !Number.isFinite(ms))
    throw new TypeError(`[exios mock] delay must be a non-negative finite number (got ${String(ms)})`);
}

function matches(h: Handler, config: InternalConfig, req: MockRequest, fullPath: string): boolean {
  if (h.method !== "any" && h.method !== config.method) return false;
  if (h.url !== undefined && !urlMatches(h.url, [config.url ?? "", fullPath, req.url])) return false;
  const o = h.options;
  if (o.params !== undefined && !deepEqual(o.params, config.params ?? {})) return false;
  if (o.headers !== undefined) {
    const sent = lowerKeys(req.headers);
    for (const [k, v] of Object.entries(o.headers)) if (sent[k.toLowerCase()] !== String(v)) return false;
  }
  if (o.data !== undefined) {
    if (typeof o.data === "function") {
      if (!(o.data as (d: unknown) => boolean)(config.data)) return false;
    } else if (!deepEqual(o.data, parseBody(config.data))) return false;
  }
  return !o.match || o.match(config);
}

/** A string matches `config.url`, the full URL, or (when it has no query) either without its query. */
function urlMatches(m: MockUrlMatcher, candidates: string[]): boolean {
  if (typeof m === "function") return candidates.some(m);
  if (m instanceof RegExp) return candidates.some((c) => test(m, c));
  return candidates.some((c) => c === m || (!m.includes("?") && c.split("?")[0] === m));
}

function test(re: RegExp, s: string): boolean {
  re.lastIndex = 0; // a /g or /y RegExp keeps state between calls
  return re.test(s);
}

function parseBody(data: unknown): unknown {
  if (typeof data !== "string") return data;
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
}

function lowerKeys(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    // Query values are often numbers on one side and strings on the other.
    return (typeof a === "number" || typeof b === "number") && String(a) === String(b);
  }
  if (a instanceof Date || b instanceof Date)
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return (
    ka.length === kb.length &&
    ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

const isPlain = (v: unknown) =>
  Array.isArray(v) ||
  (typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v)));

/** Shape reply data like a server response: JSON text for objects, bytes for arraybuffer / blob. */
function toRaw(
  data: unknown,
  headers: Record<string, string>,
  config: InternalConfig,
): { data: unknown; headers: Record<string, string> } {
  const h = lowerKeys(headers);
  let body = data === undefined ? "" : data;
  if (isPlain(body)) {
    body = JSON.stringify(body);
    h["content-type"] ??= "application/json";
  }
  if (typeof body === "string") {
    if (config.responseType === "arraybuffer") {
      const bytes = utf8Encode(body);
      body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    else if (config.responseType === "blob" && typeof Blob !== "undefined")
      body = new Blob([body], h["content-type"] ? { type: h["content-type"] } : {});
  }
  return { data: body, headers: h };
}

function timeoutError(config: InternalConfig, request: unknown) {
  return new ExiosError(
    config.timeoutErrorMessage ?? `timeout of ${config.timeout ?? 0}ms exceeded`,
    config.transitional?.clarifyTimeoutError ? ExiosError.ETIMEDOUT : ExiosError.ECONNABORTED,
    config,
    request,
  );
}

/**
 * Wait `ms`, like a server taking that long: the request's `timeout` and `signal` still apply, so a
 * delay longer than `timeout` fails with a timeout error and an abort cancels the wait.
 */
function wait(ms: number, config: InternalConfig, request: unknown): Promise<void> {
  const signal = config.signal;
  if (signal?.aborted) return Promise.reject(abortError(signal, config, request));
  const limit = config.timeout && config.timeout > 0 && config.timeout <= ms ? config.timeout : undefined;
  if (ms === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => signal?.removeEventListener("abort", onAbort);
    const timer = setTimeout(() => {
      done();
      if (limit !== undefined) reject(timeoutError(config, request));
      else resolve();
    }, limit ?? ms);
    const onAbort = () => {
      clearTimeout(timer);
      done();
      reject(abortError(signal, config, request));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const STATUS_TEXT: Record<number, string> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  301: "Moved Permanently",
  302: "Found",
  304: "Not Modified",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};
