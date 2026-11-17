// Node build entry: the browser build plus the node:http adapter.
import { registerHttpAdapter } from "./adapters/http/register";
import exios from "./index";

registerHttpAdapter();

export * from "./index";
export default exios;
