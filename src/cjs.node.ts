// CommonJS entry of the Node build (dist/index.node.cjs): the callable default instance, http adapter registered.
import exios from "./node";

const cjs = exios as typeof exios & { default: typeof exios };
cjs.default = cjs;

export default cjs;
