import { defineConfig } from 'vitest/config';

export default defineConfig({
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
