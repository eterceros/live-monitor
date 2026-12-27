import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// The colour theme (theme.js + tokens.css): applied on <html data-theme>
// before React renders, from the choice stored in this browser. Same mocks as
// app.spec.js: /api answers 503 and /ws is idle, so no real board is reached.

const mock = async (page) => {
  await mockSocket(page);
  await page.route('**/api/**', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));
};

/** Relative luminance-ish: the mean of the body's background RGB channels. */
const bodyBrightness = (page) => page.evaluate(() => {
  const [r, g, b] = getComputedStyle(document.body).backgroundColor.match(/\d+/g).map(Number);
  return (r + g + b) / 3;
});

test('dark is the default', async ({ page }) => {
  await mock(page);
  await page.goto('/');
  await expect(page.locator('#root')).not.toBeEmpty();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  expect(await bodyBrightness(page)).toBeLessThan(40);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark');
});

test('a stored «light» is applied before load, with a light body and theme-color', async ({ page }) => {
  await mock(page);
  await page.addInitScript(() => localStorage.setItem('hfsmon-theme', JSON.stringify('light')));
  await page.goto('/');
  await expect(page.locator('#root')).not.toBeEmpty();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  expect(await bodyBrightness(page)).toBeGreaterThan(220);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('light');
  expect(await page.locator('meta[name="theme-color"]').getAttribute('content')).toBe('#ffffff');
});

test('«system» follows prefers-color-scheme, live', async ({ page }) => {
  await mock(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => localStorage.setItem('hfsmon-theme', JSON.stringify('system')));
  await page.goto('/');
  await expect(page.locator('#root')).not.toBeEmpty();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  expect(await bodyBrightness(page)).toBeGreaterThan(220);
});
