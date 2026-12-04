import { type CanceledError, ExiosError, isCancel } from "../errors/ExiosError";
import type { ExiosResponse, InternalConfig } from "../types";
import type { ExiosInstance } from "./Exios";

type MaybePromise<T> = T | Promise<T>;

/**
 * A reusable bundle of behaviour for one instance. Every hook is optional.
 *
 * Order for one request: request interceptors → `beforeRequest` of each plugin in registration
 * order → cache / dedupe / network → `afterResponse` (or `onError`) in reverse order → response
 * interceptors. Plugins nest like layers: the first plugin registered is the outermost.
 */
export interface ExiosPlugin {
  /** Unique within an instance; `eject(name)` removes the plugin. */
  name: string;
  /** Called once by `use()`. Return a function to undo the setup (called by `eject()`). */
  setup?(instance: ExiosInstance): void | (() => void);
  /** Change the request config (return a new one or edit it in place). */
  beforeRequest?(config: InternalConfig): MaybePromise<InternalConfig | void>;
  /** Change the response (return a new one or edit it in place). */
  afterResponse?(response: ExiosResponse, config: InternalConfig): MaybePromise<ExiosResponse | void>;
  /**
   * The request failed (cancellations excluded). Return a response to recover from the error;
   * return nothing (or throw) to let it propagate to the plugins registered before this one.
   */
  onError?(error: unknown, config: InternalConfig): MaybePromise<ExiosResponse | void>;
  /** The request was canceled (signal, CancelToken). Notification only: the cancellation propagates. */
  onCancel?(error: CanceledError, config: InternalConfig): void;
}

interface Registered {
  plugin: ExiosPlugin;
  teardown?: () => void;
}

const HOOKS = ["setup", "beforeRequest", "afterResponse", "onError", "onCancel"] as const;

function invalid(message: string): never {
  throw new ExiosError(`ERR_BAD_OPTION_VALUE: ${message}`, ExiosError.ERR_BAD_OPTION_VALUE);
}

/** The plugins of one instance. */
export class PluginRegistry {
  private list: Registered[] = [];

  get size(): number {
    return this.list.length;
  }

  add(plugin: ExiosPlugin, instance: ExiosInstance): () => void {
    if (typeof plugin !== "object" || plugin === null) invalid(`plugin must be an object (got ${String(plugin)})`);
    if (typeof plugin.name !== "string" || !plugin.name) invalid("plugin.name must be a non-empty string");
    for (const h of HOOKS)
      if (plugin[h] !== undefined && typeof plugin[h] !== "function")
        invalid(`plugin "${plugin.name}": ${h} must be a function`);
    if (this.list.some((r) => r.plugin.name === plugin.name))
      invalid(`a plugin named "${plugin.name}" is already registered`);
    const entry: Registered = { plugin };
    const teardown = plugin.setup?.(instance); // a throwing setup registers nothing
    if (typeof teardown === "function") entry.teardown = teardown;
    // Copy on write: requests in flight keep the list they started with.
    this.list = [...this.list, entry];
    return () => void this.remove(plugin);
  }

  remove(nameOrPlugin: string | ExiosPlugin): boolean {
    const entry = this.list.find((r) =>
      typeof nameOrPlugin === "string" ? r.plugin.name === nameOrPlugin : r.plugin === nameOrPlugin,
    );
    if (!entry) return false;
    this.list = this.list.filter((r) => r !== entry);
    entry.teardown?.();
    return true;
  }

  /** Run `final` wrapped in every plugin's hooks. */
  run(
    config: InternalConfig,
    final: (c: InternalConfig) => Promise<ExiosResponse>,
  ): Promise<ExiosResponse> {
    const plugins = this.list.map((r) => r.plugin);
    const layer = async (i: number, cfg: InternalConfig): Promise<ExiosResponse> => {
      if (i === plugins.length) return final(cfg);
      const p = plugins[i]!;
      const c = p.beforeRequest ? ((await p.beforeRequest(cfg)) ?? cfg) : cfg;
      let response: ExiosResponse;
      try {
        response = await layer(i + 1, c);
      } catch (err) {
        if (isCancel(err)) {
          if (p.onCancel) {
            try {
              p.onCancel(err, c);
            } catch (hookErr) {
              report(p.name, hookErr); // a notification hook must not replace the cancellation
            }
          }
          throw err;
        }
        if (!p.onError) throw err;
        const recovered = await p.onError(err, c);
        if (recovered == null) throw err;
        return recovered;
      }
      return p.afterResponse ? ((await p.afterResponse(response, c)) ?? response) : response;
    };
    return layer(0, config);
  }
}

function report(name: string, err: unknown): void {
  if (typeof console !== "undefined") console.error(`[exios] plugin "${name}" onCancel failed:`, err);
}
