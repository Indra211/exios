import { registerFetchAdapter } from "./adapters/fetch/register";
import { registerXhrAdapter } from "./adapters/xhr/register";
import { CancelToken } from "./cancel/CancelToken";
import { createDefaults } from "./core/defaults";
import { createInstance, type ExiosStatic } from "./core/Exios";
import { INTERNALS, internals } from "./core/internals";
import { createLoggerPlugin } from "./core/logger";
import { mergeConfig } from "./core/mergeConfig";
import { MemoryCache } from "./core/requestCache";
import { toFormData } from "./core/toFormData";
import {
  CanceledError,
  CircuitOpenError,
  ExiosError,
  isCancel,
  isExiosError,
} from "./errors/ExiosError";

registerXhrAdapter();
registerFetchAdapter();

const statics = {
  CancelToken,
  ExiosError,
  CanceledError,
  CircuitOpenError,
  isExiosError,
  isCancel,
  mergeConfig,
  toFormData,
  MemoryCache,
  createLoggerPlugin,
};

export type ExiosDefault = ExiosStatic & typeof statics;

const exios = Object.assign(
  createInstance(createDefaults()),
  statics,
) as ExiosDefault;
// For @indra211/exios/testing only (non-enumerable, not part of the public API).
Object.defineProperty(exios, INTERNALS, { value: internals });

export const create = exios.create;
export {
  createLoggerPlugin,
  CancelToken,
  CanceledError,
  CircuitOpenError,
  ExiosError,
  isCancel,
  isExiosError,
  MemoryCache,
  mergeConfig,
  toFormData,
};
export type { ExiosCache, ExiosInstance, ExiosStatic } from "./core/Exios";
export type { ExiosPlugin } from "./core/plugins";
export type { ExiosLogger, LogFields, LoggerPluginOptions, LogLevel } from "./core/logger";
export type {
  InterceptorHandler,
  InterceptorManager,
  InterceptorOptions,
} from "./core/InterceptorManager";
export type {
  AdapterConfig,
  AdapterFn,
  AdapterName,
  BreakerConfig,
  BreakerState,
  CacheConfig,
  CacheEntry,
  CacheProvider,
  DedupeConfig,
  ExiosDefaults,
  ExiosRequestConfig,
  ErrorMeta,
  ExiosResponse,
  HeadersDefaults,
  HeaderValue,
  InternalConfig,
  Method,
  Options,
  Outcome,
  ProgressEvent,
  ProxyConfig,
  RawHeaders,
  RequestBreakerOverride,
  ResponseMeta,
  ResponseType,
  RetryConfig,
  Transformer,
} from "./types";
export type { Canceler, CancelTokenSource } from "./cancel/CancelToken";
export type {
  CanceledEvent,
  CircuitEvent,
  ErrorEvent,
  ExiosEventListener,
  ExiosEventMap,
  ExiosEventName,
  RequestEvent,
  RequestEventBase,
  ResponseEvent,
  RetryEvent,
  TimeoutEvent,
} from "./core/events";
export default exios;
