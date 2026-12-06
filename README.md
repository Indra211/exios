# exios

An axios-compatible HTTP client with **exponential-backoff retry** and a **circuit breaker** built in. Like axios it uses **XHR in browsers** and **Node's `http`/`https` in Node**, with native `fetch` as a third adapter. Zero runtime dependencies, fully typed, ESM + CJS, runs in Node >= 20, modern browsers, Bun, Deno and edge runtimes.

Retry and the breaker are **on by default** for the default instance and for every `create()` instance, with safe defaults (idempotent methods only, `Retry-After` honoured, breaker outside the retry loop).

## Install

```sh
npm install @indra211/exios
```

CommonJS works too: `require('@indra211/exios')` returns the default instance itself, so `const exios = require('@indra211/exios'); exios.get(...)` works, and named exports are available as properties (`require('@indra211/exios').create`, `.CircuitOpenError`, ...). `require('@indra211/exios').default` is the same instance.

## Quick start

```ts
import exios, { create, isExiosError, isCancel, CircuitOpenError } from "@indra211/exios";

const { data } = await exios.get<{ id: number }>(
  "https://api.example.com/users/1",
  {
    params: { expand: "team" },
  },
);

const api = exios.create({
  baseURL: "https://api.example.com",
  timeout: 5000,
  retry: { retries: 2, baseDelayMs: 200 },
  breaker: { failureThreshold: 5, resetTimeoutMs: 10_000 },
});

api.interceptors.request.use((config) => {
  config.headers.authorization = "Bearer ...";
  return config;
});

try {
  const res = await api.post("/orders", { sku: "a1" });
  console.log(res.status, res.meta.attempts);
} catch (err) {
  if (err instanceof CircuitOpenError)
    console.log("circuit open for", err.origin, "until", err.retryAt);
  else if (isCancel(err)) console.log("canceled");
  else if (isExiosError(err))
    console.log(err.code, err.status, err.meta?.attempts);
}
```

`api.defaults` is mutable, axios-style: `api.defaults.headers.common.Authorization = 'Bearer ...'` and per-method buckets such as `api.defaults.headers.post['Content-Type'] = '...'` work (every bucket always exists). Headers set by request interceptors are normalised before sending: keys are case-insensitive, the last write wins, and `null` removes a header.

The API surface matches axios: `exios(config)`, `exios(url, config)`, `exios.request`, `get/delete/head/options`, `post/put/patch`, `postForm/putForm/patchForm`, `create`, `defaults`, `interceptors`, `getUri`. Responses are `{ data, status, statusText, headers, config, request, meta }`.

## Adapters

| Adapter | Used by default in | Notes |
|---|---|---|
| `xhr` | browsers and web workers | Real upload and download progress everywhere. Ignores `fetchOptions`; always follows redirects (`redirect` is ignored). `responseType: 'stream'` is served by `fetch` (XHR cannot stream); a `ReadableStream` request body is read into memory first. |
| `http` | Node and Bun (Node build) | Node `http`/`https`: `proxy`, `httpAgent`/`httpsAgent`, `maxRedirects`, `beforeRedirect`, `socketPath`, `decompress`, `insecureHTTPParser`, Node `Readable` streams, upload and download progress. |
| `fetch` | Deno, Cloudflare Workers, edge runtimes, service workers | `fetchOptions`, `redirect`, custom `fetch`. Upload progress streams the body where the runtime supports request streams (Node, Deno, Bun, workers); in browser pages it reports one final event. |

The default is `adapter: ['xhr', 'http', 'fetch']`: the first one available wins. Force one with `adapter: 'fetch'` (or pass your own `(config) => Promise<response>` function). Asking for an adapter the runtime does not have rejects with `ERR_NOT_SUPPORT`. `package.json` export conditions pick the build automatically: `node` gets the Node build (with `http`); `browser`, `deno`, `workerd` and `edge-light` get the browser build (no `node:*` imports).

**React Native:** Metro picks the browser build (through the `react-native` export condition), and requests use React Native's `XMLHttpRequest` (or `fetch` with `adapter: 'fetch'`). Where the platform lacks `TextEncoder`, `TextDecoder`, `structuredClone`, `btoa` or a complete `URL`, exios falls back to built-in code, so JSON, request bodies, `auth`, the cache and the circuit breaker work without polyfills. Without `TextDecoder`, `responseEncoding` supports UTF-8 only (other encodings reject with `ERR_BAD_OPTION_VALUE`). `responseType: 'stream'` and upload progress depend on what your React Native version's networking supports.

Retry, the circuit breaker, interceptors, timeouts, cancellation and error codes behave the same on every adapter. `response.request` is the `XMLHttpRequest`, `ClientRequest` or `Request` that was sent; on the `http` adapter `response.request.responseURL` is the final URL after redirects.

With `responseType: 'stream'`, `timeout` covers only getting the response, not reading the stream; aborting `signal` (or a `cancelToken`) after the response resolved still stops the stream with a `CanceledError`. A stream body from an attempt that is retried is cancelled.

### Node `http` options

```ts
await exios.get(url, {
  proxy: { protocol: "http", host: "127.0.0.1", port: 8080, auth: { username: "u", password: "p" } },
  httpsAgent: new https.Agent({ keepAlive: true }),
  maxRedirects: 5,            // default 21; 0 returns the 3xx response
  beforeRedirect: (options, { statusCode, headers }) => {},
  decompress: true,           // gzip, deflate, br (default true)
  socketPath: "/var/run/docker.sock",
});
```

- **Proxy:** `proxy` wins; `proxy: false` disables proxying; otherwise `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` (and lowercase variants) are used, like axios. HTTPS targets go through a `CONNECT` tunnel, using the TLS options (`ca`, `rejectUnauthorized`, ...) of your `httpsAgent`. An `https:` proxy (`protocol: 'https'` or `HTTPS_PROXY=https://...`) is reached over TLS. Aborts and timeouts also tear down a `CONNECT` still in progress.
- **Redirects:** 303, and 301/302 after a POST, become GET without a body; 307/308 resend the method and body (a one-shot stream body cannot be resent, so the 307/308 is returned). A redirect to another host or port, or from `https:` to `http:`, drops `Authorization`, `Cookie` and `Proxy-Authorization`. A redirect that would have to resend a one-shot stream body is returned instead of followed. Too many redirects reject with `ERR_FR_TOO_MANY_REDIRECTS` (never retried).
- **Protocols:** only `http:` and `https:`. Any other URL (`file:`, `ftp:`, `data:`, ...), whether requested or reached through a redirect, rejects with `ERR_BAD_REQUEST` (`Unsupported protocol ftp:`) before anything is sent. A malformed `Location` header rejects with `ERR_BAD_RESPONSE`.
- **Network errors** keep `code: 'ERR_NETWORK'` (retry and the breaker depend on it); the Node error is in `error.cause`, so `error.cause.code` is `ECONNREFUSED`, `ECONNRESET`, `ENOTFOUND`, ... (axios puts that in `error.code` instead).
- **Bodies:** `FormData`, `Blob`, `URLSearchParams`, strings and typed arrays are buffered (so they are resent on retries and redirects, with an exact `Content-Length`); web `ReadableStream` and Node `Readable` bodies (including `fs` streams and the `form-data` package, whose `getHeaders()` boundary is used) are streamed and never retried. If a body stream fails, the request rejects with `ERR_BAD_REQUEST` (the stream's error is in `cause`), and an aborted or timed-out request destroys the body stream.

## Progress, XSRF, encodings and CancelToken

- **`onUploadProgress` / `onDownloadProgress`** on every adapter, axios event shape: `{ loaded, total, progress, bytes, rate, estimated, upload | download, event }`. With `decompress`, the download `total` is omitted (the `Content-Length` is the compressed size).
- **XSRF** (browsers): `xsrfCookieName` (default `'XSRF-TOKEN'`) is read from `document.cookie` and sent as `xsrfHeaderName` (default `'X-XSRF-TOKEN'`) when `withXSRFToken` is `true`, or when it is unset and the request is same-origin. `withXSRFToken: false` never sends it; a function decides per request. A header you set yourself is never overwritten.
- **`responseEncoding`** decodes text and JSON responses with any `TextDecoder` label (`'latin1'`, `'shift_jis'`, ...); default UTF-8. An unknown label rejects with `ERR_BAD_OPTION_VALUE` before any request is sent.
- **`CancelToken`** (deprecated in favour of `signal`, as in axios): `CancelToken.source()` → `{ token, cancel(message) }`, `new CancelToken(executor)`, `token.reason`, `token.throwIfRequested()`, `token.subscribe/unsubscribe`, `token.toAbortSignal()`. With both `signal` and `cancelToken`, whichever fires first cancels; cancelling also stops a retry backoff and is never counted by the breaker.

## Breaking changes since 1.0.0

- In Node the default transport is now Node `http`/`https` (it was `fetch`), so `responseType: 'stream'` returns a Node `Readable` instead of a web `ReadableStream`. Use `adapter: 'fetch'` to get 1.0.0 behaviour back.
- `response.request` / `error.request` are the adapter's request object (typed `any`), not always a `Request`.
- `responseEncoding` is now honoured (it was ignored).

## Breaking changes in 3.0.0

- `error.toJSON()` now redacts credentials, sensitive header values and the request body (see [Error diagnostics](#error-diagnostics)). The shape is unchanged; code that read a secret back out of serialized errors will now see `"[REDACTED]"`.
- `response.meta` and `error.meta` gain optional fields (`requestId`, `correlationId`, `durationMs`, …). Tests that compare `meta` with an exact `toEqual({ attempts: 1 })` need `toMatchObject`.
- Retry, breaker, error codes and error messages are unchanged.

## Migrating from axios

1. Swap the import: `import axios from 'axios'` becomes `import exios from '@indra211/exios'`. Named helpers: `isExiosError` (was `isAxiosError`), `isCancel`, `ExiosError`, `CanceledError`, `toFormData`, `mergeConfig`.
2. `CancelToken` works as in axios (and is deprecated there too); prefer `signal: controller.signal`.
3. Error codes are the axios strings (`ERR_BAD_REQUEST`, `ERR_BAD_RESPONSE`, `ERR_NETWORK`, `ECONNABORTED`, `ETIMEDOUT`, `ERR_CANCELED`, `ERR_BAD_OPTION_VALUE`, `ERR_NOT_SUPPORT`, `ERR_FR_TOO_MANY_REDIRECTS`) plus the new `ERR_CIRCUIT_OPEN`.
4. The number of attempts made is `response.meta.attempts` (and `error.meta.attempts`). A request rejected by an open circuit has `attempts: 0`.
5. `response.headers` is a plain lowercase-keyed object; `response.request` is the adapter's request object (see Adapters).
6. Node transport options (`proxy`, agents, `maxRedirects`, `socketPath`, `decompress`, ...) work on the `http` adapter. The `fetch` adapter adds `fetch` (custom implementation), `fetchOptions` (`cache`, `credentials`, `mode`, `redirect`, `referrer`, `referrerPolicy`, `integrity`, `keepalive`, `priority`) and `redirect`. `fetchOptions.credentials` is used as given; `withCredentials: true` forces `'include'`, and the default is `'same-origin'`.
7. Any object body that is not `FormData`, `Blob`, `ArrayBuffer`/typed array, `ReadableStream` or `URLSearchParams` (including class instances and `Date`) is sent as JSON, like axios. Only plain objects and arrays are converted for `multipart/form-data` or `application/x-www-form-urlencoded`.
8. If you used `axios-retry` or `opossum`, remove them: use the `retry` and `breaker` options below.

## Retry

`retry` is `false` or an options object. Defaults:

| Option                | Default                                   | Meaning                                                                                                                                                                         |
| --------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retries`             | `3`                                       | Retries after the first attempt (up to 4 attempts)                                                                                                                              |
| `methods`             | `['get','head','options','put','delete']` | Methods that may be retried (also gates retries after network errors)                                                                                                           |
| `statusCodes`         | `[408, 429, 500, 502, 503, 504]`          | Response statuses that trigger a retry                                                                                                                                          |
| `retryOnNetworkError` | `true`                                    | Retry `ERR_NETWORK` and timeouts                                                                                                                                                |
| `baseDelayMs`         | `300`                                     | Delay before the first retry                                                                                                                                                    |
| `maxDelayMs`          | `30000`                                   | Cap on any delay (including `Retry-After`)                                                                                                                                      |
| `factor`              | `2`                                       | Backoff multiplier: delay n = `min(maxDelayMs, baseDelayMs * factor^(n-1))`                                                                                                     |
| `jitter`              | `'full'`                                  | `'full'` picks `random(0, delay)`; `'none'` uses the exact delay                                                                                                                |
| `respectRetryAfter`   | `true`                                    | `Retry-After` (seconds or HTTP date) replaces the computed delay, capped at `maxDelayMs`                                                                                        |
| `maxElapsedMs`        | none                                      | Optional time budget for the retry sequence: no new attempt starts if its delay would exceed the budget (an attempt already in flight is not cut short; use `timeout` for that) |
| `shouldRetry`         | none                                      | `({ error?, response?, attempt, config }) => boolean \| Promise<boolean>`                                                                                                       |
| `onRetry`             | none                                      | `({ error?, response?, attempt, delayMs }) => void`, called before each backoff sleep                                                                                           |

`timeout` applies per attempt. Aborting `signal` cancels the whole sequence immediately, including a pending backoff sleep.

A `shouldRetry` or `onRetry` hook that throws rejects the request with that error as-is (not wrapped in an `ExiosError`), and nothing is recorded on the breaker for that request.

All numeric options are validated when a request is made: `retries`, `baseDelayMs`, `maxDelayMs` and `maxElapsedMs` must be non-negative finite numbers and `factor` must be `>= 1`; anything else rejects with `ERR_BAD_OPTION_VALUE`. An option set to `undefined` counts as not set and keeps its default.

## Circuit breaker

There is one breaker per origin (`protocol//host:port`) per instance, kept in memory. States: closed, then open after the failure threshold, then half-open after `resetTimeoutMs`; probe success closes it, probe failure re-opens it. Requests rejected while open fail immediately with `CircuitOpenError` (`code: 'ERR_CIRCUIT_OPEN'`, with `origin` and `retryAt`).

| Option                 | Default                          | Meaning                                                                                   |
| ---------------------- | -------------------------------- | ----------------------------------------------------------------------------------------- |
| `failureThreshold`     | `5`                              | Consecutive failures that open the circuit                                                |
| `windowMs`             | none                             | If set, rolling-window mode: the failure _rate_ is used and `failureThreshold` is ignored |
| `minRequests`          | `10`                             | Minimum samples in the window before the rate applies                                     |
| `failureRateThreshold` | `0.5`                            | Failure rate that opens the circuit (window mode)                                         |
| `resetTimeoutMs`       | `30000`                          | Time open before moving to half-open                                                      |
| `halfOpenMaxRequests`  | `1`                              | Concurrent probes allowed in half-open                                                    |
| `successThreshold`     | `1`                              | Probe successes needed to close                                                           |
| `isFailure`            | network error, timeout, 5xx, 429 | `({ error?, response? }) => boolean` (also settable per request)                          |
| `key`                  | origin of the final URL          | `(config) => string` (also settable per request)                                          |
| `onStateChange`        | none                             | `(key, from, to) => void`                                                                 |

Introspect with `api.breaker.state(origin)` and reset with `api.breaker.reset(origin?)`. 4xx responses other than 408/429 are not failures, and cancellations never count.

The open to half-open move is lazy: it happens when the next request arrives, so `breaker.state(origin)` keeps reporting `'open'` after `resetTimeoutMs` has passed until a request is made.

Breaker options are validated like retry options: `failureThreshold`, `resetTimeoutMs`, `minRequests` and `windowMs` must be `> 0`, `failureRateThreshold` must be in `(0, 1]`, and `halfOpenMaxRequests` and `successThreshold` must be `>= 1`. Invalid values reject with `ERR_BAD_OPTION_VALUE`; `undefined` keeps the default. Relative and protocol-relative URLs are keyed by their origin resolved against `location` in browsers.

## Observability and diagnostics

### Request and correlation IDs

Every logical request gets a `requestId`: a UUID from `crypto.randomUUID()` where that exists, otherwise a unique fallback. Retries share it. You can pass your own, and request interceptors can read or replace it. `correlationId` is yours to set, usually on an instance, to tie requests to a wider operation.

```js
const api = exios.create({
  baseURL: "https://api.example.com",
  correlationId: "checkout-7f3a",
  correlationIdHeader: "x-correlation-id", // opt-in: off by default
});
const res = await api.get("/cart");
res.meta; // { attempts, requestId, correlationId, durationMs, responseTimeMs }
```

IDs are **not** sent to the server unless you set `correlationIdHeader`. An extra header can trigger a CORS preflight in browsers. The header carries `correlationId`, or `requestId` when there is none. A header you set yourself always wins.

`durationMs` covers the whole logical request: breaker gate, every attempt and the backoff sleeps. `responseTimeMs` covers the final attempt only. Neither includes request or response interceptors. For `responseType: 'stream'`, timing stops when the headers arrive.

### Error diagnostics

Error messages and codes are unchanged from axios. Errors that reach your code carry context in `error.meta`:

```js
try {
  await api.get("/users/1");
} catch (err) {
  err.code;  // 'ERR_BAD_REQUEST', 'ERR_NETWORK', 'ECONNABORTED', 'ERR_CIRCUIT_OPEN', ...
  err.meta;  // { attempts, requestId, correlationId, method, url, durationMs }
  err.cause; // the original error (e.g. the ECONNREFUSED system error) for network failures
}
```

`isExiosError` narrows the error type. Pass your API's error body type to type `err.response.data`: `if (isExiosError<{ message: string }>(err)) err.response?.data.message`.

Every option accepts an explicit `undefined`, meaning "use the default". This also type-checks with TypeScript's `exactOptionalPropertyTypes`, so `retry: { retries: process.env.RETRIES ? Number(process.env.RETRIES) : undefined }` works.

`meta.url` is `baseURL + url` without the serialized `params`. A query string you wrote into `url` yourself is kept.

`error.toJSON()` (and so `JSON.stringify(error)`) is **log-safe**: the values of `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`, `X-Auth-Token`, `X-XSRF-Token` and `X-CSRF-Token`, `auth.password`, proxy credentials and the request body are replaced with `"[REDACTED]"`. The error object itself (`error.config`) is not modified.

### Lifecycle events

```ts
const off = api.on("retry", (e) => {
  console.log(e.requestId, `attempt ${e.attempt} failed (${e.status ?? e.error?.code}), retrying in ${e.delayMs}ms`);
});
api.once("circuitOpen", (e) => alert(`${e.key} is down`));
off();                  // unsubscribe one listener
api.off("retry");       // or remove every listener of an event
```

| Event             | When                                                                         | Payload (besides `requestId`, `correlationId`, `method`, `url`, `config`, `metadata`, `timestamp`) |
| ----------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `request`         | Once per logical request, after request interceptors, before the breaker     | none                                                                                   |
| `retry`           | Before each backoff sleep                                                    | `attempt` (the one that failed), `delayMs`, `error?`, `status?`                        |
| `timeout`         | An attempt hit `timeout` (it may be retried), or `totalTimeout` ended the request | `kind` (`'attempt'` / `'total'`), `attempt`, `timeoutMs`, `error`                     |
| `response`        | Final success, before response interceptors                                  | `response`, `status`, `attempts`, `durationMs`, `responseTimeMs`                       |
| `error`           | Final failure, cancellations excluded                                        | `error`, `code?`, `status?`, `attempts`, `durationMs`                                  |
| `canceled`        | The request was canceled (`signal` or `CancelToken`)                         | `error`, `attempts`, `durationMs`                                                      |
| `circuitOpen`     | A breaker opened                                                             | `key`, `from`, `to`, `timestamp` only                                                  |
| `circuitHalfOpen` | A breaker moved to half-open (lazily, when the next request arrives)         | same                                                                                   |
| `circuitClose`    | A breaker closed                                                             | same                                                                                   |

- Payloads are typed (`ExiosEventMap`) and are built only when the event has a listener, so unused events cost nothing.
- Listeners run synchronously. A listener that throws is reported with `console.error` and never affects the request or other listeners.
- Listeners belong to one instance. `create()` does not copy them, just as it does not copy interceptors.
- A request rejected by a request interceptor never dispatches, so it emits no events.
- `retry.onRetry` and `breaker.onStateChange` keep working as before, and run before the events.
- Events describe network requests: a cache hit or a deduplicated caller makes none, so it emits none.

## Logging

`createLoggerPlugin()` writes one structured entry per lifecycle event. It never logs bodies, credentials, sensitive headers (`Authorization`, `Cookie`, API-key and CSRF headers) or credential-like query values (`token`, `api_key`, `access_token`, signed-URL signatures, ...).

```ts
import exios, { createLoggerPlugin } from "@indra211/exios";

const api = exios.create({ baseURL: "https://api.example.com" });
api.use(createLoggerPlugin()); // console, level 'info'
// [exios] ← 200 GET https://api.example.com/users (84ms)   { event: 'response', status: 200, requestId, durationMs, ... }

api.use(createLoggerPlugin({ logger: winston, level: "debug", headers: true }));
api.use(createLoggerPlugin({ log: (level, msg, fields) => pino[level](fields, msg) })); // pino takes (fields, msg)
```

| Level | Entries |
|---|---|
| `debug` | request sent (with redacted headers if `headers: true`), cache hit / deduplicated request, canceled |
| `info` | response; circuit half-open / closed |
| `warn` | retry (attempt, reason, delay); timeout; response with a 4xx/5xx status that `validateStatus` accepted; circuit opened |
| `error` | the request finally failed (status or error code, attempts, duration) |

Options: `logger` (any object with `debug` / `info` / `warn` / `error` taking `(message, fields)`; default `console`), `log(level, message, fields)` instead of `logger`, `level` (`'debug' | 'info' | 'warn' | 'error' | 'silent'`, default `'info'`), `headers`, `metadata` (add `config.metadata` to entries), `name` (to register more than one logger). `fields` always has `event`, and for requests `requestId`, `method`, `url` (without params, credentials removed) and `correlationId` when set.

## OpenTelemetry

`@indra211/exios/otel` traces requests with OpenTelemetry. It has no dependency of its own: you pass the `@opentelemetry/api` module your app already uses (1.x), and your SDK setup (exporters, sampling, propagators) applies.

```ts
import * as otel from "@opentelemetry/api";
import exios from "@indra211/exios";
import { createOtelPlugin } from "@indra211/exios/otel";

const api = exios.create({ baseURL: "https://api.example.com" });
api.use(createOtelPlugin({ api: otel })); // register it first, so it wraps the other plugins
```

- **Spans:** one `CLIENT` span per logical request, a child of the active span, named after the method (`GET`) as the HTTP semantic conventions prescribe. Attributes: `http.request.method`, `url.full` (credentials and credential-like query values redacted), `server.address`, `server.port`, `url.scheme`, `http.response.status_code`, `error.type`, `http.request.resend_count`, plus `exios.request_id`, `exios.attempts`, `exios.cached`, `exios.deduped`. Each retry is an `exios.retry` span event (attempt, delay, error or status).
- **Status:** `ERROR` for failed requests and for 4xx/5xx responses (`error.type` is the status code, or the exios code such as `ERR_NETWORK` / `ECONNABORTED` when there was no response); the exception is recorded. A cancellation ends the span with `error.type: 'ERR_CANCELED'` and no error status.
- **Propagation:** the registered propagator (W3C `traceparent` by default) injects headers into requests: every request on servers; **same-origin only in browsers**, because a new header on a cross-origin request triggers a CORS preflight the server must allow. Set `propagate: true | false | RegExp | (url) => boolean` to choose. A header you set yourself wins.
- **Metrics:** the `http.client.request.duration` histogram (seconds) with method, server, scheme, status and `error.type` attributes, when your API has a meter provider (`metrics: false` turns it off).
- Options: `spanName(config)` (e.g. a route template from `config.metadata`), `attributes(config)` for extra span attributes, `name` / `version` of the tracer and meter, `pluginName`.
- Tracing never breaks a request: a failing tracer or exporter is reported with `console.error` and the request goes on.
- Use it instead of, not together with, Node's HTTP auto-instrumentation for the same requests, or you get two client spans per request.

## Request management

All of these are **off by default**. Turning them on never changes retry or breaker behaviour.

### Total timeout

`timeout` limits each attempt. `totalTimeout` limits the whole request: every attempt, retry and backoff sleep.

```js
api.get("/report", { timeout: 2000, totalTimeout: 10000 });
// at most 10 s in total, however many retries are left
```

When it fires, the request rejects with `code: 'ECONNABORTED'` (`'ETIMEDOUT'` with `transitional.clarifyTimeoutError`) and the message `total timeout of 10000ms exceeded`. The `timeout` event fires with `kind: 'total'`. Like a cancellation, it does **not** count as a circuit breaker failure. Your own `signal` / `CancelToken` still produce a `CanceledError`. For `responseType: 'stream'` the limit ends when the headers arrive.

### Request metadata

`metadata` is free-form data that travels with a request. It is readable in interceptors, adapters and every event (`event.metadata`), and it is never sent to the server. Instance and request metadata are merged.

```js
const api = exios.create({ metadata: { feature: "checkout" } });
api.on("error", (e) => report(e.metadata?.feature, e.code));
api.get("/cart", { metadata: { step: "load" } }); // metadata: { feature: "checkout", step: "load" }
```

### Request deduplication

With `dedupe: true`, identical requests made while one is already in flight share a single network request.

```js
const api = exios.create({ baseURL: "https://api.example.com", dedupe: true });
const [a, b] = await Promise.all([api.get("/me"), api.get("/me")]); // one network request
b.meta.deduped; // true
```

- **What counts as identical:** same method, URL, params, headers, `auth` and `responseType`, and the same request policy: `timeout`, `totalTimeout`, `validateStatus`, `transformResponse`, `responseEncoding`, `retry`, `breaker`, `adapter` and size limits. The shared request runs with one caller's settings, so callers with different settings never share it. Functions match by identity: the instance's shared defaults match; an inline arrow function written per call does not. Requests with different `Authorization` headers are never shared.
- **Methods:** only `GET` and `HEAD` are deduplicated, unless you list others in `dedupe: { methods: [...] }`. Requests with a body, and `responseType: 'stream'`, are never shared.
- **Cancellation:** each caller keeps its own `signal` / `CancelToken`. A caller that aborts is rejected at once, and the others still get the response. The network request is aborted only when **every** caller has aborted.
- **Separate results:** every caller gets its own response object, with its own `requestId` and a cloned copy of `data`, and runs its own response interceptors. Errors are passed to every caller. When `data` can't be copied exactly (class instances, functions), callers share the same object: treat it as read-only.
- **Custom key:** `dedupe: { key: (config) => string | undefined }`. Return `undefined` to skip deduplication for a request.
- **Events:** lifecycle events and request interceptors see the first caller's request. `onDownloadProgress` / `onUploadProgress` fire only for that caller.

### Response caching

```js
const api = exios.create({
  baseURL: "https://api.example.com",
  cache: { ttl: 30_000 }, // or cache: true (ttl 60 s)
});
await api.get("/products"); // network
const res = await api.get("/products"); // from memory
res.meta.cached; // true
```

| Option                | Default                      | Meaning                                                                                   |
| --------------------- | ---------------------------- | ----------------------------------------------------------------------------------------- |
| `ttl`                 | `60000`                      | Time to live in ms                                                                        |
| `methods`             | `['get', 'head']`            | Methods whose responses may be cached                                                     |
| `respectCacheControl` | `true`                       | Honour `no-store`, `no-cache` and `max-age` on requests and responses                     |
| `key`                 | method + URL + params + headers hash | `(config) => string \| undefined`; `undefined` skips the cache for that request |
| `provider`            | built-in memory LRU (100 entries) | Any object with `get` / `set` / `delete` / `clear` (sync or async), plus optional `keys` |

- **What is stored:** only 2xx responses. Errors, request bodies and streams are never cached. Neither is data that `structuredClone` can't copy exactly: class instances (for example from a custom `transformResponse`), functions, or Node `Buffer`s anywhere in the data. Plain objects, arrays, `Date`, `Map`, `Set`, `RegExp`, typed arrays, `ArrayBuffer` and `Blob` are fine.
- **Transforms:** the key includes `transformResponse` and `responseEncoding`, so differently transformed data is never mixed. An inline `transformResponse` written per call gets a new key each time, so it never hits the cache: define it once and reuse it.
- **Isolated data:** every response read from the cache gets its own copy of `data`, so changing it can't affect the cache or other callers.
- **Credentials:** the key includes a hash of the request headers and `auth`, so requests made with different credentials never share an entry. Secrets never appear in the key text. Headers that never change a response are left out of the hash: the correlation-ID header, `Cache-Control` / `Pragma`, and trace-context headers (`traceparent`, `tracestate`, `baggage`, B3, `uber-trace-id`, `sentry-trace`), so tracing does not defeat the cache or deduplication.
- **Cache-Control:** a response with `no-store` or `no-cache` is not stored, and `max-age` shortens the `ttl`. A request sent with `Cache-Control: no-cache` skips the read and refreshes the entry; `no-store` skips both the read and the write.
- **Per request:** `cache: false` bypasses the cache; `cache: { ttl: 5000 }` overrides the ttl.
- **Failures:** a cache provider that throws never fails the request. The error is reported with `console.error`, and the request goes to the network.
- **Instances:** each instance (including each `create()` child) has its own memory cache, unless you pass a `provider`.

Managing the cache:

```js
await api.cache.invalidate("/products"); // /products, /products?page=2, /products/42 (not /products-old)
await api.cache.invalidate(/\/users\//); // RegExp tested against keys
await api.cache.invalidate((key) => key.startsWith("GET")); // predicate; resolves with the number removed
await api.cache.delete(api.cache.key({ url: "/products" })); // one entry
await api.cache.clear();
```

A custom provider, for example backed by `localStorage` or Redis:

```js
import { MemoryCache } from "@indra211/exios";

const api = exios.create({ cache: { provider: new MemoryCache({ maxEntries: 500 }) } });
// or: { get(key), set(key, entry), delete(key), clear(), keys?() }; entries are plain objects
// { status, statusText, headers, data, storedAt, expiresAt }
```

`invalidate()` needs a provider with `keys()`; without one it rejects with `ERR_NOT_SUPPORT`.

## Plugins

A plugin bundles behaviour you want on an instance (auth, logging, response unwrapping, fallbacks) behind one name. Every hook is optional.

```ts
import exios, { type ExiosPlugin } from "@indra211/exios";

const auth: ExiosPlugin = {
  name: "auth",
  async beforeRequest(config) {
    config.headers.authorization = `Bearer ${await getToken()}`;
  },
};

const unwrap: ExiosPlugin = {
  name: "unwrap",
  afterResponse: (response) => ({ ...response, data: response.data.data }), // { data: ... } envelopes
};

const offline: ExiosPlugin = {
  name: "offline-fallback",
  onError: (error, config) =>
    config.method === "get" && exios.isExiosError(error) && error.code === "ERR_NETWORK"
      ? { data: readFromDisk(config.url), status: 200, statusText: "OK", headers: {}, config, request: null, meta: { attempts: 0 } }
      : undefined, // undefined: keep failing
};

const metrics: ExiosPlugin = {
  name: "metrics",
  setup: (instance) => instance.on("response", (e) => histogram.record(e.durationMs)), // returns the teardown
};

const api = exios.create({ baseURL: "https://api.example.com" });
const ejectAuth = api.use(auth);
api.use(unwrap);
api.use(offline);
api.use(metrics);

api.eject("metrics"); // by name (or by object); runs the teardown setup returned
ejectAuth();          // or call the function use() returned
```

| Hook | When | Return |
|---|---|---|
| `setup(instance)` | once, in `use()` | optionally a teardown function, called by `eject()` |
| `beforeRequest(config)` | after the request interceptors | a new config, or nothing (edit it in place) |
| `afterResponse(response, config)` | after a successful request | a new response, or nothing |
| `onError(error, config)` | after a failed request (not for cancellations) | a response to recover, or nothing to keep failing |
| `onCancel(error, config)` | the request was canceled | nothing (a notification; the cancellation propagates) |

- **Order:** request interceptors → `beforeRequest` of each plugin in registration order → cache / dedupe / network (retry, breaker) → `afterResponse` / `onError` in reverse order → response interceptors. Plugins nest like layers, so the first plugin registered sees the final result last. An error thrown by a plugin hook goes to the `onError` of the plugins registered before it.
- Hooks run once per logical request (not per retry attempt). Cache hits and deduplicated requests go through `afterResponse` too.
- Hooks may be async. Names must be unique per instance; `use()` with a duplicate name, a missing name or a non-function hook throws `ERR_BAD_OPTION_VALUE`.
- Plugins belong to one instance and are **not** inherited by `create()` (like interceptors and event listeners). A request keeps the plugins it started with, even if one is ejected meanwhile.

## Testing with the mock adapter

`@indra211/exios/testing` replaces the network for unit tests. Only the transport is fake: transforms, `validateStatus`, retry, the circuit breaker, cache, dedupe, interceptors, plugins and events all run for real, so tests see what production code sees.

```ts
import exios from "@indra211/exios";
import { createMockAdapter } from "@indra211/exios/testing";

const api = exios.create({ baseURL: "https://api.example.com" });
const mock = createMockAdapter(api); // becomes api's adapter; mock.restore() undoes it

mock.onGet("/users/1").reply(200, { id: 1, name: "Ada" });
mock.onGet("/users", { params: { page: 2 } }).reply(200, []);
mock.onPost("/users", { data: { name: "Bob" } }).replyOnce(201, { id: 2 });
mock.onGet(/\/orders\/\d+/).reply(async (config) => [200, { url: config.url }, { "x-request": "1" }]);
mock.onGet("/flaky").networkErrorOnce().onGet("/flaky").reply(200, "ok"); // retry sees a real ERR_NETWORK
mock.onGet("/slow").delay(5000).reply(200);  // with timeout: 1000 → ECONNABORTED after 1 s
mock.onGet("/down").timeout();               // fails at once with the timeout error
mock.onAny("/health").reply(204);

await api.get("/users/1");
expect(mock.history.get[0].url).toBe("https://api.example.com/users/1");
expect(mock.history.post[0].data).toEqual({ name: "Bob" }); // also .headers, .body (as sent), .config

mock.reset(); // handlers and history (or resetHandlers() / resetHistory())
```

- **Matching:** handlers are tried in the order they were added; the first match answers. A string URL matches the request's `url`, the full URL (with `baseURL`) or, when the string has no `?`, either one without its query. A `RegExp` or a function is tested against the same. Options: `params` (deep-equal; `1` matches `"1"`), `headers` (each listed one, case-insensitive name), `data` (deep-equal to the body, or a predicate), `match(config)`.
- **Replies:** `reply(status, data?, headers?)` or `reply(config => [status, data, headers])` (may be async). Plain objects and arrays are sent as JSON text, so each request gets its own copy and `transformResponse` parses it as it would a server's. `responseType: 'arraybuffer' | 'blob'` gets bytes. Every method has a `…Once` variant.
- **Errors look real:** `networkError()` rejects with `ERR_NETWORK`, `timeout()` with `ECONNABORTED` (`ETIMEDOUT` with `transitional.clarifyTimeoutError`) and the axios message; an abort rejects with `CanceledError`. They are the application's own `ExiosError` classes, so `instanceof` and retry/breaker rules work.
- **No match:** rejects with `ERR_MOCK_NO_MATCH` and a message naming the method and URL. `createMockAdapter(api, { onNoMatch: '404' })` answers 404 instead. `{ delay: ms }` delays every reply.
- Without an instance, `createMockAdapter()` returns a mock whose `mock.adapter` you pass yourself: `exios.create({ adapter: mock.adapter })`.
- Works in Node and browsers, ESM and CommonJS (`require('@indra211/exios/testing')`). It is a separate entry point, so it never ends up in your production bundle.

## Writing a custom adapter

An adapter is a function `(config: InternalConfig) => Promise<ExiosResponse>` (or a plain response), passed as `adapter` (alone or in a list with named adapters). The built-in adapters follow this contract; custom ones should too, so retry, the breaker and error handling treat them the same:

- **Request:** build the URL from `baseURL`, `url`, `params` and `paramsSerializer`; send `config.headers` (already flattened, lower-case names). `config.data` is the value the caller passed: run `config.transformRequest` on it if you want the default JSON / form encoding.
- **Response:** resolve with `{ data, status, statusText, headers, config, request }` for **every** HTTP status, including 4xx/5xx: `validateStatus` is applied after the adapter (and decides retries). Run `transformResponse` yourself if you want its parsing; `meta` and a missing `config` are filled in for you.
- **Errors:** reject with an `ExiosError` using the shared codes: `ERR_NETWORK` ("Network Error") when no response arrived, `ECONNABORTED` / `ETIMEDOUT` ("timeout of Nms exceeded") when `timeout` expired, `CanceledError` when `config.signal` aborted, `ERR_BAD_RESPONSE` when `maxContentLength` was exceeded. Retry retries `ERR_NETWORK`, `ECONNABORTED` and `ETIMEDOUT` (and the configured statuses); any other error is not retried.
- **Cancellation:** honour `config.signal` (CancelToken is already turned into it).

## Behavior rules

These are deliberate and tested.

1. **Per-request `breaker` config.** Thresholds (`failureThreshold`, window settings, `resetTimeoutMs`, `halfOpenMaxRequests`, `successThreshold`, `onStateChange`) are per instance only. Per request you may set only `breaker: false` (skip the gate and report nothing), `breaker.key` and `breaker.isFailure`. A breaker reads the instance config when it is first created for a key; changing `defaults.breaker` later affects new keys only, and `api.breaker.reset()` discards existing breakers so they pick up the new config.
2. **`create()` inherits resilience.** Instances from `create()` get retry and breaker enabled with the default settings. Pass `retry: false` / `breaker: false` to opt out.
3. **`validateStatus` does not affect resilience.** Retry and breaker judge the raw attempt outcome (network error/timeout, or the HTTP status). A 503 accepted by a custom `validateStatus` is still retried and still counts as a breaker failure, unless `shouldRetry` / `isFailure` say otherwise. `validateStatus` only decides whether the final result resolves or rejects.
4. **Half-open probes get no retries.** A request admitted as a half-open probe makes exactly one attempt; its outcome closes or re-opens the circuit immediately.
5. **Node floor is 20.** `engines.node` is `>=20`. The full test suite needs Node 22+ (Vitest), so Node 20 is covered by a smoke test against the built package, not the full suite.
6. **`shouldRetry` scope.** It replaces the `methods`, `statusCodes` and `retryOnNetworkError` checks, so an explicit hook can retry a POST. It can never override the never-retry list (canceled, circuit open, bad option, one-shot stream body); `retries` and `maxElapsedMs` still cap.
7. **Rolling-window mode.** When `windowMs` is set, `failureThreshold` is ignored. Closing from half-open clears the window / consecutive counter.
8. **Network errors and `methods`.** The `methods` filter gates every retry, including after network errors: a POST that failed at the network level may have reached the server, so it is not retried by default.

Also:

- **Breaker outside retry.** The breaker sees one outcome per logical request, not one per attempt. Between attempts it is re-checked; if other requests opened it, the loop stops with `CircuitOpenError`.
- **2xx responses are never retried**, even if `shouldRetry` returns true.
- **Throwing request interceptors.** A synchronous request interceptor that throws routes to the next interceptor's `onRejected` (this differs from axios).
- **Hung half-open probes.** A half-open probe that hangs longer than `resetTimeoutMs` counts as a failure.
- **Never retried:** cancellations, `ERR_CIRCUIT_OPEN`, `ERR_BAD_OPTION_VALUE`, `ERR_NOT_SUPPORT`, `ERR_FR_TOO_MANY_REDIRECTS`, and requests whose body is a one-shot stream (web `ReadableStream` or Node `Readable`).

## Not supported

- `data:` URLs on the `http` adapter (axios decodes them; exios rejects them).
- `maxRate` (bandwidth limits), `lookup` / `family` DNS options, HTTP/2 on the `http` adapter.
- `redirect: 'manual' | 'error'` and `fetchOptions` on the `xhr` adapter (browsers' XHR always follows redirects); use `adapter: 'fetch'` when you need them.
- Distributed or persisted breaker state.

## Development: browser tests

| Script | Browsers |
| --- | --- |
| `npm run test:browser` | Chromium, WebKit (Playwright engines, headless) |
| `npm run test:browser:all` | Chromium, Firefox, WebKit (used in CI) |
| `npm run test:browser:edge` | the real Microsoft Edge app installed on your machine |
| `npm run test:browser:safari` | the real Safari app: **experimental, not working yet** (see below) |
| `npm run test:browser:mac` | Chromium, WebKit, Firefox and real Edge |

Real Safari is driven by macOS's built-in `safaridriver`. It does not work yet: Safari opens, but the test page never connects back to Vitest. WebKit (Safari's engine) is covered by the other scripts. One-time setup if you want to work on it:

1. In Safari: Settings > Advanced > tick "Show features for web developers".
2. Settings > Developer > tick "Allow remote automation".
3. In a terminal: `safaridriver --enable` (asks for your password).

## Issues and contributions

Found a bug or want a feature? [Open an issue](https://github.com/Indra211/exios/issues) with the exios version, your runtime (Node, browser, Deno, ...) and a small example. Pull requests are welcome: fork [the repository](https://github.com/Indra211/exios), make your change on a branch, and open a pull request against `main`.

## Author

Questions, bugs or ideas: [work.indrasena@outlook.com](mailto:work.indrasena@outlook.com)

## License

MIT
