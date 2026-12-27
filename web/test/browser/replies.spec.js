// The «Review replies» window in a real browser, desktop and phone width.
// /api and /ws are mocked: no real board is reached. Names and data are made up.
import { test, expect } from '@playwright/test';
import { applyLocale, strings } from '../../src/i18n/index.js';
import { mockSnapshot, mockSocket } from './mockBoard.js';

const SHOTS = process.env.REPLIES_SHOTS ?? null;
const P = 'demo';
const base = `/api/projects/${P}/tasks/7/change-requests/70`;

const draft = (n, o) => ({
  threadId: `t${n}`, path: 'src/filter.js', line: n * 10, decision: null, status: 'draft', edited: false,
  rewriting: false, previous: null, explanation: null, explanationStale: false, ...o,
});
const task = () => ({
  project: P, issue: 7, title: 'Keep the filter after reload', state: 'waiting_approval', url: 'https://example.test/issues/7',
  prNumber: 9, hasWorktree: true, mode: 'auto', machine: 'local', awaitingYou: [], activeChangeRequest: 70,
  changeRequests: [{
    reviewId: 70, author: 'hana', status: 'fixed', url: 'https://example.test/pull/9#review', body: 'Two small things.',
    submittedAt: '2026-12-01T10:00:00Z', commitId: 'abcdef1234567', explanationLang: 'es',
    comments: [1, 2, 3].map((n) => ({ id: n, threadId: `t${n}`, path: 'src/filter.js', line: n * 10, url: `https://example.test/c/${n}`, body: `Comment number ${n}` })),
    draftReplies: [
      draft(1, { body: 'Done: the filter now lives in the URL, see `src/filter.js`.', previous: 'Done: the filter is stored.', explanation: 'El filtro ahora va en la URL.', explanationStale: true }),
      draft(2, { body: 'Added `filter.test.js`.' }),
    ],
    unanswered: [{ threadId: 't3', path: 'src/filter.js', line: 30, body: 'Comment number 3' }],
  }],
});

async function openDecide(page, t) {
  await page.addInitScript(() => { localStorage.setItem('hfsmon-lang', JSON.stringify('en')); });
  await mockSocket(page);
  await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await mockSnapshot(page, snapshot(t));
  await page.goto('/');
  applyLocale('en');
  await page.locator('.kpi-await').click();
}

const snapshot = (t) => ({
  tasks: [t], projectChats: [], active: 0,
  settings: { maxActiveTasks: 3, ceiling: 6, machineLimits: {}, projects: {} }, dataHealth: [], github: {}, models: [],
  poll: { running: false }, projects: [{ id: P, name: 'Demo' }], activeProject: P, machines: [{ name: 'local', kind: 'local' }],
  upgrade: null, quota: null, usage: null,
});

/** `answer(path, body)` may return `{ status, body }` for one POST; `live.push(task)` broadcasts it. */
async function openBoard(page, t = task(), answer = () => null) {
  const sent = [];
  const errors = [];
  const live = {};
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => { localStorage.setItem('hfsmon-lang', JSON.stringify('en')); });
  await mockSocket(page, (ws) => {
    live.push = (next) => ws.send(JSON.stringify({ type: 'task', task: next }));
  });
  await page.route('**/api/**', (r) => {
    const req = r.request();
    let reply = null;
    if (req.method() !== 'GET') {
      const post = { path: new URL(req.url()).pathname, body: req.postDataJSON?.() ?? null };
      sent.push(post);
      reply = answer(post.path, post.body);
    }
    return r.fulfill({ status: reply?.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply?.body ?? {}) });
  });
  await mockSnapshot(page, snapshot(t));
  await page.goto('/');
  const card = page.locator('article.tc').first();
  await expect(card).toBeVisible();
  await card.locator('.tc-head button').last().click();
  applyLocale('en');
  const s = strings();
  await card.getByRole('button', { name: s.card.cr.review.replace('{n}', String(t.changeRequests[0].draftReplies.length)) }).click();
  const win = page.locator('.replies-dialog');
  await expect(win).toBeVisible();
  return { sent, errors, live, win, s: s.dialogs.replies };
}

const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
/** Nothing inside the window reaches past its sides. */
const fits = (win) => win.evaluate((el) => [...el.querySelectorAll('button, article, section, .gh-text')]
  .filter((n) => { const r = n.getBoundingClientRect(); return r.width && (r.right > window.innerWidth + 1 || r.left < -1); })
  .map((n) => n.className));

for (const [name, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
  test.describe(name, () => {
    test.use({ viewport });

    test('one by one: approve, skip, then only the summary publishes', async ({ page }) => {
      const { sent, errors, win, s } = await openBoard(page);
      await expect(win.locator('.reply-head h3')).toHaveText('1 of 2');
      await expect(win.locator('.gh-text code')).toHaveText('src/filter.js');
      await expect(win.locator('.gh-text .file-ref')).toHaveCount(0);
      await expect(win).toContainText('Comment number 1');
      await expect(win.locator('.reply-explain')).toContainText(s.notPublished);
      await shot(page, `${name}-one`);
      expect(await fits(win)).toEqual([]);

      await win.getByRole('button', { name: s.showChanges }).click();
      await expect(win.locator('.reply-diff ins').first()).toBeVisible();
      await win.getByRole('button', { name: s.refresh }).click();
      await expect.poll(() => sent.at(-1)).toEqual({ path: `${base}/replies/t1/explain`, body: { language: 'en' } });
      await win.getByRole('button', { name: s.another }).click();
      await win.getByRole('textbox', { name: s.feedbackLabel }).fill('Shorter');
      await page.waitForTimeout(350); // Dialog swallows an Enter right after opening
      await win.getByRole('textbox', { name: s.feedbackLabel }).press('Control+Enter');
      await expect.poll(() => sent.at(-1)).toEqual({ path: `${base}/replies/t1/rewrite`, body: { feedback: 'Shorter', language: 'en' } });

      await win.getByRole('button', { name: s.publishThis }).click();
      await expect.poll(() => sent.at(-1)).toEqual({ path: `${base}/replies/t1`, body: { decision: 'publish', expected: 'Done: the filter now lives in the URL, see `src/filter.js`.' } });
      await expect(win.locator('.reply-head h3')).toHaveText('2 of 2');
      await expect(win.locator('.reply-head h3')).toBeFocused();
      await win.getByRole('button', { name: s.skip, exact: true }).click();

      await expect(win.locator('.reply-summary')).toContainText(s.counts.publish.one.replace('{n}', '1'));
      await expect(win.locator('.reply-summary')).toContainText('src/filter.js:30');
      await expect(win.getByRole('checkbox', { name: s.requestReview.replace('{author}', 'hana') })).toBeChecked();
      await shot(page, `${name}-summary`);
      expect(await fits(win)).toEqual([]);
      expect(sent.some((x) => x.path.endsWith('/resolve'))).toBe(false);
      await win.getByRole('button', { name: s.publishN.one.replace('{n}', '1') }).click();
      await expect.poll(() => sent.at(-1)).toEqual({ path: `${base}/resolve`, body: { force: false, requestReview: true } });
      expect(errors).toEqual([]);
    });

    test('all in one document, remembered; edit, redraft and discard with confirmation', async ({ page }) => {
      const { sent, errors, win, s } = await openBoard(page);
      await win.getByRole('button', { name: s.all, exact: true }).click();
      await expect(win.locator('.reply-card')).toHaveCount(2);
      await expect(win.getByRole('button', { name: s.publishThis })).toHaveCount(2);
      await expect(win.locator('.reply-publish')).toBeDisabled();
      await shot(page, `${name}-all`);
      expect(await fits(win)).toEqual([]);
      expect(await page.evaluate(() => localStorage.getItem('hfsmon-review-view'))).toBe('"all"');

      await win.getByRole('button', { name: s.edit }).nth(1).click();
      await win.getByRole('textbox').fill('Added the test.');
      await expect(win.locator('.reply-publish')).toBeDisabled();
      // Closing with an unsaved edit asks first.
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: s.keepEditing }).click();
      await win.getByRole('button', { name: s.save }).click();
      await expect.poll(() => sent.at(-1)).toEqual({ path: `${base}/replies/t2`, body: { body: 'Added the test.' } });
      await expect(win.locator('.reply-publish')).toBeEnabled();

      await win.getByRole('button', { name: s.redraftAll }).click();
      await page.getByRole('button', { name: s.redraftAll }).last().click();
      await expect.poll(() => sent.at(-1)).toEqual({ path: `${base}/draft-replies`, body: { language: 'en' } });
      await win.getByRole('button', { name: s.discardAll }).click();
      expect(sent.some((x) => x.path.endsWith('/discard-replies'))).toBe(false);
      await page.getByRole('button', { name: s.discardAll }).last().click();
      await expect.poll(() => sent.at(-1)?.path).toBe(`${base}/discard-replies`);
      expect(errors).toEqual([]);
    });
  });
}

const withReplies = (...list) => {
  const t = task();
  t.changeRequests[0].draftReplies = list;
  return t;
};

test('the preview hides nothing GitHub would get, and can show the source', async ({ page }) => {
  const body = 'See [the docs](https://example.test/docs "tip") <!-- quiet --> <b>bold</b>\n\n'
    + '![pixel](https://example.test/p.png)\n\n[//]: # (tucked away)\n\n```js extra words\nx\n```';
  const loaded = [];
  page.on('request', (r) => { if (r.url().endsWith('/p.png')) loaded.push(r.url()); });
  const { win, s } = await openBoard(page, withReplies(draft(1, { body })));
  const shown = win.locator('.reply-answer .gh-text');
  await expect(shown.locator('.gh-url')).toContainText('(https://example.test/docs "tip")');
  for (const text of ['<!-- quiet -->', '<b>', '[image: pixel] https://example.test/p.png', '[//]: # (tucked away)', 'js extra words']) {
    await expect(shown).toContainText(text);
  }
  await expect(shown.locator('img, b')).toHaveCount(0);
  await win.getByRole('button', { name: s.rawText }).click();
  expect(await shown.textContent()).toBe(body);
  expect(loaded).toEqual([]);
});

test('a reply that changed is not approved, and the new text is shown', async ({ page }) => {
  const { win, s, live } = await openBoard(page, withReplies(draft(1, { body: 'Old text.' }), draft(2, { body: 'Other.' })),
    (path) => (path.endsWith('/replies/t1') ? { status: 409, body: { error: 'changed', code: 'reply_changed' } } : null));
  await win.getByRole('button', { name: s.publishThis }).click();
  await expect(win.getByRole('alert')).toContainText(s.changed);
  await expect(win.locator('.reply-head h3')).toHaveText('1 of 2');
  await expect(win.locator('.reply-state')).toHaveText(s.state.undecided);
  live.push(withReplies(draft(1, { body: 'New text.' }), draft(2, { body: 'Other.' })));
  await expect(win.locator('.reply-answer .gh-text')).toHaveText('New text.');
});

test('during a rewrite Edit works and Publish waits; a refused publish shows in the window', async ({ page }) => {
  const rewriting = withReplies(draft(1, { body: 'One.', decision: 'publish' }), draft(2, { body: 'Two.', rewriting: true }));
  const { win, s, live, sent } = await openBoard(page, rewriting,
    (path) => (path.endsWith('/resolve') ? { status: 400, body: { error: 'The branch does not merge' } } : null));
  await win.getByRole('button', { name: s.all, exact: true }).click();
  await expect(win.locator('.reply-publish')).toBeDisabled();
  await expect(win.locator('.reply-summary')).toContainText(s.blocked.rewriting);
  const second = win.locator('.reply-card').nth(1);
  await second.getByRole('button', { name: s.edit }).click();
  await second.getByRole('textbox').fill('Mine.');
  await second.getByRole('button', { name: s.save }).click();
  await expect.poll(() => sent.at(-1)).toEqual({ path: `${base}/replies/t2`, body: { body: 'Mine.' } });
  await expect(win.locator('.reply-publish')).toBeEnabled();
  live.push(withReplies(draft(1, { body: 'One.', decision: 'publish' }), draft(2, { body: 'Mine.', decision: 'publish' })));
  await win.locator('.reply-publish').click();
  await expect(win.locator('.reply-summary').getByRole('alert')).toContainText('The branch does not merge');
  await expect(page.getByRole('dialog')).toHaveCount(1);
});

test('unticking the re-request survives closing the window', async ({ page }) => {
  const { win, s, sent } = await openBoard(page, withReplies(draft(1, { decision: 'publish' })));
  const box = win.getByRole('checkbox', { name: s.requestReview.replace('{author}', 'hana') });
  await box.uncheck();
  await page.keyboard.press('Escape');
  await expect(win).toBeHidden();
  await page.getByRole('button', { name: strings().card.cr.review.replace('{n}', '1') }).first().click();
  await expect(box).not.toBeChecked();
  await win.locator('.reply-publish').click();
  await expect.poll(() => sent.at(-1)?.body).toEqual({ force: false, requestReview: false });
});

test('a resolved request keeps what was left answerable, the posted one read only', async ({ page }) => {
  const resolved = withReplies(
    draft(1, { body: 'Final text.', previous: 'Old text.', decision: 'publish', status: 'posted' }),
    draft(2, { body: 'Kept back.', previous: 'Older.', decision: 'skip' }),
  );
  const { win, s, live } = await openBoard(page, withReplies(draft(1, { body: 'Final text.', previous: 'Old text.', decision: 'publish' }), resolved.changeRequests[0].draftReplies[1]));
  await win.locator('.reply-dot').first().click();
  await win.getByRole('button', { name: s.showChanges }).click();
  await expect(win.locator('.reply-diff')).toBeVisible();
  resolved.changeRequests[0].status = 'resolved';
  live.push(resolved);
  await expect(win.locator('.reply-diff')).toHaveCount(0);
  await expect(win).toContainText(s.lateNote);
  await page.keyboard.press('Escape');
  const card = page.locator('article.tc').first();
  await expect(card.getByRole('button', { name: strings().card.cr.draft })).toHaveCount(0);
  await card.getByRole('button', { name: strings().card.cr.review.replace('{n}', '1') }).click();
  // It opens on what is left; the published one is one step back.
  await win.getByRole('button', { name: strings().chat.question.previous }).click();
  await expect(win.locator('.reply-answer .gh-text')).toHaveText('Final text.');
  await expect(win.getByRole('button', { name: s.showChanges })).toHaveCount(0);
  await expect(win.getByRole('button', { name: s.edit })).toHaveCount(0);
  await win.getByRole('button', { name: strings().chat.question.next }).click();
  await expect(win.locator('.reply-answer .gh-text')).toHaveText('Kept back.');
  await expect(win.locator('.reply-state')).toHaveText(s.state.skip);
  await expect(win.getByRole('button', { name: s.publishThis })).toBeEnabled();
  await expect(win.getByRole('button', { name: s.redraftAll })).toHaveCount(0);
  await win.getByRole('button', { name: strings().chat.question.next }).click();
  await expect(win.locator('.reply-publish')).toBeDisabled();
  await expect(win.getByRole('checkbox', { name: s.requestReview.replace('{author}', 'hana') })).not.toBeChecked();
});

test('a rejected edit says so once, with its reasons once', async ({ page }) => {
  const { win, s } = await openBoard(page, task(), (path) => (path.endsWith('/replies/t1')
    ? { status: 400, body: { error: 'That reply cannot be published: it has an image', problems: ['it has an image'] } } : null));
  await win.getByRole('button', { name: s.edit }).click();
  await win.getByRole('textbox').fill('![x](y)');
  await win.getByRole('button', { name: s.save }).click();
  const alert = win.getByRole('alert');
  await expect(alert).toContainText(s.rejected);
  await expect(alert).not.toContainText('cannot be published');
  expect((await alert.textContent()).split('it has an image')).toHaveLength(2);
});

test('the decide window at phone width: long paths wrap, and the focus follows the point', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const long = `Rename src/${'very-long-directory-name/'.repeat(5)}filterSettingsController.component.test.js`;
  const t = task();
  t.awaitingYou = ['review'];
  Object.assign(t.changeRequests[0], {
    status: 'pending', needsPerson: true, draftReplies: [],
    proposal: { status: 'ready', language: 'en', points: [1, 2].map((n) => ({ id: `p${n}`, summary: long, reason: long, suggestion: 'do' })) },
  });
  t.activeChangeRequest = null;
  await openDecide(page, t);
  const dialog = page.getByRole('dialog');
  const next = dialog.getByRole('button', { name: strings().chat.question.next });
  await dialog.locator('.decide-point').getByRole('radio').first().click();
  await next.click();
  await expect(dialog.locator('.decide-point')).toBeFocused();
  await dialog.getByRole('button', { name: strings().dialogs.replies.all, exact: true }).click();
  await expect(dialog.locator('.decide-point')).toHaveCount(2);
  expect(await dialog.locator('.modal-body').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});
