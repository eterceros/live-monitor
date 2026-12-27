import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// Each machine's colour on the cards: three machines, three different bars and chips.
for (const theme of ['dark', 'light']) {
  test(`cards on different machines carry different colours (${theme})`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript((th) => localStorage.setItem('hfsmon-theme', JSON.stringify(th)), theme);
    await mockSocket(page);
    await page.route('**/api/**', (r) => r.fulfill({ json: {} }));
    await page.goto('/test/browser/panel.html?mount=cards');
    const chips = page.locator('.tc-machine-chip');
    await expect(chips).toHaveText(['local', 'dev-worker1', 'msi']);
    const bars = await page.locator('.tc.tc-machine').evaluateAll((cards) => cards.map((c) => getComputedStyle(c, '::before').backgroundColor));
    expect(new Set(bars).size).toBe(3);
    for (const b of bars) expect(b).not.toMatch(/rgba\(0, 0, 0, 0\)/);
    await page.screenshot({ path: test.info().outputPath(`machines-${theme}.png`) });
    expect(errors).toEqual([]);
  });
}
