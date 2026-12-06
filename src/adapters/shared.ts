// Pieces every adapter shares, so xhr / http / fetch build identical requests and responses.
import { buildFullPath, buildURL } from "../core/buildURL";
import { base64, hasTextDecoder, isUtf8Label, utf8Decode, utf8Encode, utf8Length } from "../core/utf8";
import { runTransforms } from "../core/transforms";
import { CanceledError, ExiosError } from "../errors/ExiosError";
import type { ExiosResponse, InternalConfig, ProgressEvent } from "../types";

export interface PreparedRequest {
  url: string;
  /** Upper-case HTTP method. */
  method: string;
  /** Lower-case keys; a fresh copy per attempt. */
  headers: Record<string, string>;
  body: BodyInit | undefined;
  /** False for one-shot bodies (streams): they cannot be resent on a retry or redirect. */
  replayable: boolean;
  /** Byte length when it is known without consuming the body. */
  length?: number;
}

function basicAuth(auth: { username: string; password: string }): string {
  return `Basic ${base64(utf8Encode(`${auth.username}:${auth.password}`))}`;
}

export function bodyLength(body: unknown): number | undefined {
  if (typeof body === "string") return utf8Length(body);
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams)
    return utf8Length(body.toString());
  return undefined;
}

export const isWebStream = (v: unknown): v is ReadableStream =>
  typeof ReadableStream !== "undefined" && v instanceof ReadableStream;

function isSameOrigin(url: string): boolean {
  const loc = (globalThis as { location?: { href: string; origin: string } }).location;
  if (!loc) return false;
  try {
    return new URL(url, loc.href).origin === loc.origin;
  } catch {
    return false;
  }
}

function readCookie(name: string): string | undefined {
  const doc = (globalThis as { document?: { cookie?: string } }).document;
  const cookie = doc?.cookie;
  if (!cookie) return undefined;
  for (const part of cookie.split(";")) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      return part.slice(i + 1).trim();
    }
  }
  return undefined;
}

/**
 * XSRF header, axios ≥ 1.6 semantics (browsers only): sent when `withXSRFToken` is true, or when it
 * is undefined and the request is same-origin. A header the caller already set wins.
 */
export function applyXsrf(
  config: InternalConfig,
  url: string,
  headers: Record<string, string>,
): void {
  if (!(globalThis as { document?: unknown }).document) return;
  const opt = config.withXSRFToken;
  const decision = typeof opt === "function" ? opt(config) : opt;
  if (decision === false) return;
  if (decision !== true && !isSameOrigin(url)) return;
  const name = config.xsrfHeaderName?.toLowerCase();
  if (!name || !config.xsrfCookieName || name in headers) return;
  const value = readCookie(config.xsrfCookieName);
  if (value !== undefined) headers[name] = value;
}

/** URL + params, auth, XSRF, transformRequest and the maxBodyLength check. */
export function prepareRequest(config: InternalConfig): PreparedRequest {
  const url = buildURL(
    buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls),
    config.params,
    config.paramsSerializer,
  );
  // Copy so repeated attempts of the same config produce identical requests.
  const headers: Record<string, string> = { ...config.headers };
  if (config.auth) headers.authorization = basicAuth(config.auth);
  applyXsrf(config, url, headers);

  const hasBody = config.method !== "get" && config.method !== "head";
  const body: BodyInit | undefined = hasBody
    ? runTransforms(config.transformRequest, config, config.data, headers)
    : undefined;
  const length = bodyLength(body);

  const maxBody = config.maxBodyLength ?? -1;
  if (maxBody > -1 && length !== undefined && length > maxBody) {
    throw new ExiosError(
      `Request body larger than maxBodyLength limit`,
      ExiosError.ERR_BAD_REQUEST,
      config,
    );
  }
  return {
    url,
    method: config.method.toUpperCase(),
    headers,
    body,
    replayable: !isOneShotBody(body),
    length,
  };
}

/** Decode response bytes with `responseEncoding` (default UTF-8). */
export function decodeText(bytes: Uint8Array, config: InternalConfig): string {
  // Without TextDecoder (some React Native versions) only UTF-8 is decoded, by a built-in fallback.
  if (!hasTextDecoder()) return utf8Decode(bytes);
  return new TextDecoder(config.responseEncoding ?? "utf-8").decode(bytes);
}

/**
 * True when a text response can be read as text by the platform (XHR `responseType: 'text'`, fetch
 * `res.text()`) instead of as bytes: used where TextDecoder is missing, since those decode UTF-8 natively.
 */
export function readAsPlatformText(config: InternalConfig): boolean {
  return !hasTextDecoder() && isUtf8Label(config.responseEncoding);
}

/** Throws ERR_BAD_OPTION_VALUE for an encoding label TextDecoder does not know. */
export function assertEncoding(config: InternalConfig): void {
  const enc = config.responseEncoding;
  if (enc === undefined) return;
  try {
    if (hasTextDecoder()) new TextDecoder(enc);
    else if (!isUtf8Label(enc)) throw new RangeError(enc); // the fallback decoder knows UTF-8 only
  } catch {
    throw new ExiosError(
      `Unsupported responseEncoding: ${enc}`,
      ExiosError.ERR_BAD_OPTION_VALUE,
      config,
    );
  }
}

/** Run transformResponse and build the response; errors carry request/response context. */
export function finishResponse(
  config: InternalConfig,
  raw: {
    status: number;
    statusText: string;
    headers: Record<string, string | string[]>;
    data: unknown;
    request: any;
  },
): ExiosResponse {
  const response: ExiosResponse = {
    data: raw.data,
    status: raw.status,
    statusText: raw.statusText,
    headers: raw.headers,
    config,
    request: raw.request,
    meta: { attempts: 0 },
  };
  try {
    response.data = runTransforms(
      config.transformResponse,
      config,
      raw.data,
      raw.headers as Record<string, string>,
      raw.status,
    );
  } catch (err) {
    cancelBody(raw.data);
    if (err instanceof ExiosError) {
      err.request ??= raw.request;
      err.response ??= response;
      err.status ??= response.status;
    }
    throw err;
  }
  return response;
}

/** Progress reporting with the axios event shape; `done()` never repeats the last event. */
export function createProgress(
  cb: ((e: ProgressEvent) => void) | undefined,
  kind: "upload" | "download",
  total?: number,
): { add(n: number, event?: unknown): void; done(): void } {
  let loaded = 0;
  let reported = -1;
  const start = Date.now();
  const emit = (bytes: number, event?: unknown) => {
    if (!cb) return;
    const elapsed = (Date.now() - start) / 1000;
    const rate = elapsed > 0 ? loaded / elapsed : undefined;
    const e: ProgressEvent = {
      loaded,
      total,
      progress: total ? loaded / total : undefined,
      bytes,
      rate,
      estimated: rate && total ? (total - loaded) / rate : undefined,
    };
    if (kind === "upload") e.upload = true;
    else e.download = true;
    if (event !== undefined) (e as { event?: unknown }).event = event;
    reported = loaded;
    cb(e);
  };
  return {
    add(n, event) {
      loaded += n;
      emit(n, event);
    },
    done() {
      if (reported !== loaded) emit(0);
    },
  };
}

const isNodeStream = (v: unknown): v is { destroy(): void } =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { pipe?: unknown }).pipe === "function" &&
  typeof (v as { destroy?: unknown }).destroy === "function";

/** Cancel a response body nobody will read (e.g. a discarded attempt before a retry). Never throws. */
export function cancelBody(data: unknown): void {
  try {
    if (isWebStream(data)) {
      if (!data.locked) data.cancel().catch(() => {});
    } else if (isNodeStream(data)) data.destroy();
  } catch {
    // already closed
  }
}

/** The error for a user abort: the signal's own CanceledError reason (CancelToken message) or a generic one. */
export function abortError(
  signal: AbortSignal | undefined,
  config?: InternalConfig,
  request?: any,
): CanceledError {
  const r = signal?.reason;
  if (r instanceof CanceledError) {
    r.config ??= config;
    r.request ??= request;
    return r;
  }
  return new CanceledError("canceled", config, request);
}

/** One-shot bodies (web ReadableStream, Node Readable): cannot be resent on a retry or redirect. */
export function isOneShotBody(body: unknown): boolean {
  return isWebStream(body) || isNodeStream(body);
}

/**
 * Run `fn` once a response body stream is finished (ended, errored, cancelled or destroyed).
 * Web streams are wrapped (the returned stream must be used); Node streams are returned as-is.
 */
export function whenBodyDone<T>(data: T, fn: () => void): T {
  let called = false;
  const once = () => {
    if (!called) {
      called = true;
      fn();
    }
  };
  if (isNodeStream(data)) {
    (data as unknown as { once(e: string, f: () => void): void }).once("close", once);
    return data;
  }
  if (!isWebStream(data)) {
    once();
    return data;
  }
  const reader = (data as ReadableStream).getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const r = await reader.read();
        if (r.done) {
          once();
          controller.close();
        } else controller.enqueue(r.value);
      } catch (err) {
        once();
        controller.error(err);
      }
    },
    cancel(reason) {
      once();
      return reader.cancel(reason);
    },
  }) as T;
}
