import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// The device and before/after captures of the Browser QA panel, with the panel
// itself mounted and its `/api` answered here.
const STEPS = [
  { id: 'q1', scenario: 'Filter', what: 'Open the list', expect: 'The new title' },
  { id: 'q2', scenario: 'Filter', what: 'Filter by priority', expect: 'Only the high ones' },
];
const shot = (side, variant, name, steps) => {
  const [device, theme] = variant.split('-');
  return { path: `replays/r1/${side}/${variant}/${name}`, name, kind: 'image', steps, side, device, theme };
};
const EVIDENCE = [
  { path: 'results/q1.png', name: 'q1.png', kind: 'image', steps: ['q1'] },
  shot('before', 'phone-light', 'q1.png', ['q1']),
  shot('after', 'phone-light', 'q1.png', ['q1']),
  shot('after', 'phone-light', 'q2.png', ['q2']),
  shot('after', 'tablet-dark', 'q1.png', ['q1']),
];
const ok = { status: 'ok' };
const REPLAY = {
  compare: true, base: { branch: 'main', sha: 'abcdef1234567' }, problem: null,
  variants: [
    { id: 'phone-light', device: 'phone', theme: 'light', before: ok, after: ok },
    { id: 'tablet-dark', device: 'tablet', theme: 'dark', before: { status: 'error', code: 'no_browser', detail: null }, after: { status: 'partial', detail: 'Error: menu' } },
  ],
};
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="393" height="727"><rect width="100%" height="100%" fill="#ccd"/></svg>';

async function open(page, { evidence = EVIDENCE, replay = REPLAY, lang = 'en' } = {}) {
  await mockSocket(page);
  await page.addInitScript((l) => localStorage.setItem('hfsmon-lang', JSON.stringify(l)), lang);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.includes('/qa/evidence/')) return route.fulfill({ contentType: 'image/svg+xml', body: svg });
    if (pathname.endsWith('/qa')) {
      return route.fulfill({ json: {
        browserQa: 'auto', wanted: true, globalOn: true, busy: false, triageCouldTell: true,
        qa: { ui: true, runId: 'r1', plan: { ui: true, steps: STEPS }, evidence, replay, videos: {},
          results: { verdict: 'pass', summary: '', counts: { passed: 2, failed: 0, unverified: 0 }, steps: STEPS.map((s) => ({ id: s.id, status: 'pass', note: '', evidence: [] })) } },
      } });
    }
    return route.fulfill({ json: { runs: [] } });
  });
  await page.goto('/test/browser/carousel.html');
}

test('before and after stand side by side, and a missing before says why', async ({ page }) => {
  await open(page);
  const section = page.getByRole('region', { name: 'Before and after' });
  await expect(section).toContainText('main (abcdef1, before)');
  const [before, after] = await Promise.all(['Before', 'After'].map((s) => section.getByRole('button', { name: `Open q1.png · Phone · Light · ${s} large` }).boundingBox()));
  expect(before.x + before.width).toBeLessThanOrEqual(after.x);
  expect(Math.abs(before.y - after.y)).toBeLessThan(2);
  await expect(section.getByText('No “before”: on the base version the steps stopped before this screen.')).toHaveCount(1);
  // The steps above keep only the session's own captures.
  await expect(page.locator('.qa-steps .qa-shot')).toHaveCount(1);
});

test('the device is chosen with the keyboard, and its problems are said', async ({ page }) => {
  await open(page);
  const pick = page.getByRole('group', { name: 'Device and appearance' });
  await pick.getByRole('button', { name: 'Tablet · Dark' }).focus();
  await page.keyboard.press('Enter');
  await expect(pick.getByRole('button', { name: 'Tablet · Dark' })).toHaveAttribute('aria-pressed', 'true');
  const section = page.getByRole('region', { name: 'Before and after' });
  await expect(section).toContainText('did not finish on this device');
  await expect(section).toContainText('Before: No captures');
  await expect(section.getByText('No “before”: the base version could not be captured.')).toBeVisible();
});

test('the viewer walks one device only and names the side; closing gives the focus back', async ({ page }) => {
  await open(page);
  const first = page.getByRole('button', { name: 'Open q1.png · Phone · Light · After large' });
  await first.click();
  const viewer = page.getByRole('dialog', { name: 'Browser QA evidence' });
  await expect(viewer).toContainText('/ 3');
  await expect(viewer).toContainText('Phone · Light · After');
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(first).toBeFocused();
});

test('a project that chose nothing sees the panel as before', async ({ page }) => {
  await open(page, { evidence: EVIDENCE.slice(0, 1), replay: null });
  await expect(page.locator('.qa-steps .qa-shot')).toHaveCount(1);
  await expect(page.locator('.qa-devices')).toHaveCount(0);
});
