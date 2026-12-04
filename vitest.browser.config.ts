import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';
import { webdriverio } from '@vitest/browser-webdriverio';

// Browsers to run: EXIOS_BROWSERS=chromium,firefox,webkit,edge,safari (default chromium,webkit).
// - chromium / firefox / webkit: Playwright's bundled engines (headless, run anywhere incl. CI).
// - edge:   the real Microsoft Edge app installed on this machine (Playwright channel "msedge").
// - safari: EXPERIMENTAL, not working yet: the Safari session opens but the test page never connects back
//           to Vitest ("Failed to connect to the browser session"). Real Safari app via safaridriver.
//           One-time setup: `safaridriver --enable` (asks for your password), and in Safari turn on
//           Settings > Advanced > "Show features for web developers", then Develop > "Allow Remote Automation".
// Firefox is opt-in because Playwright's Firefox build fails to launch on some macOS versions
// ("Could not find profile folder"); run it with `npm run test:browser:all` where it works (e.g. Linux/CI).
type Name = 'chromium' | 'firefox' | 'webkit' | 'edge' | 'safari';

const browsers = (process.env.EXIOS_BROWSERS ?? 'chromium,webkit')
  .split(',')
  .map((b) => b.trim())
  .filter(Boolean) as Name[];

const playwrightInstances = browsers
  .filter((b) => b !== 'safari')
  .map((b) =>
    b === 'edge'
      ? { browser: 'chromium', name: 'edge', provider: playwright({ launchOptions: { channel: 'msedge' } }) }
      : { browser: b },
  );

const shared = {
  include: ['test/browser/**/*.test.ts'],
  globalSetup: 'test/browser/globalSetup.ts',
};

// Vitest needs one provider per project: Playwright browsers in one, WebDriver (Safari) in another.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@indra211\/exios$/, replacement: new URL('./src/index.ts', import.meta.url).pathname },
      { find: /^@indra211\/exios\/testing$/, replacement: new URL('./src/testing/index.ts', import.meta.url).pathname },
      { find: /^@indra211\/exios\/otel$/, replacement: new URL('./src/otel/index.ts', import.meta.url).pathname },
    ],
  },
  test: {
    projects: [
      ...(playwrightInstances.length
        ? [
            {
              test: {
                ...shared,
                name: 'playwright',
                browser: {
                  enabled: true,
                  provider: playwright(),
                  instances: playwrightInstances,
                  headless: true,
                },
              },
            },
          ]
        : []),
      ...(browsers.includes('safari')
        ? [
            {
              test: {
                ...shared,
                name: 'safari',
                browser: {
                  enabled: true,
                  provider: webdriverio(),
                  instances: [{ browser: 'safari' as const }],
                  headless: false, // safaridriver cannot run headless
                },
              },
            },
          ]
        : []),
    ],
  },
});
