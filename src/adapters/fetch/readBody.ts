import { ExiosError } from "../../errors/ExiosError";
import type { InternalConfig, ProgressEvent } from "../../types";

function convert(
  res: Response,
  type: string | undefined,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<unknown> | unknown {
  switch (type) {
    case "blob":
      return new Blob([bytes], { type: res.headers.get("content-type") ?? "" });
    case "arraybuffer":
      return bytes.buffer;
    case "formData":
      return new Response(bytes, { headers: res.headers }).formData();
    default:
      // responseEncoding is ignored (documented): text is always UTF-8, as with res.text()
      return new TextDecoder().decode(bytes);
  }
}

export async function readBody(
  res: Response,
  config: InternalConfig,
  onProgress:
    | ((e: ProgressEvent) => void)
    | undefined = config.onDownloadProgress,
): Promise<unknown> {
  const type = config.responseType;
  if (type === "stream") return res.body;

  const max = config.maxContentLength ?? -1;
  if ((!onProgress && !(max > -1)) || !res.body) {
    switch (type) {
      case "blob":
        return res.blob();
      case "arraybuffer":
        return res.arrayBuffer();
      case "formData":
        return res.formData();
      default:
        return res.text();
    }
  }

  const lengthHeader = Number(res.headers.get("content-length"));
  const total = lengthHeader > 0 ? lengthHeader : undefined;
  const tooLarge = () =>
    new ExiosError(
      `maxContentLength size of ${max} exceeded`,
      ExiosError.ERR_BAD_RESPONSE,
      config,
    );
  if (max > -1 && total !== undefined && total > max) {
    await res.body.cancel().catch(() => {});
    throw tooLarge();
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  const start = Date.now();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    loaded += value.byteLength;
    if (max > -1 && loaded > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
    if (onProgress) {
      const elapsed = (Date.now() - start) / 1000;
      const rate = elapsed > 0 ? loaded / elapsed : undefined;
      const ev: ProgressEvent = {
        loaded,
        total,
        progress: total ? loaded / total : undefined,
        bytes: value.byteLength,
        rate,
        estimated: rate && total ? (total - loaded) / rate : undefined,
        download: true,
      };
      onProgress(ev);
    }
  }
  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return convert(res, type, bytes);
}
