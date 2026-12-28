import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// The phone captures in the Browser QA panel, with the panel itself mounted and
// its `/api` answered here: `state` is what the next `GET …/qa` says.
const STEPS = ['q1', 'q2', 'q3'].map((id) => ({ id, scenario: 'Filter', what: `Step ${id}`, expect: 'It shows' }));
const PATH = 'replays/r1';
const shot = (id) => ({ steps: [id], name: `${id}.png`, phone: `${PATH}/${id}.png`, desktop: `results/${id}.png` });
const COMPLETE = {
  status: 'complete', id: 'r1', trigger: 'manual', at: '2026-12-28T10:00:00Z', stepsDone: 3, stepsTotal: 3, missing: [],
  shots: STEPS.map((s) => shot(s.id)), videos: [{ steps: ['q1'], name: 'video.webm', phone: `${PATH}/a/video.webm`, desktop: 'results/video.webm' }], stoppedShot: null,
};
const PARTIAL = {
  ...COMPLETE, status: 'partial', code: 'action_timeout', detail: 'TimeoutError: waiting for link', stoppedAt: 'q2', stepsDone: 1,
  shots: [shot('q1')], videos: [], missing: ['q2', 'q3'], stoppedShot: `${PATH}/a/test-failed-1.png`,
};
const RUNNING = { trigger: 'manual', stepsDone: 1, stepsTotal: 3 };
const PHONE = { auto: false, blocked: null, hasSpec: true, testedCommit: 'abcdef1234567', head: 'abcdef1234567', codeChanged: false, appRunning: true };

const info = ({ phone = {}, replay = null, verdict = 'pass', ...rest } = {}) => ({
  browserQa: 'auto', wanted: true, globalOn: true, busy: false, stoppable: false, triageCouldTell: true, phone: { ...PHONE, ...phone },
  qa: {
    ui: true, runId: 'r0', plan: { ui: true, steps: STEPS }, videos: {}, replay,
    evidence: [...STEPS.map(({ id }) => ({ path: `results/${id}.png`, name: `${id}.png`, kind: 'image', steps: [id] })),
      { path: 'results/video.webm', name: 'video.webm', kind: 'video', steps: ['q1'] }],
    results: verdict && { verdict, summary: '', counts: { passed: 3, failed: 1, unverified: 0 }, steps: STEPS.map(({ id }) => ({ id, status: 'pass', note: '' })) },
  },
  ...rest,
});
const during = (over = {}) => info({ phone: { blocked: 'qa_busy' }, replay: { running: RUNNING, error: null, result: null }, busy: true, stoppable: true, ...over });
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="393" height="1500"><rect width="100%" height="100%" fill="#ccd"/></svg>';

async function open(page, state, onPost = {}) {
  const board = { state, posts: [] };
  await mockSocket(page);
  await page.addInitScript(() => localStorage.setItem('hfsmon-lang', JSON.stringify('en')));
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.includes('/qa/evidence/')) return route.fulfill({ contentType: 'image/svg+xml', body: svg });
    if (route.request().method() === 'POST') {
      const what = pathname.split('/').pop();
      board.posts.push(what);
      return route.fulfill(onPost[what]?.(board) ?? { json: board.state });
    }
    return route.fulfill({ json: pathname.endsWith('/qa') ? board.state : { runs: [] } });
  });
  await page.goto('/test/browser/carousel.html');
  await expect(page.locator('.qa-phone')).toBeVisible();
  return board;
}
const row = (page) => page.locator('.qa-phone');
const button = (page) => row(page).locator('.btn');

test('asked by keyboard with the setting off, stopped without a dialog, and the focus stays on the button', async ({ page }) => {
  const board = await open(page, info(), {
    phone: (b) => { b.state = during(); return { status: 202, json: b.state }; },
    stop: (b) => { b.state = info({ replay: { running: null, result: null, error: { code: 'stopped' } } }); return { json: b.state }; },
  });
  await expect(row(page)).toContainText('No phone captures. No AI, 1 to 2 minutes.');
  await expect(page.locator('.qa-pair')).toHaveCount(0);
  await button(page).focus();
  await page.keyboard.press('Enter');
  await expect(button(page)).toHaveText('Stop');
  await expect(button(page)).toBeFocused();
  await expect(row(page).getByRole('progressbar', { name: 'Phone captures progress' })).toHaveAttribute('aria-valuetext', '1 of 3 steps');
  // The pass itself is not running: its own button waits and offers no second Stop.
  await expect(page.locator('.qa-run')).toBeDisabled();
  await expect(page.locator('.qa-run')).toHaveText('Run again');
  await expect(page.locator('.qa-stop')).toHaveCount(0);
  await page.keyboard.press('Enter');
  // The person's own stop is told, not raised as an error.
  await expect(row(page)).toContainText('It was stopped before it finished');
  await expect(row(page).getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(button(page)).toHaveText('Capture on phone');
  await expect(button(page)).toBeFocused();
  expect(board.posts).toEqual(['phone', 'stop']);
});

test('stopping the captures of a task\'s own run asks first: the task is left stopped', async ({ page }) => {
  const board = await open(page, during({ stopsTask: true }));
  await button(page).click();
  await expect(page.getByText('The phone captures are cut and the task is left stopped')).toBeVisible();
  expect(board.posts).toEqual([]);
});

for (const [name, state, text] of [
  ['Browser QA failed', { verdict: 'fail', phone: { blocked: 'qa_not_passed' } }, 'Browser QA did not pass, so it is not captured on a phone.'],
  ['never tested', { verdict: null, phone: { blocked: 'qa_not_passed' } }, 'Run Browser QA first'],
  ['never tested, with the setting on', { verdict: null, phone: { blocked: 'qa_not_passed', auto: true } }, 'Once Browser QA passes'],
  ['no steps to repeat', { phone: { blocked: 'qa_no_spec', hasSpec: false } }, 'Run Browser QA again to capture on a phone.'],
  ['Browser QA running', { verdict: null, busy: true, phone: { blocked: 'qa_busy' } }, 'Wait for Browser QA to finish.'],
]) {
  test(`not offered, and why: ${name}`, async ({ page }) => {
    await open(page, info(state));
    await expect(button(page)).toBeDisabled();
    await expect(button(page)).toHaveAccessibleDescription(new RegExp(text.replaceAll('.', '\\.')));
  });
}

test('a refusal says why in words', async ({ page }) => {
  await open(page, info(), { phone: () => ({ status: 409, json: { error: 'raw server line', code: 'qa_no_stack' } }) });
  await button(page).click();
  await expect(row(page).getByRole('alert')).toHaveText('This project has no servers to start, so it cannot be captured on a phone.');
  await expect(button(page)).toBeEnabled();
});

test('complete: each capture beside its own, and the viewer walks only the phone ones', async ({ page }) => {
  await open(page, info({ replay: { running: null, error: null, result: COMPLETE } }));
  await expect(row(page)).toContainText('On phone: all 3 steps captured');
  await expect(page.locator('.qa-pair')).toHaveCount(3);
  const first = page.getByRole('button', { name: 'Open q1.png · Phone large' });
  const [desktop, phone] = await Promise.all([page.getByRole('button', { name: 'Open q1.png large' }), first].map((b) => b.boundingBox()));
  expect(desktop.x + desktop.width).toBeLessThanOrEqual(phone.x);
  expect(phone.height).toBeLessThanOrEqual(desktop.height + 1);
  await expect(page.locator('.qa-phone-video')).toHaveCount(1);
  await first.click();
  const viewer = page.getByRole('dialog', { name: 'Browser QA evidence' });
  await expect(viewer).toContainText('/ 4');
  await expect(viewer).toContainText('Filter · Phone');
  await page.keyboard.press('Escape');
  await expect(first).toBeFocused();
});

test('partial: where it stopped, what it saw there, and nothing after', async ({ page }) => {
  await open(page, info({ replay: { running: null, error: null, result: PARTIAL } }));
  await expect(row(page)).toContainText('On phone: 1 of 3 steps captured; it stopped at q2');
  await expect(row(page)).toContainText('a control may be inside a menu');
  const steps = page.locator('.qa-step');
  await expect(steps.nth(1).getByRole('button', { name: 'Open test-failed-1.png · Phone large' })).toBeVisible();
  await expect(steps.nth(1)).toContainText('On the phone it stopped here.');
  await expect(steps.nth(2)).toContainText('No phone capture');
});

test('cut by time with no step known: no empty step is named', async ({ page }) => {
  await open(page, info({ replay: { running: null, error: null, result: { ...PARTIAL, stoppedAt: null } } }));
  await expect(row(page).locator('b')).toHaveText('On phone: 1 of 3 steps captured');
});

test('the code moved on: said, with the tested commit, and still offered', async ({ page }) => {
  await open(page, info({ phone: { codeChanged: true }, replay: { running: null, error: { code: 'no_browser' }, result: COMPLETE } }));
  await expect(row(page)).toContainText('since this test (commit abcdef1)');
  await expect(row(page).getByRole('alert')).toContainText('npx playwright install chromium”. The earlier captures are kept.');
  await expect(button(page)).toBeEnabled();
});
