// Node adapter on node:http / node:https (axios's default in Node).
import http, { type ClientRequest, type IncomingMessage } from "node:http";
import https from "node:https";
import { type Readable, Transform, pipeline } from "node:stream";
import { ExiosError } from "../../errors/ExiosError";
import type { ExiosResponse, InternalConfig, ProgressEvent } from "../../types";
import {
  abortError,
  createProgress,
  decodeText,
  finishResponse,
  prepareRequest,
} from "../shared";
import { type NodeBody, toNodeBody } from "./body";
import { decompressStream } from "./decompress";
import { applyProxy, resolveProxy, TLS_TO_PROXY, TunnelAgent } from "./proxy";
import { canReplay, nextRedirect } from "./redirect";

const SUPPORTED_PROTOCOLS = new Set(["http:", "https:"]);

const CHUNK = 64 * 1024;
const DEFAULT_ACCEPT_ENCODING = "gzip, compress, deflate, br";

/** One request/response exchange (a single hop). */
export interface Hop {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: NodeBody;
}

export function requestOptions(hop: Hop, config: InternalConfig): http.RequestOptions {
  const isHttps = hop.url.protocol === "https:";
  const opts: http.RequestOptions = {
    method: hop.method,
    hostname: hop.url.hostname.replace(/^\[|\]$/g, ""),
    port: hop.url.port || (isHttps ? 443 : 80),
    path: hop.url.pathname + hop.url.search,
    headers: { ...hop.headers },
    agent: (isHttps ? config.httpsAgent : config.httpAgent) as http.Agent | undefined,
  };
  if (config.socketPath) opts.socketPath = config.socketPath;
  if (config.insecureHTTPParser !== undefined) opts.insecureHTTPParser = config.insecureHTTPParser;
  const proxy = config.socketPath ? null : resolveProxy(hop.url, config);
  if (proxy) applyProxy(opts, hop.url, proxy, config);
  if (hop.url.username || hop.url.password) {
    opts.auth = `${decodeURIComponent(hop.url.username)}:${decodeURIComponent(hop.url.password)}`;
  }
  return opts;
}

/** Start a request for `hop`; `transport` lets the proxy layer swap in a tunnel. */
export function startRequest(
  hop: Hop,
  config: InternalConfig,
  options = requestOptions(hop, config),
): ClientRequest {
  const secure = hop.url.protocol === "https:" || (options as { [TLS_TO_PROXY]?: boolean })[TLS_TO_PROXY];
  return (secure ? https : http).request(options);
}

/** Send `hop.body` on `req`, reporting upload progress per written chunk. */
export function sendBody(
  req: ClientRequest,
  body: NodeBody,
  progress: ReturnType<typeof createProgress> | undefined,
  onSourceError: (err: Error) => void,
): void {
  const data = body.data;
  if (data === undefined) return void req.end();
  if (Buffer.isBuffer(data)) {
    if (!progress) return void req.end(data);
    const write = (offset: number): void => {
      if (offset >= data.length) {
        progress.done();
        req.end();
        return;
      }
      const chunk = data.subarray(offset, offset + CHUNK);
      req.write(chunk, (err) => {
        if (err) return;
        progress.add(chunk.length);
        write(offset + chunk.length);
      });
    };
    return write(0);
  }
  const source = data as Readable;
  // A failing source rejects the request (with the source's error) instead of crashing the
  // process; registered before pipeline so it runs before the request's own error.
  source.once("error", onSourceError);
  const onDone = () => {};
  if (!progress) return void pipeline(source, req, onDone);
  pipeline(
    source,
    new Transform({
      transform(chunk: Buffer, _enc, cb) {
        progress.add(chunk.length);
        cb(null, chunk);
      },
      flush(cb) {
        progress.done();
        cb();
      },
    }),
    req,
    onDone,
  );
}

function headersOf(res: IncomingMessage): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out[k] = v;
  return out;
}

export async function httpAdapter(config: InternalConfig): Promise<ExiosResponse> {
  const prepared = prepareRequest(config);
  const body = await toNodeBody(prepared.body);
  const headers = { ...prepared.headers };
  if (body.contentType && !headers["content-type"]) headers["content-type"] = body.contentType;
  if (body.length !== undefined && !headers["content-length"])
    headers["content-length"] = String(body.length);
  if (!headers["accept-encoding"]) headers["accept-encoding"] = DEFAULT_ACCEPT_ENCODING;

  let url: URL;
  try {
    url = new URL(prepared.url);
  } catch (err) {
    const e = new ExiosError(`Invalid URL: ${prepared.url}`, ExiosError.ERR_BAD_REQUEST, config);
    e.cause = err;
    throw e;
  }
  if (!SUPPORTED_PROTOCOLS.has(url.protocol))
    throw new ExiosError(`Unsupported protocol ${url.protocol}`, ExiosError.ERR_BAD_REQUEST, config);
  const hop: Hop = { url, method: prepared.method, headers, body };

  return new Promise<ExiosResponse>((resolve, reject) => {
    const signal = config.signal;
    let req: ClientRequest | undefined;
    let res: IncomingMessage | undefined;
    let settled = false;
    let timedOut = false;
    let userError: { err: unknown } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current = hop;
    let tunnel: { destroy(): void } | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      req?.destroy();
      res?.destroy();
      const source = current.body.data;
      if (source && !Buffer.isBuffer(source)) source.destroy();
      tunnel?.destroy();
      reject(err);
    };
    const onAbort = () => fail(abortError(signal, config, req));
    const guard = (cb?: (e: ProgressEvent) => void) =>
      cb &&
      ((e: ProgressEvent) => {
        try {
          cb(e);
        } catch (err) {
          userError ??= { err };
          fail(err);
        }
      });
    const networkError = (err: Error) => {
      if (userError) return fail(userError.err);
      if (signal?.aborted) return onAbort();
      if (timedOut) {
        return fail(
          new ExiosError(
            config.timeoutErrorMessage ?? `timeout of ${config.timeout}ms exceeded`,
            config.transitional?.clarifyTimeoutError ? ExiosError.ETIMEDOUT : ExiosError.ECONNABORTED,
            config,
            req,
          ),
        );
      }
      const e = new ExiosError(err.message || "Network Error", ExiosError.ERR_NETWORK, config, req);
      e.cause = err;
      fail(e);
    };

    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if ((config.timeout ?? 0) > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        networkError(new Error("timeout"));
      }, config.timeout);
    }

    let redirects = 0;
    const maxRedirects = config.maxRedirects ?? 21;

    const go = (next: Hop, options = requestOptions(next, config)) => {
      current = next;
      tunnel = options.agent instanceof TunnelAgent ? options.agent : undefined;
      try {
        req = startRequest(next, config, options);
      } catch (err) {
        const e = new ExiosError(
          err instanceof Error ? err.message : String(err),
          ExiosError.ERR_BAD_REQUEST,
          config,
        );
        e.cause = err;
        return fail(e);
      }
      (req as ClientRequest & { responseURL?: string }).responseURL = next.url.href;
      req.on("error", networkError);
      req.on("response", (incoming) => {
        res = incoming;
        void onResponse(incoming).catch(fail);
      });
      const upload = guard(config.onUploadProgress);
      sendBody(req, next.body, upload ? createProgress(upload, "upload", next.body.length) : undefined, (err) => {
        const e = new ExiosError(`Request body stream failed: ${err.message}`, ExiosError.ERR_BAD_REQUEST, config, req);
        e.cause = err;
        fail(e);
      });
    };
    go(hop);

    async function onResponse(incoming: IncomingMessage): Promise<void> {
      const resHeaders = headersOf(incoming);
      const status = incoming.statusCode ?? 0;
      let next: Hop | null = null;
      if (maxRedirects > 0) {
        try {
          next = nextRedirect(current, status, incoming.headers.location);
        } catch (err) {
          incoming.resume();
          const e = new ExiosError(
            `Invalid redirect location: ${incoming.headers.location}`,
            ExiosError.ERR_BAD_RESPONSE,
            config,
            req,
          );
          e.cause = err;
          return fail(e);
        }
      }
      // Only http(s) hops: a redirect to file:, ftp:, data: … would otherwise be sent as plain http
      // (file:///x becomes a request to localhost:80).
      if (next && !SUPPORTED_PROTOCOLS.has(next.url.protocol)) {
        incoming.resume();
        return fail(
          new ExiosError(`Unsupported protocol ${next.url.protocol}`, ExiosError.ERR_BAD_REQUEST, config, req),
        );
      }
      // A redirect that would resend a one-shot (already consumed) body is returned instead.
      if (next && canReplay(next)) {
        if (++redirects > maxRedirects) {
          incoming.resume();
          return fail(
            new ExiosError("Maximum number of redirects exceeded", ExiosError.ERR_FR_TOO_MANY_REDIRECTS, config, req),
          );
        }
        incoming.resume(); // drain the 3xx body
        const options = requestOptions(next, config);
        config.beforeRedirect?.(options as Record<string, any>, { headers: resHeaders, statusCode: status });
        // Keep beforeRedirect's header changes; host / proxy auth are recomputed for each hop.
        const { host: _h, "proxy-authorization": _p, ...kept } = options.headers as Record<string, string>;
        next.headers = kept;
        return go(next, options);
      }
      const rawLength = Number(incoming.headers["content-length"]);
      const { stream, decoded } = decompressStream(
        incoming,
        current.method,
        resHeaders,
        config.decompress !== false,
      );
      const base = {
        status: incoming.statusCode ?? 0,
        statusText: incoming.statusMessage ?? "",
        headers: resHeaders,
        request: req,
      };

      if (config.responseType === "stream") {
        if (timer) clearTimeout(timer); // the timeout covers getting the response only
        timer = undefined;
        // Keep the user's signal linked to the stream until it closes.
        if (signal) {
          signal.removeEventListener("abort", onAbort);
          const onStreamAbort = () => stream.destroy(abortError(signal, config, req));
          signal.addEventListener("abort", onStreamAbort, { once: true });
          stream.once("close", () => signal.removeEventListener("abort", onStreamAbort));
        }
        if (settled) return;
        settled = true;
        resolve(finishResponse(config, { ...base, data: stream }));
        return;
      }

      const max = config.maxContentLength ?? -1;
      const total = !decoded && rawLength > 0 ? rawLength : undefined;
      const progress = createProgress(guard(config.onDownloadProgress), "download", total);
      const chunks: Buffer[] = [];
      let loaded = 0;
      await new Promise<void>((done, bad) => {
        stream.on("data", (chunk: Buffer) => {
          loaded += chunk.length;
          if (max > -1 && loaded > max) {
            stream.destroy();
            return bad(
              new ExiosError(`maxContentLength size of ${max} exceeded`, ExiosError.ERR_BAD_RESPONSE, config, req),
            );
          }
          chunks.push(chunk);
          progress.add(chunk.length);
        });
        stream.on("end", () => done());
        stream.on("error", (err: Error & { code?: string }) => {
          if (signal?.aborted || timedOut || userError) return networkError(err);
          const zlibError = typeof err.code === "string" && err.code.startsWith("Z_");
          const e = new ExiosError(
            err.message,
            zlibError ? ExiosError.ERR_BAD_RESPONSE : ExiosError.ERR_NETWORK,
            config,
            req,
          );
          e.cause = err;
          bad(e);
        });
      });
      if (settled) return;
      progress.done();
      const buf = Buffer.concat(chunks);
      let data: unknown;
      switch (config.responseType) {
        case "arraybuffer":
          data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
          break;
        case "blob":
          data = new Blob([buf], { type: String(resHeaders["content-type"] ?? "") });
          break;
        case "formData":
          data = await new Response(buf, {
            headers: { "content-type": String(resHeaders["content-type"] ?? "") },
          }).formData();
          break;
        default:
          data = decodeText(buf, config);
      }
      const response = finishResponse(config, { ...base, data });
      if (settled) return;
      settled = true;
      cleanup();
      resolve(response);
    }
  });
}
