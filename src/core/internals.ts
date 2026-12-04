import { abortError, finishResponse, prepareRequest } from "../adapters/shared";
import { buildFullPath } from "./buildURL";

/**
 * Helpers that `@indra211/exios/testing` needs from the very build the application uses (the testing
 * entry imports the package itself, so both share one copy). Not public API: may change in any release.
 */
export const INTERNALS = Symbol.for("@indra211/exios/internals");

export const internals = { abortError, buildFullPath, finishResponse, prepareRequest };
export type Internals = typeof internals;
