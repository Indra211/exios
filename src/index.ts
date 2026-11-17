import { registerFetchAdapter } from "./adapters/fetch/register";
import { createDefaults } from "./core/defaults";
import { createInstance, type ExiosStatic } from "./core/Exios";
import { mergeConfig } from "./core/mergeConfig";
import { toFormData } from "./core/toFormData";
import {
  CanceledError,
  CircuitOpenError,
  ExiosError,
  isCancel,
  isExiosError,
} from "./errors/ExiosError";

registerFetchAdapter();

const statics = {
  ExiosError,
  CanceledError,
  CircuitOpenError,
  isExiosError,
  isCancel,
  mergeConfig,
  toFormData,
};

export type ExiosDefault = ExiosStatic & typeof statics;

const exios = Object.assign(
  createInstance(createDefaults()),
  statics,
) as ExiosDefault;

export const create = exios.create;
export {
  CanceledError,
  CircuitOpenError,
  ExiosError,
  isCancel,
  isExiosError,
  mergeConfig,
  toFormData,
};
export type { ExiosInstance, ExiosStatic } from "./core/Exios";
export type {
  InterceptorHandler,
  InterceptorManager,
  InterceptorOptions,
} from "./core/InterceptorManager";
export type {
  BreakerConfig,
  BreakerState,
  ExiosDefaults,
  ExiosRequestConfig,
  ExiosResponse,
  HeadersDefaults,
  HeaderValue,
  InternalConfig,
  Method,
  Outcome,
  ProgressEvent,
  RawHeaders,
  RequestBreakerOverride,
  ResponseType,
  RetryConfig,
  Transformer,
} from "./types";
export default exios;
