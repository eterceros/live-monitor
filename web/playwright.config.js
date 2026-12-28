import { defineConfig, devices } from '@playwright/test';
import { freePort } from './test/browser/port.mjs';

// Browser tests for the code that only behaves for real in a browser: the
// document viewer's sanitizing (DOMPurify), markdown (marked) and diagrams
// (mermaid). They run against the Vite dev server, which serves the harness
// page in test/browser/ next to the app; `vite build` never includes it.
// The port is a free one, chosen per worktree so that two agents never collide;
// LIVEMON_BROWSER_TEST_PORT fixes it. Playwright loads this file again in every
// worker, so the choice travels in that variable. Chromium is not downloaded by
// `npm ci`: run `npx playwright install chromium` once per machine.
process.env.LIVEMON_BROWSER_TEST_PORT ||= String(await freePort(import.meta.dirname));
const port = Number(process.env.LIVEMON_BROWSER_TEST_PORT);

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
