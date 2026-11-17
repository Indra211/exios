import type { IncomingMessage } from "node:http";
import { type Readable, Transform, pipeline } from "node:stream";
import zlib from "node:zlib";

const opts = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };

/** `deflate` is sent both zlib-wrapped and raw in the wild: pick by the first byte. */
function inflateAuto(): Transform {
  let inner: zlib.Inflate | zlib.InflateRaw | undefined;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (!inner) {
        inner = (chunk[0] & 0x0f) === 8 ? zlib.createInflate(opts) : zlib.createInflateRaw(opts);
        inner.on("data", (d) => this.push(d));
        inner.on("error", (e) => this.destroy(e));
      }
      inner.write(chunk, () => cb());
    },
    flush(cb) {
      if (!inner) return cb();
      inner.once("end", () => cb());
      inner.end();
    },
  });
}

/**
 * The response body, decoded when `decompress` allows it; encoding headers are removed from
 * `headers` once decoded (axios behaviour).
 */
export function decompressStream(
  res: IncomingMessage,
  method: string,
  headers: Record<string, string | string[]>,
  decompress: boolean,
): { stream: Readable; decoded: boolean } {
  const enc = String(headers["content-encoding"] ?? "").toLowerCase().trim();
  const status = res.statusCode ?? 0;
  if (!decompress || !enc || method === "HEAD" || status === 204 || status === 304)
    return { stream: res, decoded: false };
  let decoder: Transform;
  if (enc === "gzip" || enc === "x-gzip" || enc === "compress" || enc === "x-compress")
    decoder = zlib.createGunzip(opts);
  else if (enc === "deflate") decoder = inflateAuto();
  else if (enc === "br") decoder = zlib.createBrotliDecompress({
    flush: zlib.constants.BROTLI_OPERATION_FLUSH,
    finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
  });
  else return { stream: res, decoded: false };
  delete headers["content-encoding"];
  delete headers["content-length"];
  // pipeline: destroying the decoded stream (abort, retry discard, user) also destroys the socket.
  pipeline(res, decoder, () => {});
  return { stream: decoder, decoded: true };
}
