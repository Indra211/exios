import type { InternalConfig } from "../../types";
import { registerAdapter } from "../registry";
import { fetchAdapter } from "./index";

/** Called from the entry modules (an explicit call survives `sideEffects: false` tree-shaking). */
export function registerFetchAdapter(): void {
  registerAdapter("fetch", {
    adapter: fetchAdapter,
    isAvailable: (config: InternalConfig) =>
      typeof (config.fetch ?? globalThis.fetch) === "function",
  });
}
