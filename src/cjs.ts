// CommonJS entry (dist/index.cjs): `require('@indra211/exios')` is the callable default instance itself.
// The named exports are already properties of it (statics + `create`); `.default` points to itself
// so `require('@indra211/exios').default` keeps working. Types: dist/index.d.cts (written by tsup.config.ts).
import exios from "./index";

const cjs = exios as typeof exios & { default: typeof exios };
cjs.default = cjs;

export default cjs;
