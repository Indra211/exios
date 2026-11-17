import { registerAdapter } from "../registry";
import { httpAdapter } from "./index";

/** Node and Bun use http; Deno gets fetch (its node:http shim is incomplete). */
export function isHttpAvailable(): boolean {
  const p = (globalThis as { process?: { versions?: { node?: string } } }).process;
  return !!p?.versions?.node && typeof (globalThis as { Deno?: unknown }).Deno === "undefined";
}

/** Called from the Node entry modules only. */
export function registerHttpAdapter(): void {
  registerAdapter("http", { adapter: httpAdapter, isAvailable: isHttpAvailable });
}
