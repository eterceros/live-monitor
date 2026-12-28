// «Publish PR» and «Rebase + squash» on the real card, resting locally and as a
// draft PR: folded and stretched, on a desktop and on narrow phones, in every
// language. /api and /ws are mocked: no real board is reached.
import { test, expect } from '@playwright/test';
import { LOCALES, applyLocale, strings } from '../../src/i18n/index.js';
import { mockSnapshot, mockSocket } from './mockBoard.js';

const P = 'demo';
const SHOTS = process.env.CARD_BUTTONS_SHOTS ?? null;
const task = (issue, o) => ({
  project: P, issue, title: 'A title long enough to need a second line on a narrow card', url: `https://example.test/issues/${issue}`,
  hasWorktree: true, branch: `fix/${issue}-x`, mode: 'auto', machine: 'local', changeRequests: [], awaitingYou: [],
  // The fullest row of buttons: behind, in conflict, with work to push and to commit.
  branchStatus: { behind: 12, unpushed: 3, dirty: 2, conflicts: 1, conflictFiles: ['a.js'], mainSha: 'm1', at: '2026-12-01T10:00:00Z' }, ...o,
});
const TASKS = {
  local_ready: task(101, { state: 'local_ready', prNumber: null, localReady: { at: '2026-12-01T10:00:00Z', publish: false } }),
  pr_draft: task(102, { state: 'pr_draft', prNumber: 5, prUrl: 'https://example.test/pull/5', prs: [{ number: 5, state: 'DRAFT', url: 'https://example.test/pull/5' }] }),
};

async function openCard(page, lang, state) {
  await page.addInitScript((l) => localStorage.setItem('hfsmon-lang', JSON.stringify(l)), lang);
  await mockSocket(page);
  await page.route('**/api/**', (r) => (new URL(r.request().url()).pathname === '/api/version'
    ? r.fulfill({ status: 404, json: {} }) : r.fulfill({ json: {} })));
  await mockSnapshot(page, {
    tasks: [TASKS[state]], projectChats: [], active: 0,
    settings: { maxActiveTasks: 3, ceiling: 6, machineLimits: {}, localReady: true, projects: {} },
    dataHealth: [], github: {}, models: [], poll: { running: false }, projects: [{ id: P, name: 'Demo' }], activeProject: P,
    machines: [{ name: 'local', kind: 'local' }], upgrade: null, quota: null, usage: null,
  });
  await page.goto('/');
  const card = page.locator('article.tc');
  await expect(card).toBeVisible();
  return card;
}

/** The screen, not the card: one taller than its column comes out blank. */
const shot = async (page, at, o) => { await at.scrollIntoViewIfNeeded(); await page.screenshot(o); };

/** What is wrong with the visible action buttons of the card: outside it, cut, or on top of each other. */
const faults = (card) => card.evaluate((el) => {
  const box = el.getBoundingClientRect();
  const all = [...el.querySelectorAll('.tcc-actions button, .tc-foot button, .tcd-main')].filter((b) => b.checkVisibility() && b.getBoundingClientRect().width > 0);
  const name = (b) => (b.textContent.trim() || b.getAttribute('aria-label') || b.className);
  const bad = [];
  for (const row of el.querySelectorAll('.tcc-actions, .tc-foot')) {
    if (row.scrollWidth > row.clientWidth + 1) bad.push(`the row ${row.className} overflows: ${row.scrollWidth} > ${row.clientWidth}`);
  }
  all.forEach((b, i) => {
    const r = b.getBoundingClientRect();
    if (r.left < box.left - 1 || r.right > box.right + 1) bad.push(`«${name(b)}» is outside the card`);
    if (b.scrollWidth > b.clientWidth + 1) bad.push(`«${name(b)}» is cut`);
    for (const c of all.slice(i + 1)) {
      if (b.contains(c) || c.contains(b)) continue;
      const q = c.getBoundingClientRect();
      if (Math.min(r.right, q.right) - Math.max(r.left, q.left) > 1 && Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top) > 1) bad.push(`«${name(b)}» is over «${name(c)}»`);
    }
  });
  return bad;
});

for (const width of [1280, 390, 320]) {
  for (const state of Object.keys(TASKS)) {
    test(`scenario 96: ${state} at ${width}px: the buttons fit, folded and stretched`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      for (const lang of LOCALES) {
        applyLocale(lang);
        const s = strings();
        const card = await openCard(page, lang, state);
        const publish = card.getByRole('button', { name: s.card.decision.publishPr });
        const squash = card.getByRole('button', { name: 'Rebase + squash' });
        await expect(publish).toHaveCount(state === 'local_ready' ? 1 : 0);
        await expect(squash).toHaveCount(0);
        expect(await faults(card), `${lang}, folded`).toEqual([]);
        if (SHOTS) await shot(page, card.locator('.tc-foot'), { path: `${SHOTS}/${state}-${width}-${lang}-folded.png` });

        await card.locator('.tc-head button').last().click();
        await expect(squash).toBeVisible();
        await expect(squash).toBeEnabled();
        await expect(publish).toHaveCount(state === 'local_ready' ? 1 : 0);
        expect(await faults(card), `${lang}, stretched`).toEqual([]);
        if (SHOTS) await shot(page, squash, { path: `${SHOTS}/${state}-${width}-${lang}-open.png` });
      }
    });
  }
}
