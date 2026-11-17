import { ExiosError } from "../errors/ExiosError";
import type { AdapterFn, AdapterName, InternalConfig } from "../types";

interface AdapterEntry {
  adapter: AdapterFn;
  isAvailable(config: InternalConfig): boolean;
}

const registry = new Map<AdapterName, AdapterEntry>();

/** Make a named adapter selectable through `config.adapter`. */
export function registerAdapter(name: AdapterName, entry: AdapterEntry): void {
  registry.set(name, entry);
}

export function isAdapterAvailable(
  name: AdapterName,
  config: InternalConfig,
): boolean {
  const entry = registry.get(name);
  return !!entry && entry.isAvailable(config);
}

/** The first usable adapter in `config.adapter` (axios semantics); throws ERR_NOT_SUPPORT if none is. */
export function resolveAdapter(config: InternalConfig): AdapterFn {
  const list = config.adapter === undefined
    ? []
    : Array.isArray(config.adapter)
      ? config.adapter
      : [config.adapter];
  for (const item of list) {
    if (typeof item === "function") return item;
    const entry = registry.get(item);
    if (entry && entry.isAvailable(config)) return entry.adapter;
  }
  const names = list.map((a) => (typeof a === "function" ? "custom" : a));
  throw new ExiosError(
    `Adapter ${names.join(", ") || "(none)"} is not available in this environment`,
    ExiosError.ERR_NOT_SUPPORT,
    config,
  );
}
