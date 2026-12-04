import { defineConfig, devices } from '@playwright/test';

// Browser tests for the code that only behaves for real in a browser: the
// document viewer's sanitizing (DOMPurify), markdown (marked) and diagrams
// (mermaid). They run against the Vite dev server, which serves the harness
// page in test/browser/ next to the app; `vite build` never includes it.
// The port sits in the local board's e2e range; override it when it is taken.
const port = Number(process.env.LIVEMON_BROWSER_TEST_PORT) || 19391;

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
