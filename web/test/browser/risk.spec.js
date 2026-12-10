// The double confirmation in every language the board has: a language added
// later is covered without touching this file.
import { test, expect } from '@playwright/test';
import { LOCALES, applyLocale, strings } from '../../src/i18n/index.js';
import { typedWord } from '../../src/riskWord.js';

const textsOf = (lang) => { applyLocale(lang); return strings().card.risk; };

for (const lang of LOCALES) {
  test(`${lang}: a harmful request takes two gestures, the second typing its word`, async ({ page }) => {
    const t = textsOf(lang);
    expect(t.word.trim()).not.toBe('');
    expect(typedWord(t.word.toLocaleLowerCase(lang), t.word, lang)).toBe(true);
    await page.goto(`/test/browser/risk.html?lang=${lang}`);
    const open = () => page.getByRole('button', { name: t.anyway }).click();
    const confirm = page.getByRole('button', { name: t.confirm });
    const dialog = page.getByRole('alertdialog');

    // Enter right after opening lands on the safe button: nothing is accepted.
    await open();
    await expect(page.getByRole('button', { name: t.refuse })).toBeFocused();
    await page.waitForTimeout(350);
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();

    await open();
    await page.waitForTimeout(350);
    await page.getByRole('button', { name: t.understand }).press('Enter');
    await expect(confirm).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await open();
    await page.getByRole('button', { name: t.understand }).click();
    await expect(confirm).toBeDisabled();
    const input = page.locator('#risk-word');
    await input.fill(`${t.word}x`);
    await expect(confirm).toBeDisabled();
    await input.fill(t.word.toLocaleLowerCase(lang));
    await expect(confirm).toBeEnabled();
    await page.waitForTimeout(350);
    await input.press('Enter');
    await confirm.press('Enter');
    await expect(page.locator('#log')).toHaveText('');
    await confirm.click();
    await expect(page.locator('#log')).toHaveText('accepted 7');
    await expect(dialog).toBeHidden();
    if (process.env.RISK_SHOTS) {
      await open();
      await page.screenshot({ path: `${process.env.RISK_SHOTS}/risk-${lang}-1.png` });
      await page.getByRole('button', { name: t.understand }).click();
      await page.screenshot({ path: `${process.env.RISK_SHOTS}/risk-${lang}-2.png` });
    }
  });
}
