# exios

An axios-compatible HTTP client built on native `fetch`, with **exponential-backoff retry** and a **circuit breaker** built in. Zero runtime dependencies, fully typed, ESM + CJS, runs in Node >= 20 and modern browsers (and Deno/Bun, since it only uses web-standard APIs).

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

## Migrating from axios

1. Swap the import: `import axios from 'axios'` becomes `import exios from '@indra211/exios'`. Named helpers: `isExiosError` (was `isAxiosError`), `isCancel`, `ExiosError`, `CanceledError`, `toFormData`, `mergeConfig`.
2. Replace `CancelToken` with `AbortSignal`: pass `signal: controller.signal`. `CancelToken` is not implemented.
3. Error codes are the axios strings (`ERR_BAD_REQUEST`, `ERR_BAD_RESPONSE`, `ERR_NETWORK`, `ECONNABORTED`, `ETIMEDOUT`, `ERR_CANCELED`, `ERR_BAD_OPTION_VALUE`) plus the new `ERR_CIRCUIT_OPEN`.
4. The number of attempts made is `response.meta.attempts` (and `error.meta.attempts`). A request rejected by an open circuit has `attempts: 0`.
5. `response.headers` is a plain lowercase-keyed object; `response.request` is the `Request` that was sent.
6. Fetch-specific options replace Node transport options: `fetch` (custom implementation), `fetchOptions` (`cache`, `credentials`, `mode`, `redirect`, `referrer`, `referrerPolicy`, `integrity`, `keepalive`, `priority`) and `redirect`. `fetchOptions.credentials` is used as given; `withCredentials: true` forces `'include'`, and the default is `'same-origin'`.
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
- **Never retried:** cancellations, `ERR_CIRCUIT_OPEN`, `ERR_BAD_OPTION_VALUE`, and requests whose body is a one-shot `ReadableStream`.

## Not supported

- **Upload progress** (`onUploadProgress`): `fetch` cannot report it. Download progress (`onDownloadProgress`) is supported.
- **Node transport options:** `httpAgent`, `httpsAgent`, `proxy`, `socketPath`, `maxRedirects`, `decompress`, `insecureHTTPParser`. Use `redirect: 'follow' | 'manual' | 'error'` instead.
- **Node streams:** `responseType: 'stream'` returns a web `ReadableStream`, not a Node `Readable`. Aborting `signal` after the response resolved still stops the stream (reads reject with `CanceledError`); `timeout` covers only getting the response, not reading the stream. A stream body from an attempt that is retried is cancelled.
- **`responseEncoding`:** ignored; text responses are always decoded as UTF-8.
- **XSRF** cookie/header handling.
- **Adapters:** there is a single transport, `fetch`. Inject a custom implementation with the `fetch` option.
- **`CancelToken`:** use `AbortSignal`.
- **Distributed or persisted breaker state.**

## License

MIT
