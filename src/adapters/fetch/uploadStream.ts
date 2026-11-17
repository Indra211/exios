import type { createProgress } from "../shared";
import { isWebStream } from "../shared";

const CHUNK = 64 * 1024;
let streamSupport: boolean | undefined;

/**
 * True when this runtime can send a ReadableStream request body with fetch. Browser pages are
 * excluded: Chrome only streams uploads over HTTP/2+ (HTTP/1.1 rejects at request time), and the
 * xhr adapter covers browser upload progress anyway.
 */
export function supportsRequestStreams(): boolean {
  if (streamSupport !== undefined) return streamSupport;
  if (typeof (globalThis as { document?: unknown }).document !== "undefined")
    return (streamSupport = false);
  try {
    let duplexAccessed = false;
    const hasContentType = new Request("http://localhost/", {
      body: new ReadableStream(),
      method: "POST",
      get duplex() {
        duplexAccessed = true;
        return "half";
      },
    } as RequestInit).headers.has("content-type");
    streamSupport = duplexAccessed && !hasContentType;
  } catch {
    streamSupport = false;
  }
  return streamSupport;
}

/** Bytes (and content type, e.g. the multipart boundary) of any non-stream body. */
export async function bodyBytes(
  body: BodyInit,
): Promise<{ bytes: Uint8Array; contentType?: string }> {
  const res = new Response(body);
  return {
    bytes: new Uint8Array(await res.arrayBuffer()),
    contentType: res.headers.get("content-type") ?? undefined,
  };
}

/** A request body stream that reports each chunk to `progress` as fetch pulls it. */
export function countingStream(
  source: Uint8Array | ReadableStream<Uint8Array>,
  progress: ReturnType<typeof createProgress>,
): ReadableStream<Uint8Array> {
  if (isWebStream(source)) {
    return source.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          controller.enqueue(chunk);
          progress.add(chunk.byteLength);
        },
        flush() {
          progress.done();
        },
      }),
    );
  }
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= source.byteLength) {
        progress.done();
        controller.close();
        return;
      }
      const chunk = source.subarray(offset, offset + CHUNK);
      offset += chunk.byteLength;
      controller.enqueue(chunk);
      progress.add(chunk.byteLength);
    },
  });
}
