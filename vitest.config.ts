import { defineConfig } from 'vitest/config';

// `@indra211/exios/testing` imports the package itself: point it at the sources under test.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@indra211\/exios$/, replacement: new URL('./src/node.ts', import.meta.url).pathname },
      { find: /^@indra211\/exios\/testing$/, replacement: new URL('./src/testing/index.ts', import.meta.url).pathname },
      { find: /^@indra211\/exios\/otel$/, replacement: new URL('./src/otel/index.ts', import.meta.url).pathname },
    ],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: ['test/browser/**', 'test/dist.test.ts', 'node_modules/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      thresholds: { lines: 90 },
    },
  },
});
