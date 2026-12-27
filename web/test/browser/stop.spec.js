import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// «Detener»: the red button of a running task, its confirmation, the call it
// makes, and a stopped task that says so without the red failure wording.
async function open(page, mount = '') {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const stops = [];
  await mockSocket(page);
  await page.route('**/api/**', (r) => {
    if (r.request().method() === 'POST' && /\/tasks\/\d+\/stop$/.test(r.request().url())) {
      stops.push(new URL(r.request().url()).pathname);
      return r.fulfill({ json: { ok: true, stopping: true } });
    }
    if (new URL(r.request().url()).pathname.endsWith('/chat')) return r.fulfill({ json: { chat: [] } });
    return r.fulfill({ json: {} });
  });
  await page.goto(`/test/browser/stop.html${mount}`);
  return { errors, stops };
}

test('the running card offers a red «Detener» that asks first and then stops the task', async ({ page }) => {
  const { errors, stops } = await open(page);
  const stop = page.locator('#running .tc-foot button', { hasText: 'Detener' });
  await expect(stop).toBeVisible();
  await expect(stop).toHaveClass(/btn-danger/);

  // Cancelling sends nothing.
  await stop.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('¿Detener #7?');
  await expect(dialog).toContainText('los tests e2e');
  await dialog.getByRole('button', { name: 'Dejarla seguir' }).click();
  await expect(dialog).toHaveCount(0);
  expect(stops).toEqual([]);

  await stop.click();
  await page.getByRole('dialog').getByRole('button', { name: /^Detener/ }).click();
  await expect.poll(() => stops).toEqual(['/api/projects/demo/tasks/7/stop']);
  expect(errors).toEqual([]);
});

test('a stopped card says «Detenida en el fix», neutral, and still offers Reintentar', async ({ page }) => {
  const { errors } = await open(page);
  const card = page.locator('#stopped .tc');
  await expect(card).toContainText('Detenida en el fix');
  await expect(card).not.toHaveClass(/tc-error\b/);
  await expect(card.locator('.tc-error-block')).toHaveCount(0);
  await expect(card.locator('.tc-foot button', { hasText: 'Reintentar' })).toBeVisible();
  await expect(card.locator('button', { hasText: 'Detener' })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('stop-cards.png') });
  expect(errors).toEqual([]);
});

test('the chat panel of a running task has «Detener» next to its state', async ({ page }) => {
  const { errors, stops } = await open(page, '?mount=chat');
  const stop = page.locator('.cp-head-meta button', { hasText: 'Detener' });
  await expect(stop).toBeVisible();
  await stop.click();
  await page.getByRole('dialog').getByRole('button', { name: /^Detener/ }).click();
  await expect.poll(() => stops).toEqual(['/api/projects/demo/tasks/7/stop']);
  expect(errors).toEqual([]);
});
