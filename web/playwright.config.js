import { defineConfig, devices } from '@playwright/test';

// Browser tests for the code that only behaves for real in a browser: the
// document viewer's sanitizing (DOMPurify), markdown (marked) and diagrams
// (mermaid). They run against the Vite dev server, which serves the harness
// page in test/browser/ next to the app; `vite build` never includes it.
// The port stays outside the boards' stack and e2e ranges; override it with
// LIVEMON_BROWSER_TEST_PORT when it is taken. Chromium is not downloaded by
// `npm ci`: run `npx playwright install chromium` once per machine.
const port = Number(process.env.LIVEMON_BROWSER_TEST_PORT) || 18391;

export default defineConfig({
  testDir: 'test/browser',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    ...devices['Desktop Chrome'],
  },
  webServer: {
    command: `npx vite --config test/browser/vite.config.js --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}/test/browser/harness.html`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
