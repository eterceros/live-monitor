// The accessibility check's window in every language: asks for pages, runs,
// and reads the report. The API is answered here; no browser check runs.
import { test, expect } from '@playwright/test';
import { LOCALES, applyLocale, fill, strings } from '../../src/i18n/index.js';

const place = { page: '/', selector: 'button.x', html: '<button class="x">', messages: ['no text'], sizes: ['phone', 'desktop'], shot: null, status: 'new' };
const report = {
  id: 'r1', at: '2026-12-27T10:00:00.000Z', axe: '4.14.1', browser: '1', sizes: ['phone', 'desktop'],
  helps: { 'button-name': { en: 'Buttons must have discernible text' } },
  pages: [{ page: '/', size: 'phone', outcome: 'ok' }, { page: '/', size: 'desktop', outcome: 'ok' }, { page: '/me', size: 'phone', outcome: 'login', landed: '/in' }],
  causes: [
    { key: 'button-name|', rule: 'button-name', impact: 'critical', helpUrl: 'https://example.invalid/b', criteria: ['4.1.2'], bestPractice: false, contrast: null, total: 1, fresh: 1, places: [place] },
    { key: 'color-contrast|x', rule: 'color-contrast', impact: 'serious', helpUrl: 'https://example.invalid/c', criteria: ['1.4.3'], bestPractice: false, contrast: { fg: '#aaaaaa', bg: '#ffffff', ratio: 2.32, needed: 4.5 }, total: 1, fresh: 0, places: [{ ...place, selector: 'p', status: 'same' }] },
  ],
  review: [], solved: [], comparison: { with: 'r0', at: '2026-12-27T09:00:00.000Z', pages: ['/'], new: 1, same: 1, solved: 0 },
};
const idle = { busy: false, progress: null, live: true, main: 'web', pages: [], qaPages: ['/a', '/b'], error: null, axe: '4.14.1', report: null, unreadable: false };

for (const lang of LOCALES) {
  test(`${lang}: pages, run, report`, async ({ page }) => {
    applyLocale(lang);
    const t = strings().a11y;
    let state = idle;
    let sent = null;
    await page.route('**/api/projects/app/tasks/5/a11y', (r) => r.fulfill({ json: state }));
    await page.route('**/api/projects/app/tasks/5/a11y/run', (r) => {
      sent = r.request().postDataJSON();
      state = { ...idle, pages: sent.pages, report };
      return r.fulfill({ json: { ...idle, busy: true, progress: { done: 1, total: 4 } } });
    });
    await page.goto(`/test/browser/a11y.html?lang=${lang}`);
    const box = page.getByLabel(t.pagesLabel);
    await expect(box).toHaveValue('/');
    await expect(page.getByText(t.limitsTitle)).toBeVisible();
    await expect(page.getByText(t.ai)).toBeVisible();
    await page.getByRole('button', { name: fill(t.useQa.other, { n: 2 }) }).click();
    await expect(box).toHaveValue('/a\n/b');
    await page.getByRole('button', { name: t.run }).click();
    await expect(page.getByRole('status')).toHaveText(fill(t.progress, { done: 1, total: 4 }));
    expect(sent).toEqual({ pages: ['/a', '/b'], language: lang });

    await expect(page.getByText(t.family.name.title)).toBeVisible();
    await expect(page.getByText(t.family.name.fix)).toBeVisible();
    await expect(page.getByText(fill(t.contrast, { fg: '#aaaaaa', bg: '#ffffff', ratio: 2.32, needed: 4.5 }))).toBeVisible();
    await expect(page.getByText(fill(t.compared, { fresh: 1, solved: 0, same: 1 }))).toBeVisible();
    await expect(page.getByText(t.notChecked)).toBeVisible();
    await expect(page.getByRole('link', { name: fill(t.ruleLink, { rule: 'button-name' }) })).toHaveAttribute('href', 'https://example.invalid/b');
    await expect(page.getByRole('button', { name: t.rerun })).toBeEnabled();
  });
}

test('with the app down it cannot run and offers to start it; a refusal is announced', async ({ page }) => {
  applyLocale('en');
  const t = strings().a11y;
  await page.route('**/api/projects/app/tasks/5/a11y', (r) => r.fulfill({ json: { ...idle, live: false, main: null } }));
  await page.goto('/test/browser/a11y.html?lang=en&down=1');
  await expect(page.getByText(t.appDown)).toBeVisible();
  await expect(page.getByRole('button', { name: t.run })).toBeDisabled();
  await expect(page.getByRole('button', { name: strings().card.env.startApp })).toBeEnabled();

  await page.route('**/api/projects/app/tasks/5/a11y/run', (r) => r.fulfill({ status: 400, json: { error: 'm', code: 'a11y_foreign_page', detail: 'https://x.invalid/' } }));
  await page.goto('/test/browser/a11y.html?lang=en');
  await page.getByRole('button', { name: t.run }).click();
  await expect(page.getByRole('alert')).toHaveText(fill(t.errors.a11y_foreign_page, { detail: 'https://x.invalid/' }));
});
