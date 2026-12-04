import { redactConfig } from "../core/redact";
import type { ErrorMeta, ExiosResponse, InternalConfig } from "../types";

export class ExiosError<T = any, D = any> extends Error {
  static readonly ERR_BAD_REQUEST = "ERR_BAD_REQUEST";
  static readonly ERR_BAD_RESPONSE = "ERR_BAD_RESPONSE";
  static readonly ERR_NETWORK = "ERR_NETWORK";
  static readonly ECONNABORTED = "ECONNABORTED";
  static readonly ETIMEDOUT = "ETIMEDOUT";
  static readonly ERR_CANCELED = "ERR_CANCELED";
  static readonly ERR_BAD_OPTION_VALUE = "ERR_BAD_OPTION_VALUE";
  static readonly ERR_CIRCUIT_OPEN = "ERR_CIRCUIT_OPEN";
  static readonly ERR_NOT_SUPPORT = "ERR_NOT_SUPPORT";
  static readonly ERR_FR_TOO_MANY_REDIRECTS = "ERR_FR_TOO_MANY_REDIRECTS";

  code?: string;
  config?: InternalConfig<D>;
  request?: any;
  response?: ExiosResponse<T, D>;
  status?: number;
  readonly isExiosError = true as const;
  meta: ErrorMeta = { attempts: 0 };

  constructor(
    message: string,
    code?: string,
    config?: InternalConfig<D>,
    request?: any,
    response?: ExiosResponse<T, D>,
  ) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "ExiosError";
    this.code = code;
    this.config = config;
    this.request = request;
    this.response = response;
    this.status = response?.status;
  }

  /** Log-safe: credentials, sensitive headers (Authorization, Cookie, API keys) and the body are redacted. */
  toJSON(): Record<string, unknown> {
    return {
      message: this.message,
      name: this.name,
      code: this.code,
      status: this.status,
      config: redactConfig(this.config),
      meta: this.meta,
      stack: this.stack,
    };
  }

  static from<T = any, D = any>(
    err: unknown,
    code: string | undefined,
    config?: InternalConfig<D>,
    request?: any,
    response?: ExiosResponse<T, D>,
  ): ExiosError<T, D> {
    const message = err instanceof Error ? err.message : String(err);
    const e = new ExiosError<T, D>(message, code, config, request, response);
    e.cause = err;
    return e;
  }
}

export class CanceledError<T = any, D = any> extends ExiosError<T, D> {
  constructor(
    message: string = "canceled",
    config?: InternalConfig<D>,
    request?: any,
  ) {
    super(message, ExiosError.ERR_CANCELED, config, request);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "CanceledError";
  }
}

export class CircuitOpenError extends ExiosError {
  origin: string;
  retryAt: number;

  constructor(origin: string, retryAt: number, config?: InternalConfig) {
    super(`Circuit open for ${origin}`, ExiosError.ERR_CIRCUIT_OPEN, config);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "CircuitOpenError";
    this.origin = origin;
    this.retryAt = retryAt;
  }
}

/** Type guard; pass the error body type to narrow `error.response.data`: `isExiosError<ApiError>(err)`. */
export function isExiosError<T = any, D = any>(v: unknown): v is ExiosError<T, D> {
  return (
    v instanceof ExiosError ||
    (typeof v === "object" && v !== null && (v as any).isExiosError === true)
  );
}

/** Also true for a canceled error from another copy of the package (dual-package hazard). */
export function isCancel(v: unknown): v is CanceledError {
  return (
    v instanceof CanceledError ||
    (isExiosError(v) && v.code === ExiosError.ERR_CANCELED)
  );
}
