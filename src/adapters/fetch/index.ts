import { buildFullPath, buildURL } from "../../core/buildURL";
import { headersToObject } from "../../core/headers";
import { runTransforms } from "../../core/transforms";
import { CanceledError, ExiosError } from "../../errors/ExiosError";
import type { ExiosResponse, InternalConfig, ProgressEvent } from "../../types";
import { cancelBody, linkStream } from "./linkStream";
import { readBody } from "./readBody";
import { attemptSignal } from "../signals";

function bodyLength(body: unknown): number | undefined {
  if (typeof body === "string")
    return new TextEncoder().encode(body).byteLength;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  return undefined;
}

function basicAuth(auth: { username: string; password: string }): string {
  const bytes = new TextEncoder().encode(`${auth.username}:${auth.password}`);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

export async function fetchAdapter(
  config: InternalConfig,
): Promise<ExiosResponse> {
  const url = buildURL(
    buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls),
    config.params,
    config.paramsSerializer,
  );

  // Copy so repeated attempts of the same config produce identical requests.
  const headers: Record<string, string> = { ...config.headers };
  if (config.auth) headers.authorization = basicAuth(config.auth);

  const hasBody = config.method !== "get" && config.method !== "head";
  const body = hasBody
    ? runTransforms(config.transformRequest, config, config.data, headers)
    : undefined;

  const maxBody = config.maxBodyLength ?? -1;
  if (maxBody > -1) {
    const len = bodyLength(body);
    if (len !== undefined && len > maxBody) {
      throw new ExiosError(
        `Request body larger than maxBodyLength limit`,
        ExiosError.ERR_BAD_REQUEST,
        config,
      );
    }
  }

  const sig = attemptSignal(config.signal, config.timeout ?? 0);
  try {
    const init: RequestInit & { duplex?: "half" } = {
      ...config.fetchOptions,
      method: config.method.toUpperCase(),
      headers,
      body: body as BodyInit | null | undefined,
      credentials: config.withCredentials
        ? "include"
        : (config.fetchOptions?.credentials ?? "same-origin"),
      signal: sig.signal,
    };
    if (config.redirect) init.redirect = config.redirect;
    if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream)
      init.duplex = "half";

    let request: Request;
    try {
      request = new Request(url, init);
    } catch (err) {
      const e = new ExiosError(
        err instanceof Error ? err.message : String(err),
        ExiosError.ERR_BAD_REQUEST,
        config,
      );
      e.cause = err;
      throw e;
    }

    if (config.signal?.aborted)
      throw new CanceledError("canceled", config, request);

    let userError: { err: unknown } | undefined;
    const progress = config.onDownloadProgress
      ? (ev: ProgressEvent) => {
          try {
            config.onDownloadProgress!(ev);
          } catch (err) {
            userError = { err };
            throw err;
          }
        }
      : undefined;

    let res: Response;
    let data: unknown;
    try {
      res = await (config.fetch ?? globalThis.fetch)(request);
      data = await readBody(res, config, progress);
    } catch (err) {
      if (userError && userError.err === err) throw err;
      if (isExios(err)) {
        err.request ??= request;
        throw err;
      }
      if (config.signal?.aborted)
        throw new CanceledError("canceled", config, request);
      if (sig.timedOut()) {
        const code = config.transitional?.clarifyTimeoutError
          ? ExiosError.ETIMEDOUT
          : ExiosError.ECONNABORTED;
        throw new ExiosError(
          config.timeoutErrorMessage ??
            `timeout of ${config.timeout}ms exceeded`,
          code,
          config,
          request,
        );
      }
      const netErr = new ExiosError(
        "Network Error",
        ExiosError.ERR_NETWORK,
        config,
        request,
      );
      netErr.cause = err;
      throw netErr;
    }
    // Streams outlive this function: keep the user's signal linked until the stream ends.
    if (
      config.responseType === "stream" &&
      typeof ReadableStream !== "undefined" &&
      data instanceof ReadableStream
    ) {
      data = linkStream(
        data,
        config.signal,
        () => new CanceledError("canceled", config, request),
      );
    }

    const resHeaders = headersToObject(res.headers);
    const response: ExiosResponse = {
      data,
      status: res.status,
      statusText: res.statusText,
      headers: resHeaders,
      config,
      request,
      meta: { attempts: 0 },
    };
    try {
      response.data = runTransforms(
        config.transformResponse,
        config,
        data,
        resHeaders as Record<string, string>,
        res.status,
      );
    } catch (err) {
      cancelBody(data);
      if (isExios(err)) {
        err.request ??= request;
        err.response ??= response;
        err.status ??= response.status;
      }
      throw err;
    }
    return response;
  } finally {
    sig.cleanup();
  }
}

function isExios(e: unknown): e is ExiosError {
  return e instanceof ExiosError;
}
