import { ExiosError } from "../../errors/ExiosError";
import type { InternalConfig, ProgressEvent } from "../../types";
import { createProgress, decodeText, readAsPlatformText } from "../shared";

function convert(
  res: Response,
  config: InternalConfig,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<unknown> | unknown {
  switch (config.responseType) {
    case "blob":
      return new Blob([bytes], { type: res.headers.get("content-type") ?? "" });
    case "arraybuffer":
      return bytes.buffer;
    case "formData":
      return new Response(bytes, { headers: res.headers }).formData();
    default:
      return decodeText(bytes, config);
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
        // Without TextDecoder, let the platform decode (React Native's fetch may lack arrayBuffer()).
        if (readAsPlatformText(config)) return res.text();
        return res.arrayBuffer().then((b) => decodeText(new Uint8Array(b), config));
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
  const progress = createProgress(onProgress, "download", total);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    loaded += value.byteLength;
    if (max > -1 && loaded > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
    progress.add(value.byteLength);
  }
  progress.done();
  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return convert(res, config, bytes);
}
