import { headersToObject } from "../../core/headers";
import { CanceledError, ExiosError } from "../../errors/ExiosError";
import type { ExiosResponse, InternalConfig, ProgressEvent } from "../../types";
import { finishResponse, prepareRequest } from "../shared";
import { linkStream } from "./linkStream";
import { readBody } from "./readBody";
import { attemptSignal } from "../signals";

export async function fetchAdapter(
  config: InternalConfig,
): Promise<ExiosResponse> {
  const { url, headers, body } = prepareRequest(config);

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

    return finishResponse(config, {
      status: res.status,
      statusText: res.statusText,
      headers: headersToObject(res.headers),
      data,
      request,
    });
  } finally {
    sig.cleanup();
  }
}

function isExios(e: unknown): e is ExiosError {
  return e instanceof ExiosError;
}
