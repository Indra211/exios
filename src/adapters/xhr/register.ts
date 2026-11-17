import { registerAdapter } from "../registry";
import { xhrAdapter } from "./index";

/** Called from the entry modules (an explicit call survives `sideEffects: false` tree-shaking). */
export function registerXhrAdapter(): void {
  registerAdapter("xhr", {
    adapter: xhrAdapter,
    isAvailable: () => typeof XMLHttpRequest !== "undefined",
  });
}
