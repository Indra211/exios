import { Readable } from "node:stream";
import { isWebStream } from "../shared";

export interface NodeBody {
  data?: Buffer | Readable;
  contentType?: string;
  length?: number;
}

const isReadable = (v: unknown): v is Readable =>
  typeof v === "object" && v !== null && typeof (v as Readable).pipe === "function";

/**
 * Any request body as something `http.request` can send. Web bodies (FormData, Blob,
 * URLSearchParams, strings, typed arrays) become a Buffer through the built-in Response — that
 * gives the multipart boundary and an exact length, and keeps the body replayable. Streams are
 * passed through (one-shot).
 */
export async function toNodeBody(body: unknown): Promise<NodeBody> {
  if (body === undefined || body === null) return {};
  if (Buffer.isBuffer(body)) return { data: body, length: body.length };
  if (typeof body === "string") {
    const data = Buffer.from(body, "utf8");
    return { data, length: data.length };
  }
  if (ArrayBuffer.isView(body)) {
    const data = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    return { data, length: data.length };
  }
  if (body instanceof ArrayBuffer) {
    const data = Buffer.from(body);
    return { data, length: data.length };
  }
  if (isWebStream(body))
    return { data: Readable.fromWeb(body as import("node:stream/web").ReadableStream) };
  if (isReadable(body)) {
    // `form-data` package (and similar): its multipart boundary comes from getHeaders().
    const getHeaders = (body as { getHeaders?: () => Record<string, string> }).getHeaders;
    if (typeof getHeaders === "function") {
      const h = getHeaders.call(body);
      const contentType = h["content-type"] ?? h["Content-Type"];
      return { data: body, contentType };
    }
    return { data: body };
  }
  const res = new Response(body as BodyInit);
  const data = Buffer.from(await res.arrayBuffer());
  return {
    data,
    length: data.length,
    contentType: res.headers.get("content-type") ?? undefined,
  };
}
