import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';

// Browsers to run: EXIOS_BROWSERS=chromium,firefox,webkit (default chromium,webkit).
// Firefox is opt-in because Playwright's Firefox build fails to launch on some macOS versions
// ("Could not find profile folder"); run it with `npm run test:browser:all` where it works (e.g. Linux/CI).
const browsers = (process.env.EXIOS_BROWSERS ?? 'chromium,webkit')
  .split(',')
  .map((b) => b.trim())
  .filter(Boolean) as ('chromium' | 'firefox' | 'webkit')[];

export default defineConfig({
  test: {
    include: ['test/browser/**/*.test.ts'],
    globalSetup: 'test/browser/globalSetup.ts',
    browser: {
      enabled: true,
      provider: playwright(),
      instances: browsers.map((browser) => ({ browser })),
      headless: true,
    },
  },
});
