import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// The chat's look (design canvas, direction A), «Citar» and «Responder», against the
// real panel mounted by panel.jsx with /api mocked.

const MESSAGES = [
  { id: 'u1', role: 'user', text: 'Why does the test fail on Linux?', ts: '2026-12-04T10:02:00' },
  { id: 'a1', role: 'assistant', text: '<voz>Short summary.</voz>\n\nThe bug is in **how** the group is awaited.', ts: '2026-12-04T10:03:00' },
];

async function mount(page, messages = MESSAGES, claudes = 1) {
  await mockSocket(page);
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/chat')) return route.fulfill({ json: { chat: messages } });
    return route.fulfill({ json: {} });
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/test/browser/panel.html');
  await expect(page.locator('.cb-claude')).toHaveCount(claudes);
  return errors;
}

test('your messages and Claude\'s do not look alike', async ({ page }) => {
  const errors = await mount(page);
  const look = await page.evaluate(() => {
    const pick = (sel) => {
      const s = getComputedStyle(document.querySelector(sel));
      return { bg: s.backgroundColor, top: s.borderTopWidth, left: s.borderLeftWidth, style: s.borderTopStyle, colour: s.borderTopColor };
    };
    return { user: pick('.cb-user'), claude: pick('.cb-claude') };
  });
  expect(look.user.bg).not.toBe(look.claude.bg);
  // Yours: a 2px accent (cyan) border all round. Claude's: a thin border and a 6px bar on the left.
  expect(look.user).toMatchObject({ top: '2px', left: '2px', style: 'solid' });
  expect(look.claude.left).toBe('6px');
  expect(look.claude.top).not.toBe('2px');
  expect(look.user.colour).not.toBe(look.claude.colour);
  expect(errors).toEqual([]);
});

test('«Citar» quotes the message, sends the quote with the text, and the chip goes away', async ({ page }) => {
  await mount(page);
  const claude = page.locator('.cb-msg').filter({ has: page.locator('.cb-claude') });
  // Always there at the foot of Claude's message, with no hover needed.
  const reply = claude.locator('.cb-foot .cb-quote-btn');
  await expect(reply).toHaveCSS('opacity', '1');
  await expect(reply).toContainText('Citar');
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
  // In your own message it stays in the head line, shown on hover.
  await expect(mine.locator('.cb-reply')).toHaveCSS('opacity', '0');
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

test('«Responder» and «Citar» sit side by side at the foot of Claude, grey when nothing seems pending, and «Responder» asks with /pendientes', async ({ page }) => {
  await mount(page);
  const foot = page.locator('.cb-claude').locator('xpath=following-sibling::div[contains(@class,"cb-foot")]');
  const [ask, quote] = [foot.locator('.cb-ask'), foot.locator('.cb-quote-btn')];
  await expect(ask).toContainText('Responder');
  await expect(ask).not.toHaveClass(/cb-btn--hot/);
  const [a, q] = await Promise.all([ask.boundingBox(), quote.boundingBox()]);
  expect(a.height).toBe(30);
  expect(q.height).toBe(30);
  expect(a.x + a.width).toBeLessThan(q.x);
  await ask.click();
  const sent = await page.evaluate(() => window.harnessLog);
  expect(sent.map((e) => e.text)).toEqual(['/pendientes']);
});

test('«Responder» is amber with its own icon and title when the last message waits for you; an older one stays grey and names itself', async ({ page }) => {
  await mount(page, [
    { id: 'a0', role: 'assistant', text: 'Primero decide esto. Dime si lo subo.', ts: '2026-12-04T10:00:00' },
    { id: 'a1', role: 'assistant', text: 'Listo. ¿Lo subo ahora?', ts: '2026-12-04T10:03:00' },
  ], 2);
  const asks = page.locator('.cb-ask');
  await expect(asks).toHaveCount(2);
  await expect(asks.nth(0)).not.toHaveClass(/cb-btn--hot/);
  await expect(asks.nth(1)).toHaveClass(/cb-btn--hot/);
  await expect(asks.nth(1)).toHaveCSS('font-weight', '700');
  await expect(asks.nth(0)).toHaveCSS('font-weight', '600');
  expect(await asks.nth(1).getAttribute('title')).not.toBe(await asks.nth(0).getAttribute('title'));
  await asks.nth(0).click();
  const sent = await page.evaluate(() => window.harnessLog);
  expect(sent.map((e) => e.text)).toEqual(['/pendientes 10:00 Primero decide esto. Dime si lo subo.']);
});

test('a message that is only spoken has both buttons, and «Citar» quotes what was said', async ({ page }) => {
  await mount(page, [{ id: 'a1', role: 'assistant', text: '<voz>Ya está hecho. Dime si lo subo.</voz>', ts: '2026-12-04T10:03:00' }]);
  const msg = page.locator('.cb-msg--claude');
  await expect(msg.locator('.cb-ask')).toHaveClass(/cb-btn--hot/);
  await msg.locator('.cb-quote-btn').click();
  await expect(page.locator('.cp-quote-excerpt')).toHaveText('Ya está hecho. Dime si lo subo.');
});

test('a question released by the chat reads neutral, and «respondida por el chat» with the quote once Claude marked it', async ({ page }) => {
  const card = (id, extra) => ({
    id, role: 'question', status: 'skipped', via: 'chat', ts: '2026-12-04T10:01:00', chatText: 'La rápida',
    questions: [{ question: 'Which approach?', header: 'Approach', multiSelect: false, options: [{ label: 'Fast', description: 'f' }, { label: 'Slow', description: 's' }] }],
    ...extra,
  });
  await mount(page, [card('q1', {}), card('q2', { answeredViaChat: true }), ...MESSAGES]);
  const cards = page.locator('.bubble-question');
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0).locator('.cb-status')).toHaveText('soltada: continuaste por el chat');
  await expect(cards.nth(0)).toContainText('Which approach?');
  await expect(cards.nth(0)).not.toContainText('La rápida');
  await expect(cards.nth(1).locator('.cb-status')).toHaveText('respondida por el chat');
  await expect(cards.nth(1)).toContainText('Which approach?');
  await expect(cards.nth(1).locator('.cb-line--answer')).toHaveText('«La rápida»');
});

test('the active chat tab is accent-tinted with a bar on top', async ({ page }) => {
  await mount(page);
  const tab = page.locator('.chat-tab.is-active');
  await expect(tab).toHaveCount(1);
  const shadow = await tab.evaluate((n) => getComputedStyle(n).boxShadow);
  expect(shadow).toMatch(/0px 3px 0px 0px inset/);
  await page.screenshot({ path: process.env.LIVEMON_SHOT ?? 'test-results/chat-look.png', fullPage: true });
});
