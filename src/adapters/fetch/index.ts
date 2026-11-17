import { headersToObject } from "../../core/headers";
import { ExiosError } from "../../errors/ExiosError";
import type { ExiosResponse, InternalConfig, ProgressEvent } from "../../types";
import {
  abortError,
  createProgress,
  finishResponse,
  isWebStream,
  prepareRequest,
} from "../shared";
import { bodyBytes, countingStream, supportsRequestStreams } from "./uploadStream";
import { linkStream } from "./linkStream";
import { readBody } from "./readBody";
import { attemptSignal } from "../signals";

export async function fetchAdapter(
  config: InternalConfig,
): Promise<ExiosResponse> {
  const { url, headers, body, length } = prepareRequest(config);

  // A throwing progress callback must surface as-is, not as a network error.
  let userError: { err: unknown } | undefined;
  const guard = (cb?: (e: ProgressEvent) => void) =>
    cb &&
    ((ev: ProgressEvent) => {
      try {
        cb(ev);
      } catch (err) {
        userError ??= { err };
        throw err;
      }
    });

  // Upload progress: stream the body in counted chunks where fetch can stream request bodies;
  // otherwise send it whole and report one final event once the response headers arrive.
  let sendBody: BodyInit | undefined = body;
  let uploadDone: (() => void) | undefined;
  if (config.onUploadProgress && body !== undefined) {
    const streaming = supportsRequestStreams();
    if (isWebStream(body)) {
      const progress = createProgress(guard(config.onUploadProgress), "upload", length);
      if (streaming) sendBody = countingStream(body, progress);
      else uploadDone = () => progress.done();
    } else {
      const { bytes, contentType } = await bodyBytes(body);
      if (contentType && !headers["content-type"]) headers["content-type"] = contentType;
      const progress = createProgress(guard(config.onUploadProgress), "upload", bytes.byteLength);
      if (streaming) sendBody = countingStream(bytes, progress);
      else {
        sendBody = bytes as BodyInit;
        uploadDone = () => {
          progress.add(bytes.byteLength);
          progress.done();
        };
      }
    }
  }

  const sig = attemptSignal(config.signal, config.timeout ?? 0);
  try {
    const init: RequestInit & { duplex?: "half" } = {
      ...config.fetchOptions,
      method: config.method.toUpperCase(),
      headers,
      body: sendBody as BodyInit | null | undefined,
      credentials: config.withCredentials
        ? "include"
        : (config.fetchOptions?.credentials ?? "same-origin"),
      signal: sig.signal,
    };
    if (config.redirect) init.redirect = config.redirect;
    if (isWebStream(sendBody)) init.duplex = "half";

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
      throw abortError(config.signal, config, request);

    const progress = guard(config.onDownloadProgress);

    let res: Response;
    let data: unknown;
    try {
      res = await (config.fetch ?? globalThis.fetch)(request);
      uploadDone?.();
      data = await readBody(res, config, progress);
    } catch (err) {
      if (userError) throw userError.err;
      if (isExios(err)) {
        err.request ??= request;
        throw err;
      }
      if (config.signal?.aborted)
        throw abortError(config.signal, config, request);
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
        () => abortError(config.signal, config, request),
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
