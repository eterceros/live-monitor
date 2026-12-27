import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// Smoke test of the whole board in a browser, with no server behind it: React
// mounts, the lucide icons render and nothing throws. /api answers 503 and /ws
// is an idle mock, so the test never reaches a board running on this machine.

test('the board mounts with icons and no page errors when the server is down', async ({ page, baseURL }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const outside = [];
  page.on('request', (r) => { if (!r.url().startsWith(baseURL)) outside.push(r.url()); });
  await mockSocket(page);
  await page.route('**/api/**', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));

  await page.goto('/');
  await expect(page.locator('#root svg.lucide').first()).toBeVisible();
  await expect(page.locator('#root')).not.toBeEmpty();
  // let the first polls and effects run
  await page.waitForTimeout(1500);
  expect(await page.locator('#root svg.lucide').count()).toBeGreaterThan(5);
  expect(errors).toEqual([]);
  expect(outside).toEqual([]);
});
