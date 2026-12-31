// A session that went on without its design canvas: the card says so, compact or
// not, on a desktop and on a phone. /api and /ws are mocked: no real board is reached.
import { test, expect } from '@playwright/test';
import { applyLocale, strings } from '../../src/i18n/index.js';
import { mockSnapshot, mockSocket } from './mockBoard.js';

const P = 'demo';
const REASON = 'El conector de Claude Design no respondió a tiempo';
const WARNING = { stage: 'fixing', tool: 'mcp__claude-artifacts__publish_files', reason: REASON, at: '2026-12-01T10:00:00Z' };
const task = (o) => ({
  project: P, issue: 101, title: 'A title long enough to need a second line on a narrow card', url: 'https://example.test/issues/101',
  state: 'local_ready', localReady: { at: '2026-12-01T10:00:00Z', publish: false }, prNumber: null,
  hasWorktree: true, branch: 'fix/101-x', mode: 'auto', machine: 'local', changeRequests: [], awaitingYou: [], ...o,
});
// A completed task is what the board paints as a compact card.
const done = (o) => task({ state: 'done', localReady: null, ...o });

/** The board with one task; `send` pushes a message over the mocked socket. */
async function openCard(page, t) {
  applyLocale('es');
  let socket = null;
  await page.addInitScript(() => localStorage.setItem('hfsmon-lang', '"es"'));
  await mockSocket(page, (ws) => { socket = ws; });
  await page.route('**/api/**', (r) => (new URL(r.request().url()).pathname === '/api/version'
    ? r.fulfill({ status: 404, json: {} }) : r.fulfill({ json: {} })));
  await mockSnapshot(page, {
    tasks: [t], projectChats: [], active: 0,
    settings: { maxActiveTasks: 3, ceiling: 6, machineLimits: {}, localReady: true, projects: {} },
    dataHealth: [], github: {}, models: [], poll: { running: false }, projects: [{ id: P, name: 'Demo' }], activeProject: P,
    machines: [{ name: 'local', kind: 'local' }], upgrade: null, quota: null, usage: null,
  });
  await page.goto('/');
  const card = page.locator('article.tc');
  await expect(card).toBeVisible();
  return { card, send: (msg) => socket.send(JSON.stringify(msg)) };
}

// The sentence as a Spanish reader sees it.
const LINE = /No se pudo abrir un lienzo de diseño/;
const line = (card) => card.locator('.tc-line-warn', { hasText: LINE });

/** How far the page, the card and the line spill sideways. */
const overflow = (card) => card.evaluate((el) => {
  const root = document.documentElement;
  const warn = el.querySelector('.tc-line-warn');
  const box = el.getBoundingClientRect();
  return {
    page: Math.max(0, root.scrollWidth - root.clientWidth),
    card: Math.max(0, el.scrollWidth - el.clientWidth),
    line: warn ? Math.max(0, warn.scrollWidth - warn.clientWidth) : 0,
    outside: box.right > root.clientWidth + 1 || box.left < -1,
  };
});
const FITS = { page: 0, card: 0, line: 0, outside: false };

for (const width of [1280, 390]) {
  test(`at ${width}px the compact card says which stage had no canvas and why`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { card } = await openCard(page, done({ canvasWarning: WARNING }));
    await expect(card).toHaveClass(/tc-compact/);
    await expect(card).not.toHaveClass(/is-expanded/);
    await expect(line(card)).toBeVisible();
    await expect(line(card)).toContainText(`No se pudo abrir un lienzo de diseño (${strings().shared.phase.fixing})`);
    await expect(line(card)).toContainText(`· ${REASON}`);
    await expect(line(card)).toHaveAttribute('title', `${WARNING.tool}: ${REASON}`);
    expect(await overflow(card)).toEqual(FITS);
  });
}

test('a task without the warning shows no line', async ({ page }) => {
  const { card } = await openCard(page, task({}));
  await expect(line(card)).toHaveCount(0);
  await expect(card).not.toContainText(/lienzo/i);
});

test('an expanded card has no canvas switch', async ({ page }) => {
  const { card } = await openCard(page, task({ canvasWarning: WARNING }));
  await card.locator('.tc-head button').last().click();
  await expect(card).toHaveClass(/is-expanded/);
  // The card's switches are on screen, so the absence below means something.
  await expect(card.getByRole('group', { name: 'Demo', exact: true })).toBeVisible();
  await expect(card.getByRole('group', { name: /lienzo/i })).toHaveCount(0);
  await expect(card.getByRole('button', { name: /lienzo/i })).toHaveCount(0);
  await expect(card.getByRole('switch', { name: /lienzo/i })).toHaveCount(0);
  await expect(line(card)).toBeVisible();
});

test('a task update that clears the warning removes the line', async ({ page }) => {
  const { card, send } = await openCard(page, task({ canvasWarning: WARNING }));
  await expect(line(card)).toBeVisible();
  send({ type: 'task', task: task({ canvasWarning: null }) });
  await expect(line(card)).toHaveCount(0);
  await expect(card).toBeVisible();
});
