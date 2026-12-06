// Browser adapter on XMLHttpRequest (axios's default in browsers): real upload progress everywhere.
import { ExiosError } from "../../errors/ExiosError";
import type { ExiosResponse, InternalConfig, ProgressEvent } from "../../types";
import { isAdapterAvailable } from "../registry";
import {
  abortError,
  createProgress,
  decodeText,
  readAsPlatformText,
  finishResponse,
  isWebStream,
  prepareRequest,
} from "../shared";
import { fetchAdapter } from "../fetch/index";

function parseHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    out[key] = key in out ? `${out[key]}, ${value}` : value;
  }
  return out;
}

export function xhrAdapter(config: InternalConfig): Promise<ExiosResponse> {
  // XHR cannot send a stream: read it into a Blob first (browsers' fetch can't stream uploads over
  // HTTP/1.1 either, so buffering is the only portable way).
  if (isWebStream(config.data)) {
    return new Response(config.data)
      .blob()
      .then((blob) => xhrAdapter({ ...config, data: blob }));
  }
  // XHR cannot stream a response body: stream responses go through fetch.
  if (config.responseType === "stream") {
    if (isAdapterAvailable("fetch", config)) return fetchAdapter(config);
    return Promise.reject(
      new ExiosError(
        "responseType 'stream' needs fetch, which is not available",
        ExiosError.ERR_NOT_SUPPORT,
        config,
      ),
    );
  }

  return new Promise<ExiosResponse>((resolve, reject) => {
    let prepared: ReturnType<typeof prepareRequest>;
    try {
      prepared = prepareRequest(config);
    } catch (e) {
      return reject(e);
    }
    const { url, method, headers, body } = prepared;
    const xhr = new XMLHttpRequest();
    const signal = config.signal;
    let settled = false;
    let userError: { err: unknown } | undefined;

    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      xhr.abort();
      fail(abortError(signal, config, xhr));
    };
    // A throwing progress callback aborts the request and surfaces as-is.
    const guard = (cb?: (e: ProgressEvent) => void) =>
      cb &&
      ((e: ProgressEvent) => {
        try {
          cb(e);
        } catch (err) {
          userError ??= { err };
          xhr.abort();
          fail(err);
        }
      });

    try {
      xhr.open(method, url, true);
    } catch (err) {
      const e = new ExiosError(
        err instanceof Error ? err.message : String(err),
        ExiosError.ERR_BAD_REQUEST,
        config,
        xhr,
      );
      e.cause = err;
      return reject(e);
    }
    xhr.timeout = config.timeout ?? 0;
    xhr.withCredentials = !!config.withCredentials;
    const type = config.responseType;
    // Text is read as bytes and decoded with `responseEncoding`; without TextDecoder (some React Native
    // versions) the platform decodes it instead.
    const platformText = type !== "blob" && type !== "formData" && type !== "arraybuffer" && readAsPlatformText(config);
    xhr.responseType = type === "blob" || type === "formData" ? "blob" : platformText ? "text" : "arraybuffer";

    try {
      for (const [k, v] of Object.entries(headers)) {
        if (k === "content-type" && body instanceof FormData) continue; // browser sets the boundary
        xhr.setRequestHeader(k, v);
      }
    } catch (err) {
      const e = new ExiosError(
        err instanceof Error ? err.message : String(err),
        ExiosError.ERR_BAD_REQUEST,
        config,
        xhr,
      );
      e.cause = err;
      return reject(e);
    }

    const max = config.maxContentLength ?? -1;
    const onDownload = guard(config.onDownloadProgress);
    if (onDownload || max > -1) {
      let progress: ReturnType<typeof createProgress> | undefined;
      let seen = 0;
      xhr.onprogress = (ev) => {
        if (max > -1 && ev.loaded > max) {
          xhr.abort();
          return fail(
            new ExiosError(
              `maxContentLength size of ${max} exceeded`,
              ExiosError.ERR_BAD_RESPONSE,
              config,
              xhr,
            ),
          );
        }
        progress ??= createProgress(
          onDownload,
          "download",
          ev.lengthComputable ? ev.total : undefined,
        );
        progress.add(ev.loaded - seen, ev);
        seen = ev.loaded;
      };
      xhr.onload = () => progress?.done();
    }
    // Only attached when asked for: an upload listener forces a CORS preflight (same as axios).
    const onUpload = guard(config.onUploadProgress);
    if (onUpload && body !== undefined) {
      let progress: ReturnType<typeof createProgress> | undefined;
      let seen = 0;
      xhr.upload.onprogress = (ev) => {
        progress ??= createProgress(
          onUpload,
          "upload",
          ev.lengthComputable ? ev.total : undefined,
        );
        progress.add(ev.loaded - seen, ev);
        seen = ev.loaded;
      };
      xhr.upload.onload = () => progress?.done();
    }

    xhr.ontimeout = () =>
      fail(
        new ExiosError(
          config.timeoutErrorMessage ?? `timeout of ${config.timeout}ms exceeded`,
          config.transitional?.clarifyTimeoutError
            ? ExiosError.ETIMEDOUT
            : ExiosError.ECONNABORTED,
          config,
          xhr,
        ),
      );
    xhr.onerror = () => {
      const e = new ExiosError("Network Error", ExiosError.ERR_NETWORK, config, xhr);
      fail(e);
    };
    xhr.onloadend = () => {
      if (settled || userError) return;
      if (xhr.readyState !== 4 || xhr.status === 0) return; // onerror / ontimeout / abort report it
      void (async () => {
        try {
          const resHeaders = parseHeaders(xhr.getAllResponseHeaders());
          let data: unknown = xhr.response;
          if (type === "formData") {
            data = await new Response(data as Blob, {
              headers: { "content-type": resHeaders["content-type"] ?? "" },
            }).formData();
          } else if (platformText) {
            data = xhr.responseText;
          } else if (type !== "blob" && type !== "arraybuffer") {
            data = decodeText(new Uint8Array(data as ArrayBuffer), config);
          }
          const response = finishResponse(config, {
            status: xhr.status,
            statusText: xhr.statusText,
            headers: resHeaders,
            data,
            request: xhr,
          });
          if (settled) return;
          settled = true;
          cleanup();
          resolve(response);
        } catch (err) {
          fail(err);
        }
      })();
    };

    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    xhr.send((body ?? null) as XMLHttpRequestBodyInit | null);
  });
}
