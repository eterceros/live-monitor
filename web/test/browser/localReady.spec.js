// «Lista en local» on the real board screen: the card and its buttons, the
// publication with its question about stale tests, and turning the setting off
// with tasks waiting. /api and /ws are mocked: no real board is reached.
import { test, expect } from '@playwright/test';
import { LOCALES, applyLocale, fill, plural, strings } from '../../src/i18n/index.js';
import { mockSnapshot, mockSocket } from './mockBoard.js';

const P = 'demo';
const SHOTS = process.env.LOCAL_READY_SHOTS ?? null;
const git = { behind: 0, unpushed: null, dirty: 0, conflicts: 0, mainSha: 'm1', at: '2026-12-01T10:00:00Z' };
const task = (issue, title, o = {}) => ({
  project: P, issue, title, state: 'local_ready', url: `https://example.test/issues/${issue}`, prNumber: null, hasWorktree: true,
  branch: `fix/${issue}-x`, mode: 'auto', machine: 'local', changeRequests: [], awaitingYou: [], branchStatus: git,
  localReady: { at: '2026-12-01T10:00:00Z', publish: false }, ...o,
});
const WAITING = [task(101, 'Clean up the build output'), task(102, 'Speed up the search box'), task(103, 'Add a dark logo')];
const waitingRow = (t, stale = false) => ({ project: P, issue: t.issue, title: t.title, stale });

/** The board on mocks. `answer(path, body)` gives `{ status, json }` for a POST, or nothing for a plain 200. */
async function openBoard(page, { lang = 'es', tasks = WAITING, on = true, answer = () => null } = {}) {
  const sent = [];
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((l) => localStorage.setItem('hfsmon-lang', JSON.stringify(l)), lang);
  await mockSocket(page);
  await page.route('**/api/**', (r) => {
    const req = r.request();
    let reply = new URL(req.url()).pathname === '/api/version' ? { status: 404 } : null;
    if (req.method() !== 'GET') {
      const path = new URL(req.url()).pathname;
      const body = req.postDataJSON?.() ?? null;
      sent.push({ path, body });
      reply = answer(path, body);
    }
    return r.fulfill({ status: reply?.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply?.json ?? {}) });
  });
  await mockSnapshot(page, {
    tasks, projectChats: [], active: 0,
    settings: { maxActiveTasks: 3, ceiling: 6, machineLimits: {}, localReady: false, projects: on ? { [P]: { localReady: true } } : {} },
    dataHealth: [], github: {}, models: [], poll: { running: false }, projects: [{ id: P, name: 'Demo' }], activeProject: P,
    machines: [{ name: 'local', kind: 'local' }], upgrade: null, quota: null, usage: null,
  });
  await page.goto('/');
  await expect(page.locator('article.tc').first()).toBeVisible();
  return { sent, errors };
}
const card = (page, issue) => page.locator('article.tc').filter({ has: page.locator(`a.tc-issue:text-is("#${issue}")`) });
const dialog = (page) => page.locator('.modal');
const publishPath = (issue) => `/api/projects/${P}/tasks/${issue}/publish`;
const settingsPath = `/api/projects/${P}/settings`;
const textsOf = (lang) => { applyLocale(lang); return strings(); };
const shot = (page, name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);

const settingRow = (page, s) => page.locator('.ui-setting').filter({ hasText: s.topbar.settings.rows.localReady.name });
const seg = (row, word) => row.getByRole('button', { name: word, exact: true });
async function openSettings(page, s) {
  await page.locator('.sm-trigger').click();
  const row = settingRow(page, s);
  await row.scrollIntoViewIfNeeded();
  return row;
}

for (const lang of LOCALES) {
  test(`${lang}: the card waits with one way out, and publishes`, async ({ page }) => {
    const s = textsOf(lang);
    const { sent, errors } = await openBoard(page, { lang });
    const c = card(page, 101);
    await expect(c).toContainText(s.shared.status.local_ready.label);
    const button = c.getByRole('button', { name: s.card.decision.publishPr });
    await expect(button).toHaveCount(1);
    await c.locator('.tc-head button').last().click();
    await expect(c).toContainText(s.card.decision.localReady);
    await expect(c.getByRole('button', { name: /^Pull/ })).toBeVisible();
    await expect(c.getByRole('button', { name: /^Push/ })).toHaveCount(0);
    await expect(c.locator('.tcc-ready, .tcc-pr-link')).toHaveCount(0);
    await shot(page, `card-${lang}`);
    await c.getByRole('button', { name: s.card.decision.publishPr }).first().click();
    await expect.poll(() => sent.filter((x) => x.path === publishPath(101)).length).toBe(1);
    expect(errors).toEqual([]);
  });

  test(`${lang}: stale tests ask first; the answer travels, and cancelling sends nothing more`, async ({ page }) => {
    const s = textsOf(lang);
    const { sent } = await openBoard(page, {
      lang,
      answer: (path, body) => (path === publishPath(101) && !body?.tests ? { status: 409, json: { error: 'moved', code: 'TESTS_STALE' } } : null),
    });
    const publish = card(page, 101).getByRole('button', { name: s.card.decision.publishPr });
    const bodies = () => sent.filter((x) => x.path === publishPath(101)).map((x) => x.body?.tests ?? null);
    await publish.click();
    await expect(dialog(page)).toContainText(fill(s.app.staleTests.title, { issue: 101 }));
    await shot(page, `stale-${lang}`);
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    expect(bodies()).toEqual([null]);
    for (const [label, value] of [[s.app.staleTests.now, 'now'], [s.app.staleTests.first, 'first']]) {
      await publish.click();
      await dialog(page).getByRole('button', { name: label, exact: true }).click();
      await expect.poll(() => bodies().at(-1)).toBe(value);
    }
  });

  test(`${lang}: turning it off lists the waiting tasks, ticked, and sends what is left ticked`, async ({ page }) => {
    const s = textsOf(lang);
    const l = s.dialogs.localReady;
    const { sent, errors } = await openBoard(page, {
      lang,
      answer: (path, body) => {
        if (path !== settingsPath) return null;
        if (!body.publishLocalReady) return { status: 409, json: { error: 'waiting', code: 'LOCAL_READY_WAITING', tasks: WAITING.map((t, i) => waitingRow(t, i === 2)) } };
        return { json: { localReadyFailed: [{ project: P, issue: 101, error: 'rejected by origin' }] } };
      },
    });
    const row = await openSettings(page, s);
    await shot(page, `settings-${lang}`);
    await seg(row, s.shared.setting.tri.off).click();
    await expect(dialog(page)).toContainText(l.title);
    const boxes = dialog(page).getByRole('checkbox');
    await expect(boxes).toHaveCount(3);
    for (let i = 0; i < 3; i += 1) await expect(boxes.nth(i)).toBeChecked();
    await expect(dialog(page).getByRole('button', { name: plural(3, l.confirm) })).toBeVisible();
    await expect(dialog(page)).toContainText(l.testsTitle);
    await shot(page, `off-${lang}`);
    await boxes.nth(1).uncheck();
    await dialog(page).getByRole('radio', { name: l.testsNow }).check();
    await dialog(page).getByRole('button', { name: plural(2, l.confirm) }).click();
    await expect.poll(() => sent.filter((x) => x.path === settingsPath).at(-1)?.body).toEqual({
      localReady: false, publishLocalReady: [{ project: P, issue: 101 }, { project: P, issue: 103 }], localReadyTests: 'now',
    });
    // The one that failed is named.
    await expect(dialog(page)).toContainText('#101: rejected by origin');
    expect(errors).toEqual([]);
  });
}

test('Escape closes the question from the instant it is drawn, though it opens after a server reply', async ({ page }) => {
  const s = textsOf('es');
  const { sent } = await openBoard(page, {
    answer: (path) => (path === publishPath(101) ? { status: 409, json: { error: 'moved', code: 'TESTS_STALE' } } : null),
  });
  // An observer runs right after the dialog is inserted, before any later task: no key can come sooner.
  await page.evaluate(() => {
    window.escaped = false;
    new MutationObserver((_, observer) => {
      if (!document.querySelector('.modal')) return;
      observer.disconnect();
      window.escaped = true;
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }).observe(document.body, { childList: true });
  });
  await card(page, 101).getByRole('button', { name: s.card.decision.publishPr }).click();
  await page.waitForFunction(() => window.escaped);
  await expect(dialog(page)).toHaveCount(0);
  expect(sent.filter((x) => x.path === publishPath(101))).toHaveLength(1);
});

test('cancelling, or Escape, leaves it on; none ticked turns it off without publishing', async ({ page }) => {
  const s = textsOf('es');
  const l = s.dialogs.localReady;
  const { sent } = await openBoard(page, {
    answer: (path, body) => (path === settingsPath && !body.publishLocalReady
      ? { status: 409, json: { error: 'w', code: 'LOCAL_READY_WAITING', tasks: WAITING.map((t) => waitingRow(t)) } } : null),
  });
  const row = await openSettings(page, s);
  for (const leave of [() => page.keyboard.press('Escape'), () => dialog(page).getByRole('button', { name: s.common.cancel }).click()]) {
    if (!(await row.isVisible())) await openSettings(page, s);
    await seg(row, s.shared.setting.tri.off).click();
    await expect(dialog(page)).toContainText(l.title);
    await leave();
    await expect(dialog(page)).toHaveCount(0);
  }
  if (!(await row.isVisible())) await openSettings(page, s);
  await expect(seg(row, s.shared.setting.tri.on)).toHaveAttribute('aria-pressed', 'true');
  expect(sent.filter((x) => x.body?.publishLocalReady)).toEqual([]);

  await seg(row, s.shared.setting.tri.off).click();
  await expect(dialog(page).getByRole('checkbox')).toHaveCount(3);      // `all()` below does not wait
  for (const box of await dialog(page).getByRole('checkbox').all()) await box.uncheck();
  await expect(dialog(page)).not.toContainText(l.testsTitle);
  await dialog(page).getByRole('button', { name: l.confirmNone }).click();
  await expect.poll(() => sent.at(-1).body?.publishLocalReady).toEqual([]);
});

test('with nothing waiting it turns off with no question; a refused save leaves it on', async ({ page }) => {
  const s = textsOf('es');
  let refuse = true;
  const { sent } = await openBoard(page, {
    tasks: [task(101, 'x', { state: 'pr_draft', prNumber: 4, prUrl: 'u', localReady: undefined })],
    answer: (path) => (path === settingsPath && refuse ? { status: 400, json: { error: 'disk is full' } } : null),
  });
  const row = await openSettings(page, s);
  await seg(row, s.shared.setting.tri.off).click();
  await expect(dialog(page)).toContainText('disk is full');
  await page.keyboard.press('Escape');
  if (!(await row.isVisible())) await openSettings(page, s);
  await expect(seg(row, s.shared.setting.tri.off)).toHaveAttribute('aria-pressed', 'false');
  refuse = false;
  await seg(row, s.shared.setting.tri.off).click();
  await expect(seg(row, s.shared.setting.tri.off)).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog(page)).toHaveCount(0);
  expect(sent.at(-1).body).toEqual({ localReady: false });
});

test('a failed publication says why on the card, and a refusal of the click is shown', async ({ page }) => {
  const s = textsOf('es');
  await openBoard(page, {
    tasks: [task(101, 'x', { localReady: { at: 'x', publish: false, error: 'rejected by origin' } })],
    answer: (path) => (path === publishPath(101) ? { status: 409, json: { error: 'conflicts with this branch', code: 'MERGE_CONFLICT' } } : null),
  });
  const c = card(page, 101);
  await expect(c).toContainText(s.card.decision.localNotPublished);
  await expect(c).toContainText('rejected by origin');
  await shot(page, 'card-error');
  await c.getByRole('button', { name: s.card.decision.publishPr }).click();
  await expect(dialog(page)).toContainText('conflicts with this branch');
});

test('while it publishes, sleeps on the quota or a chat works, it cannot be pressed again', async ({ page }) => {
  const s = textsOf('es');
  await openBoard(page, { tasks: [
    task(101, 'going', { pipelineRunning: true }),
    task(102, 'parked', { quotaPark: { resumeFrom: 'pr' }, localReady: { at: 'x', publish: true } }),
    task(103, 'talking', { chatBusy: true }),
  ] });
  const button = (issue) => card(page, issue).getByRole('button', { name: s.card.decision.publishPr });
  await expect(button(101)).toHaveCount(0);
  await expect(button(102)).toHaveCount(0);
  await expect(button(103)).toBeDisabled();
});

for (const lang of LOCALES) {
  test(`${lang}: a publication shows on the card, and closes what the server refuses meanwhile`, async ({ page }) => {
    const s = textsOf(lang);
    const { errors } = await openBoard(page, { lang, tasks: [
      task(101, 'going', { publishing: true, pipelineRunning: true, phase: 'pr', localReady: { at: 'x', publish: true }, branchStatus: { ...git, behind: 2 } }),
      task(102, 'click just made', { publishing: true, branchStatus: { ...git, behind: 2 } }),
    ] });
    for (const issue of [101, 102]) {
      const c = card(page, issue);
      const label = s.shared.publishing.label;
      await expect(c.locator('.tc-head')).toContainText(label);
      await expect(c.locator('.tc-head')).not.toContainText(s.shared.status.local_ready.label);
      await expect(c.locator('.tc-foot').getByRole('button', { name: label })).toBeDisabled();
      await c.locator('.tc-head button').last().click();
      await expect(c.getByRole('button', { name: label })).toBeDisabled();
      await expect(c.getByRole('button', { name: label })).toHaveAttribute('title', s.shared.publishing.hint);
      await expect(c).toContainText(s.card.code.waitPublish);
      for (const [name, reason] of [[/^Pull/, s.card.code.pullWaitsTask], [/^Rebase/, s.card.code.rewriteWaits]]) {
        const b = c.getByRole('button', { name });
        await expect(b).toBeDisabled();
        await expect(b).toHaveAttribute('title', new RegExp(`^${fill(reason, { work: s.card.code.workPublish }).replace(/[+]/g, '\\+')}`));
      }
      await expect(c.locator('.tcx-danger-lock')).toBeVisible();     // the worktree cannot be deleted either
      await shot(page, `publishing-${issue}-${lang}`);
    }
    expect(errors).toEqual([]);
  });

  test(`${lang}: the card and the top bar agree that nothing waits for a decision, as with a draft PR`, async ({ page }) => {
    const s = textsOf(lang);
    await openBoard(page, { lang, tasks: [
      task(101, 'held'),
      task(102, 'draft', { state: 'pr_draft', prNumber: 4, prUrl: 'u', localReady: undefined }),
    ] });
    await expect(page.locator('.kpi-calm')).toContainText(s.kpi.awaitingNone);
    for (const issue of [101, 102]) {
      const c = card(page, issue);
      await c.locator('.tc-head button').last().click();
      await expect(c.locator('.tc-groups')).toBeVisible();
      await expect(c.getByText(s.card.decision.title, { exact: true })).toHaveCount(0);
    }
    await expect(card(page, 101).getByRole('region', { name: s.shared.status.local_ready.label })
      .getByRole('button', { name: s.card.decision.publishPr })).toBeEnabled();
    await shot(page, `agree-${lang}`);
  });
}

for (const lang of LOCALES) {
  test(`${lang}: «only on its machine» is said only while origin has no such branch`, async ({ page }) => {
    const s = textsOf(lang);
    await openBoard(page, { lang, tasks: [
      task(101, 'never pushed'),
      task(102, 'pushed, then the board restarted', { branchStatus: { ...git, unpushed: 0 }, localReady: { at: 'x', publish: false, error: 'restarted' } }),
      task(103, 'nothing measured', { branchStatus: null }),
    ] });
    for (const [issue, says, not] of [[101, 'localReady', 'localReadyPushed'], [102, 'localReadyPushed', 'localReady'], [103, 'localReadyPushed', 'localReady']]) {
      const c = card(page, issue);
      await c.locator('.tc-head button').last().click();
      await expect(c).toContainText(s.card.decision[says]);
      await expect(c).not.toContainText(s.card.decision[not]);
    }
  });

  test(`${lang}: publishing goes on being said once the PR has its number, and the issue cannot be closed meanwhile`, async ({ page }) => {
    const s = textsOf(lang);
    const going = { publishing: true, pipelineRunning: true, phase: 'pr', localReady: { at: 'x', publish: true } };
    await openBoard(page, { lang, tasks: [
      task(101, 'has its number', { ...going, prNumber: 9, prUrl: 'https://example.test/pull/9' }),
      task(102, 'on its way', going),
      task(103, 'resting'),
    ] });
    await expect(card(page, 101).locator('.tc-head')).toContainText(s.shared.publishing.label);
    await expect(card(page, 101).locator('.tc-head')).not.toContainText(s.shared.status.local_ready.label);
    const close = async (issue) => {
      await card(page, issue).locator('.tc-head button').last().click();
      return card(page, issue).getByRole('button', { name: s.card.danger.closeIssue });
    };
    const locked = await close(102);
    await expect(locked).toBeDisabled();
    await expect(locked).toHaveAttribute('title', s.card.danger.closeLocked);
    await expect(await close(103)).toBeEnabled();
  });
}

test('a conflict keeps its two ways out', async ({ page }) => {
  const s = textsOf('es');
  const { sent } = await openBoard(page, { tasks: [task(101, 'x', { branchStatus: { ...git, behind: 2, conflicts: 1, conflictFiles: ['a.js'] } })] });
  const c = card(page, 101);
  await c.locator('.tc-head button').last().click();
  await expect(c.getByRole('button', { name: s.card.code.fixConflict })).toBeEnabled();
  await c.getByRole('button', { name: /^Pull/ }).click();
  await expect.poll(() => sent.some((x) => /merge/.test(x.path))).toBe(true);
});

test('off: no column, state or button of it anywhere', async ({ page }) => {
  const s = textsOf('es');
  await openBoard(page, { on: false, tasks: [task(101, 'x', { state: 'pr_draft', prNumber: 4, prUrl: 'u', localReady: undefined })] });
  await expect(page.getByText(s.shared.status.local_ready.label, { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: s.card.decision.publishPr })).toHaveCount(0);
});
