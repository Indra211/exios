import { writeFile } from 'node:fs/promises';
import { defineConfig } from 'tsup';

// CJS typings: `export =` the callable instance, with every public type in a merged namespace, so
// both `require('@indra211/exios').get(...)` and `require('@indra211/exios').default.get(...)` type-check.
// name -> generic parameters (declaration, use). Classes are listed for their instance types; their
// values are properties of the instance.
const TYPE_EXPORTS: Record<string, [string, string]> = {
  AdapterConfig: ['', ''],
  AdapterFn: ['', ''],
  AdapterName: ['', ''],
  CancelToken: ['', ''],
  CancelTokenSource: ['', ''],
  Canceler: ['', ''],
  BreakerConfig: ['', ''],
  BreakerState: ['', ''],
  CanceledError: ['<T = any, D = any>', '<T, D>'],
  CircuitOpenError: ['', ''],
  ExiosDefault: ['', ''],
  ExiosDefaults: ['<D = any>', '<D>'],
  ExiosError: ['<T = any, D = any>', '<T, D>'],
  ExiosInstance: ['', ''],
  ExiosRequestConfig: ['<D = any>', '<D>'],
  ExiosResponse: ['<T = any, D = any>', '<T, D>'],
  ExiosStatic: ['', ''],
  HeaderValue: ['', ''],
  HeadersDefaults: ['', ''],
  InterceptorHandler: ['<V>', '<V>'],
  InterceptorManager: ['<V>', '<V>'],
  InterceptorOptions: ['', ''],
  InternalConfig: ['<D = any>', '<D>'],
  Method: ['', ''],
  Outcome: ['', ''],
  ProgressEvent: ['', ''],
  ProxyConfig: ['', ''],
  RawHeaders: ['', ''],
  RequestBreakerOverride: ['', ''],
  ResponseType: ['', ''],
  RetryConfig: ['', ''],
  Transformer: ['', ''],
  CacheConfig: ['', ''],
  CacheEntry: ['', ''],
  CacheProvider: ['', ''],
  DedupeConfig: ['', ''],
  ExiosCache: ['', ''],
  MemoryCache: ['', ''],
  Options: ['<T>', '<T>'],
  CanceledEvent: ['', ''],
  CircuitEvent: ['', ''],
  ErrorEvent: ['', ''],
  ErrorMeta: ['', ''],
  ExiosEventListener: ['<K extends Pkg.ExiosEventName>', '<K>'],
  ExiosEventMap: ['', ''],
  ExiosEventName: ['', ''],
  RequestEvent: ['', ''],
  RequestEventBase: ['', ''],
  ResponseEvent: ['', ''],
  ResponseMeta: ['', ''],
  RetryEvent: ['', ''],
  TimeoutEvent: ['', ''],
  ExiosPlugin: ['', ''],
  ExiosLogger: ['', ''],
  LogFields: ['', ''],
  LoggerPluginOptions: ['', ''],
  LogLevel: ['', ''],
};

const dcts = `import type * as Pkg from './index.js' with { 'resolution-mode': 'import' };

declare const exios: Pkg.ExiosDefault & { default: Pkg.ExiosDefault };
declare namespace exios {
${Object.entries(TYPE_EXPORTS)
  .map(([n, [decl, use]]) => `  type ${n}${decl} = Pkg.${n}${use};`)
  .join('\n')}
}
export = exios;
`;

const browser = { target: 'es2022', platform: 'neutral', clean: false } as const;
const node = { target: 'node20', platform: 'node', clean: false } as const;
// Replace the CJS namespace object with the callable instance itself.
const cjsFooter = { js: 'module.exports = module.exports.default;' };

// `npm run build` empties dist first (the configs build in parallel, so none may clean).
// Browser build (index.js / index.cjs): xhr + fetch, no node:* imports.
// Node build (index.node.js / index.node.cjs): adds the node:http adapter. Both share index.d.ts / index.d.cts.
export default defineConfig([
  { ...browser, entry: ['src/index.ts'], format: ['esm'], dts: true },
  {
    ...browser,
    entry: { index: 'src/cjs.ts' },
    format: ['cjs'],
    dts: false,
    footer: cjsFooter,
    onSuccess: () => writeFile('dist/index.d.cts', dcts),
  },
  // @indra211/exios/testing and /otel: import the package itself (external), so they share the app's copy.
  {
    ...browser,
    entry: { testing: 'src/testing/index.ts', otel: 'src/otel/index.ts' },
    format: ['esm', 'cjs'],
    external: ['@indra211/exios'],
    splitting: false, // one self-contained file per entry (their shared code is tiny)
    // writes testing / otel .d.ts and .d.cts
    dts: { entry: { testing: 'src/testing/index.ts', otel: 'src/otel/index.ts' } },
  },
  { ...node, entry: { 'index.node': 'src/node.ts' }, format: ['esm'], dts: false },
  { ...node, entry: { 'index.node': 'src/cjs.node.ts' }, format: ['cjs'], dts: false, footer: cjsFooter },
]);
