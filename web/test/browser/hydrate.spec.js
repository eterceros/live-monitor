import { test, expect } from '@playwright/test';
import { mockSnapshot, mockSocket } from './mockBoard.js';

// A finished task arrives reduced in the snapshot: its chat and its lengthened
// card wait for the whole one, and a reconnection does not take it off screen.

const chat = { id: 'main', title: 'Main', busy: false, pending: null, closedAt: null };
const slim = {
  project: 'demo', issue: 7, title: 'Finished work', url: 'https://example.test/7', state: 'done', mode: 'auto', slim: true,
  machine: 'local', hasWorktree: true, branch: 'fix/7', chats: [chat], changeRequests: [], awaitingYou: [], prs: [], demo: 'auto',
};
const { slim: _slim, ...rest } = slim;
const full = { ...rest, chats: [{ ...chat, model: 'opus', messageCount: 0 }], phaseModels: { fix: { model: 'claude-opus-4-1' } } };
const snapshot = (seq) => ({
  type: 'snapshot', seq, tasks: [slim], projects: [{ id: 'demo', name: 'demo' }], activeProject: 'demo', projectChats: [],
  github: {}, project: {}, settings: { maxActiveTasks: 1, ceiling: 10, chatTabs: [] }, models: [], machines: [{ name: 'local' }],
});

async function openBoard(page) {
  const board = { sockets: [], snaps: 0, asked: 0, answer: null };
  await page.addInitScript(() => localStorage.setItem('hfsmon-active-project', 'demo'));
  await mockSocket(page, (ws) => { board.sockets.push(ws); });
  await page.route('**/api/**', (r) => r.fulfill({ json: { chat: [], messages: [] } }));
  await mockSnapshot(page, snapshot(1));
  await page.route('**/api/projects/demo/tasks/7', async (r) => { board.asked += 1; await board.answer(r); });
  board.errors = [];
  page.on('pageerror', (e) => board.errors.push(e.message));
  return board;
}

const card = (page) => page.locator('[id="card-demo#7"]');

test('the chat of a reduced task waits, then opens, and survives a reconnection', async ({ page }) => {
  const board = await openBoard(page);
  let release;
  const gate = new Promise((r) => { release = r; });
  board.answer = async (r) => { await gate; await r.fulfill({ json: { task: full, seq: 1 } }); };
  await page.goto('/');
  await expect(card(page)).toBeVisible();
  expect(board.asked).toBe(0);

  await card(page).locator('.tcw-chat').click();
  await expect(page.locator('.side .sp-note .spinner')).toBeVisible();
  await expect(page.locator('.subpanel-chat')).toHaveCount(0);
  release();
  const box = page.locator('.subpanel-chat textarea').first();
  await box.fill('half written');
  expect(board.asked).toBe(1);

  await box.evaluate((el) => { el.dataset.same = 'yes'; });
  await board.sockets.at(-1).close();
  await expect.poll(() => board.asked, { timeout: 15_000 }).toBe(2);
  await expect(box).toHaveValue('half written');
  await expect(box).toHaveAttribute('data-same', 'yes');
  expect(board.errors).toEqual([]);
});

test('a failure shows in the lengthened card, is not repeated, and can be retried', async ({ page }) => {
  const board = await openBoard(page);
  board.answer = (r) => r.fulfill({ status: 500, json: { error: 'boom' } });
  await page.goto('/');
  await card(page).locator('.ui-expand').click();
  const alert = card(page).locator('.sp-note[role="alert"]');
  await expect(alert).toContainText('boom');
  await page.waitForTimeout(500);
  expect(board.asked).toBe(1);
  board.answer = (r) => r.fulfill({ json: { task: full, seq: 1 } });
  await alert.locator('button').click();
  await expect(alert).toHaveCount(0);
  await expect(card(page).locator('.tc-chips')).toContainText('claude-opus-4-1');
  expect(board.asked).toBe(2);
  expect(board.errors).toEqual([]);
});

test('after a reconnection, a reload that fails says the data may be out of date', async ({ page }, info) => {
  const board = await openBoard(page);
  await page.goto('/');
  await expect(card(page)).toBeVisible();
  const note = page.locator('.bd-wrap > .board-search-hint');
  await expect(note).toHaveCount(0);
  let down = true;
  await page.route('**/api/tasks', (r) => (down ? r.fulfill({ status: 502, body: 'bad gateway' }) : r.fallback()));
  await board.sockets.at(-1).close();
  await expect(note).toBeVisible({ timeout: 15_000 });
  await expect(note).toHaveText(/out of date|desactualizados/);
  await expect(card(page)).toBeVisible();
  await page.screenshot({ path: info.outputPath('stale.png') });
  down = false;
  await expect(note).toHaveCount(0, { timeout: 15_000 });
  expect(board.errors).toEqual([]);
});

test('an answer that is not the task says so in words, not «HTTP 200»', async ({ page }) => {
  const board = await openBoard(page);
  board.answer = (r) => r.fulfill({ contentType: 'text/html', body: '<html>sign in</html>' });
  await page.goto('/');
  await card(page).locator('.ui-expand').click();
  const alert = card(page).locator('.sp-note[role="alert"]');
  await expect(alert).toContainText(/proxy/);
  await expect(alert).not.toContainText('HTTP');
  board.answer = (r) => r.abort('connectionreset');
  await alert.locator('button').click();
  await expect(alert).toContainText(/connection was lost|conexión se cortó/);
  expect(board.errors).toEqual([]);
});

test('a refusal while a chat is open leaves the page and its messages', async ({ page }) => {
  const board = await openBoard(page);
  board.answer = (r) => r.fulfill({ json: { task: full, seq: 1 } });
  let refused = 0;
  await page.route('**/api/projects/demo/tasks/7/chat?*', (r) => (board.sockets.length > 1
    ? (refused += 1, r.fulfill({ status: 401, json: { error: 'token' } }))
    : r.fulfill({ json: { chat: [{ id: 'm1', role: 'assistant', text: 'said before', ts: '2026-09-24T00:00:00.000Z' }] } })));
  await page.goto('/');
  await card(page).locator('.tcw-chat').click();
  await expect(page.getByText('said before')).toBeVisible();
  await board.sockets.at(-1).close();
  await expect.poll(() => refused, { timeout: 15_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  await expect(page.getByText('said before')).toBeVisible();
  await expect(card(page)).toBeVisible();
  expect(board.errors).toEqual([]);
});
