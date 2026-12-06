import { abortError, finishResponse, prepareRequest } from "../adapters/shared";
import { buildFullPath, buildURL } from "./buildURL";
import { redactURL } from "./redact";
import { createRequestId } from "./requestId";
import { parseUrl } from "./url";

/**
 * Helpers that the `@indra211/exios/testing` and `/otel` entries need from the very build the
 * application uses (those entries import the package itself, so all share one copy). Not public API:
 * may change in any release.
 */
export const INTERNALS = Symbol.for("@indra211/exios/internals");

export const internals = {
  abortError,
  buildFullPath,
  buildURL,
  createRequestId,
  finishResponse,
  parseUrl,
  prepareRequest,
  redactURL,
};
export type Internals = typeof internals;
