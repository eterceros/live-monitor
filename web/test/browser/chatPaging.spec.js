import { test, expect } from '@playwright/test';

// A long chat opens on its newest messages: the earlier ones, and the output of
// each command, are asked for when the person wants them.
const text = (n) => ({ id: `m${n}`, role: n % 2 ? 'user' : 'assistant', text: `message ${n}`, ts: '2026-12-04T10:00:00' });
const range = (from, to) => Array.from({ length: to - from }, (_, k) => text(from + k));
const turn = {
  id: 'turn', role: 'activity', ts: '2026-12-04T10:00:00', dropped: 0,
  items: [{ id: 'b1', kind: 'bash', name: 'Bash', summary: 'npm test', status: 'done', endedAt: '2026-12-04T10:00:01', cold: true, lazy: true }],
};
const pinned = { id: 'bg', role: 'activity', ts: '2026-12-04T09:00:00', dropped: 0, items: [{ id: 's', kind: 'bash', name: 'Bash', summary: 'long build', command: 'make', status: 'running', background: true, startedAt: '2026-12-04T09:00:00' }] };

async function open(page, { hold } = {}) {
  const asked = [];
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/activity/b1/detail')) return route.fulfill({ json: { detail: { command: 'npm test', output: 'all green' } } });
    if (!url.pathname.endsWith('/chat')) return route.fulfill({ json: {} });
    const before = url.searchParams.get('before');
    asked.push(url.search);
    if (hold) await hold;
    return route.fulfill({ json: before
      ? { chat: [...range(0, 10), pinned, ...range(10, 60)], earlier: { count: 0, pinned: [], paths: [] } }
      : { chat: [...range(60, 120), turn], earlier: { count: 61, pinned: [{ at: 10, message: pinned }], paths: [] } } });
  });
  await page.goto('/test/browser/panel.html');
  // The harness page lets the panel grow; on the board the thread scrolls inside it.
  await page.addStyleTag({ content: '.subpanel-chat { height: 700px; display: flex; flex-direction: column; }' });
  return asked;
}

test('while it loads it says so, not that the chat is empty', async ({ page }) => {
  let release;
  await open(page, { hold: new Promise((r) => { release = r; }) });
  const line = page.locator('.cp-empty');
  await expect(line).toHaveText(/Cargando mensajes|Loading messages/);
  release();
  await expect(page.getByText('message 119')).toBeVisible();
  await expect(line).toHaveCount(0);
});

test('earlier messages come in above without moving what is being read', async ({ page }) => {
  const asked = await open(page);
  const thread = page.locator('.cp-messages');
  await expect(page.locator('#act-turn')).toBeInViewport();
  expect(await thread.evaluate((el) => [el.scrollHeight > el.clientHeight * 2, Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) < 80])).toEqual([true, true]);
  await expect(page.locator('#act-bg')).toHaveCount(1);
  const button = page.locator('.cp-earlier');
  await expect(button).toContainText('60');
  await button.scrollIntoViewIfNeeded();
  const first = page.getByText('message 60', { exact: true });
  const was = (await first.boundingBox()).y;
  await button.click();
  await expect(page.getByText('message 59', { exact: true })).toBeAttached();
  await expect(button).toHaveCount(0);
  expect(Math.abs((await first.boundingBox()).y - was)).toBeLessThan(3);
  expect(asked.at(-1)).toContain('before=m60');
  await expect(page.locator('#act-bg')).toHaveCount(1);
});

test('the output of a finished command arrives when its row is opened', async ({ page }) => {
  await open(page);
  await page.locator('#act-turn .ac-head').click();
  await expect(page.getByText('all green')).toHaveCount(0);
  await page.locator('#act-turn .ac-item .ac-line').click();
  await expect(page.getByText('all green')).toBeVisible();
});
