import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => { await page.goto('/test/browser/dialogKeys.html'); });

const opener = (page, name) => page.getByRole('button', { name, exact: true });
// An Enter right on top of the opening is ignored, as the one that opened it.
const settle = (page) => page.waitForTimeout(350);

test('Enter accepts a confirmation, ringed, and focus returns to the opener', async ({ page }) => {
  await opener(page, 'ask').press('Enter');
  const primary = page.getByRole('button', { name: 'Delete' });
  await expect(primary).toBeFocused();
  await expect(primary).toHaveCSS('outline-style', 'solid');
  await settle(page);
  await page.keyboard.press('Enter');
  await expect(page.locator('#log')).toHaveText('yes');
  await expect(opener(page, 'ask')).toBeFocused();
});

test('a held Enter does not confirm; Tab stays inside; Enter on Cancel cancels', async ({ page }) => {
  await opener(page, 'ask').focus();
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.locator('#log')).toHaveText('');
  await settle(page);
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement.closest('.modal')))).toBe(true);
  }
  await page.locator('.modal-foot button').first().press('Enter');
  await expect(page.locator('#log')).toHaveText('null');
});

test('an unasked confirmation ignores Enter; Escape still closes it', async ({ page }) => {
  await opener(page, 'unasked').click();
  await expect(page.getByRole('dialog')).toBeFocused();
  await settle(page);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Control+Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#log')).toHaveText('null');
});

test('Enter in an input submits; in a textarea only Ctrl+Enter does', async ({ page }) => {
  await opener(page, 'form').click();
  await settle(page);
  await page.getByLabel('body').press('Enter');
  await expect(page.getByLabel('body')).toHaveValue('\n');
  await page.getByLabel('name').dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  await expect(page.locator('#log')).toHaveText('');
  await page.getByLabel('name').press('Enter');
  await expect(page.locator('#log')).toHaveText('sent');
  await opener(page, 'form').click();
  await settle(page);
  await page.getByLabel('body').press('Control+Enter');
  await expect(page.locator('#log')).toHaveText('sent,sent');
});

test('the publish gate starts on No', async ({ page }) => {
  await opener(page, 'publish').click();
  await settle(page);
  await page.keyboard.press('Enter');
  await expect(page.locator('#log')).toHaveText('No');
});

test('on a phone the close button sits in the top right corner', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await opener(page, 'form').click();
  const close = await page.locator('.dlg-close').boundingBox();
  expect(close.width).toBe(44);
  expect(390 - (close.x + close.width)).toBeLessThanOrEqual(8);
});
