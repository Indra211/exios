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

const shared = { target: 'es2022', platform: 'neutral', clean: false } as const;

// `npm run build` empties dist first (two configs build in parallel, so neither may clean).
export default defineConfig([
  { ...shared, entry: ['src/index.ts'], format: ['esm'], dts: true },
  {
    ...shared,
    entry: { index: 'src/cjs.ts' },
    format: ['cjs'],
    dts: false,
    // Replace the namespace object with the callable instance itself.
    footer: { js: 'module.exports = module.exports.default;' },
    onSuccess: () => writeFile('dist/index.d.cts', dcts),
  },
]);
