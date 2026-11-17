import { ExiosError } from "../errors/ExiosError";
import type { InternalConfig, Transformer } from "../types";
import { serializeParams } from "./buildURL";
import { toFormData } from "./toFormData";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isPassThrough(data: unknown): boolean {
  return (
    (typeof FormData !== "undefined" && data instanceof FormData) ||
    (typeof Blob !== "undefined" && data instanceof Blob) ||
    data instanceof ArrayBuffer ||
    ArrayBuffer.isView(data) ||
    (typeof ReadableStream !== "undefined" && data instanceof ReadableStream) ||
    data instanceof URLSearchParams ||
    isNodeStream(data)
  );
}

/** Node `Readable` bodies (http adapter) — duck-typed so this file stays free of Node imports. */
function isNodeStream(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    typeof (data as { pipe?: unknown }).pipe === "function" &&
    typeof (data as { on?: unknown }).on === "function"
  );
}

export function defaultTransformRequest(
  data: any,
  headers: Record<string, string>,
): BodyInit | undefined {
  if (data === undefined || data === null) return undefined;
  if (isPassThrough(data)) {
    if (data instanceof URLSearchParams) {
      if (!headers["content-type"])
        headers["content-type"] =
          "application/x-www-form-urlencoded;charset=utf-8";
    } else if (typeof FormData !== "undefined" && data instanceof FormData) {
      delete headers["content-type"];
    }
    return data;
  }
  if (typeof data === "string") return data;
  if (typeof data !== "object") return data;
  const ct = (headers["content-type"] ?? "").toLowerCase();
  // multipart / urlencoded conversion only for plain objects and arrays
  if (isPlainObject(data) || Array.isArray(data)) {
    if (ct.includes("multipart/form-data")) {
      delete headers["content-type"];
      return toFormData(data);
    }
    if (ct.includes("application/x-www-form-urlencoded"))
      return serializeParams(data);
  }
  // any other object (class instance, Object.create(proto), Date, ...) is JSON-encoded, like axios
  if (!ct) headers["content-type"] = "application/json";
  return JSON.stringify(data);
}

export function defaultTransformResponse(
  this: InternalConfig,
  data: any,
  headers: Record<string, string>,
  _status?: number,
): any {
  const rt = this.responseType;
  if ((rt === undefined || rt === "json") && typeof data === "string") {
    if (data === "") return "";
    try {
      return JSON.parse(data);
    } catch (e) {
      const isJson = (headers["content-type"] ?? "")
        .toLowerCase()
        .includes("json");
      if (this.transitional?.silentJSONParsing === false && isJson) {
        throw new ExiosError(
          (e as Error).message,
          ExiosError.ERR_BAD_RESPONSE,
          this,
        );
      }
      return data;
    }
  }
  return data;
}

export function runTransforms(
  fns: Transformer | Transformer[] | undefined,
  config: InternalConfig,
  data: any,
  headers: Record<string, string>,
  status?: number,
): any {
  if (!fns) return data;
  for (const fn of Array.isArray(fns) ? fns : [fns])
    data = fn.call(config, data, headers, status);
  return data;
}
