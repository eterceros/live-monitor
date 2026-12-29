import { defineConfig, devices } from '@playwright/test';
import { usePerformanceCores } from '../tools/test/cores.mjs';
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

// Windows keeps a run started from a background shell on the efficiency cores.
// When those are busy, Chromium's lowest-priority threads never get a turn, the
// network service does not create the next browser context, and `page.goto` waits
// its whole timeout with no request sent. The dev server, the workers and their
// browsers inherit this mask; no Windows setting changes. Workers load this file
// again, so the variable keeps it to the first load. stdout may be a JSON report.
// With ten workers on the twelve threads left, the same threads starved again when
// something else was busy, so the workers are half of the processors the run keeps
// (as Playwright does with all of them).
if (!process.env.LIVEMON_BROWSER_TEST_CORES) {
  process.env.LIVEMON_BROWSER_TEST_CORES = String(await usePerformanceCores({ log: (line) => process.stderr.write(`${line}\n`) }));
}
const cores = Number(process.env.LIVEMON_BROWSER_TEST_CORES);

export default defineConfig({
  testDir: 'test/browser',
  fullyParallel: true,
  // Playwright takes half of all the processors; limited to some, half of those.
  workers: cores ? Math.max(1, Math.floor(cores / 2)) : undefined,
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
