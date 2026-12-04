import { test, expect } from '@playwright/test';

// The chat's look (design canvas, direction A) and «Responder», against the
// real panel mounted by panel.jsx with /api mocked.

const MESSAGES = [
  { id: 'u1', role: 'user', text: 'Why does the test fail on Linux?', ts: '2026-12-04T10:02:00' },
  { id: 'a1', role: 'assistant', text: '<voz>Short summary.</voz>\n\nThe bug is in **how** the group is awaited.', ts: '2026-12-04T10:03:00' },
];

async function mount(page, messages = MESSAGES) {
  await page.routeWebSocket('**/ws', () => {});
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/chat')) return route.fulfill({ json: { chat: messages } });
    return route.fulfill({ json: {} });
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/test/browser/panel.html');
  await expect(page.locator('.cb-claude')).toHaveCount(1);
  return errors;
}

test('your messages and Claude\'s do not look alike', async ({ page }) => {
  const errors = await mount(page);
  const look = await page.evaluate(() => {
    const pick = (sel) => { const s = getComputedStyle(document.querySelector(sel)); return { bg: s.backgroundColor, shadow: s.boxShadow }; };
    return { user: pick('.cb-user'), claude: pick('.cb-claude') };
  });
  expect(look.user.bg).not.toBe(look.claude.bg);
  expect(look.user.shadow).toMatch(/inset/);
  expect(look.claude.shadow).toMatch(/inset/);
  expect(look.user.shadow).not.toBe(look.claude.shadow);
  expect(errors).toEqual([]);
});

test('«Responder» quotes the message, sends the quote with the text, and the chip goes away', async ({ page }) => {
  await mount(page);
  const claude = page.locator('.cb-msg').filter({ has: page.locator('.cb-claude') });
  const reply = claude.locator('.cb-reply');
  await expect(reply).toHaveCSS('opacity', '0');
  await claude.hover();
  await expect(reply).toHaveCSS('opacity', '1');
  await reply.click();
  const chip = page.locator('.cp-quote');
  await expect(chip).toContainText('Claude');
  // The spoken summary is not quoted; the visible text is.
  await expect(chip.locator('.cp-quote-excerpt')).toHaveText('The bug is in how the group is awaited.');
  await expect(page.locator('textarea.cp-input')).toBeFocused();
  await page.locator('textarea.cp-input').fill('And on macOS?');
  await page.locator('textarea.cp-input').press('Enter');
  const sent = await page.evaluate(() => window.harnessLog);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toMatch(/^> Claude · \d\d:\d\d:\n> The bug is in how the group is awaited\.\n\nAnd on macOS\?$/);
  await expect(chip).toHaveCount(0);
});

test('the ✕ drops the quote; a command goes out without it and keeps it', async ({ page }) => {
  await mount(page);
  const mine = page.locator('.cb-msg--user');
  await mine.hover();
  await mine.locator('.cb-reply').click();
  await expect(page.locator('.cp-quote')).toContainText('Why does the test fail on Linux?');
  await page.locator('textarea.cp-input').fill('/help');
  await page.locator('textarea.cp-input').press('Enter');
  // The command menu may take the first Enter; send until it is out.
  await expect.poll(async () => {
    const log = await page.evaluate(() => window.harnessLog);
    if (!log.length) await page.locator('textarea.cp-input').press('Enter');
    return log.map((e) => e.text);
  }).toEqual(['/help']);
  await expect(page.locator('.cp-quote')).toHaveCount(1);
  await page.locator('.cp-quote button').click();
  await expect(page.locator('.cp-quote')).toHaveCount(0);
});

test('a sent reply shows its quote inside your bubble', async ({ page }) => {
  await mount(page, [...MESSAGES, { id: 'u2', role: 'user', text: '> Claude · 10:03:\n> The bug is in how the group is awaited.\n\nAnd on macOS?', ts: '2026-12-04T10:05:00' }]);
  const quote = page.locator('.cb-user .cb-quote');
  await expect(quote).toHaveCount(1);
  await expect(quote.locator('.cb-quote-who')).toHaveText('Claude · 10:03');
  await expect(page.locator('.cb-user').last()).toContainText('And on macOS?');
  await expect(page.locator('.cb-user').last()).not.toContainText('> Claude');
});

test('the active chat tab is accent-tinted with a bar on top', async ({ page }) => {
  await mount(page);
  const tab = page.locator('.chat-tab.is-active');
  await expect(tab).toHaveCount(1);
  const shadow = await tab.evaluate((n) => getComputedStyle(n).boxShadow);
  expect(shadow).toMatch(/0px 3px 0px 0px inset/);
  await page.screenshot({ path: process.env.LIVEMON_SHOT ?? 'test-results/chat-look.png', fullPage: true });
});
