import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// «Rebase + squash»: the card's button, and the window that shows what will
// happen, the message an agent writes, and (published) the box to tick.
const FACTS = {
  branch: 'fix/7-thing', base: 'main', head: 'a'.repeat(40), remoteSha: null, published: false, prNumber: null,
  commits: 3, behind: 0, conflicts: [], clean: true, message: 'feat: one\n\n- fix: two\n\nRefs #7',
};
const DRAFT = 'feat: the thing\n\nAll of it.\n\nRefs #7';

async function open(page, { facts = FACTS, check, draft = { json: { message: DRAFT, written: true } }, hold, rewrite, query = '', click = true } = {}) {
  const posts = [];
  await mockSocket(page);
  await page.route('**/api/**', async (r) => {
    const { pathname } = new URL(r.request().url());
    if (pathname.endsWith('/tasks/7/rewrite/check')) return r.fulfill(check ?? { json: facts });
    if (pathname.endsWith('/tasks/7/rewrite/message')) { await hold; return r.fulfill(draft); }
    if (pathname.endsWith('/tasks/7/rewrite')) { posts.push(r.request().postDataJSON()); return r.fulfill(rewrite ?? { json: { head: 'b' } }); }
    return r.fulfill({ json: {} });
  });
  await page.goto(`/test/browser/rewriteDialog.html${query}`);
  if (click) await page.getByRole('button', { name: 'Rebase + squash' }).click();
  return posts;
}
const dialog = (page) => page.getByRole('dialog');
const box = (page) => page.getByLabel('Mensaje del commit');
const go = (page, name = 'Rebase + squash') => dialog(page).getByRole('button', { name });

test('unpublished: the agent\'s message can be edited, no warning, and what was edited is sent', async ({ page }) => {
  const posts = await open(page);
  await expect(box(page)).toHaveValue(DRAFT);
  await expect(dialog(page)).toContainText('3 commits pasan a ser uno solo encima de origin/main');
  await expect(dialog(page)).toContainText('no se sube nada');
  await expect(dialog(page).getByRole('checkbox')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('rewrite-local.png') });
  await box(page).fill('feat: mine');
  await go(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(posts).toEqual([{ message: 'feat: mine', head: FACTS.head, remoteSha: null, confirmPublished: false }]);
});

test('published: says approvals and comments may be affected, and needs the box ticked', async ({ page }) => {
  const remoteSha = 'c'.repeat(40);
  const posts = await open(page, { facts: { ...FACTS, published: true, remoteSha, behind: 2, conflicts: ['a.js'] } });
  await expect(box(page)).toHaveValue(DRAFT);
  await expect(dialog(page)).toContainText('las aprobaciones y los comentarios de revisión');
  await expect(dialog(page)).toContainText('Hay conflicto en 1 archivo');
  await expect(go(page, 'Reescribir y subir')).toBeDisabled();
  await dialog(page).getByRole('checkbox').check();
  await page.screenshot({ path: test.info().outputPath('rewrite-published.png') });
  await go(page, 'Reescribir y subir').click();
  await expect(dialog(page)).toHaveCount(0);
  expect(posts).toEqual([{ message: DRAFT, head: FACTS.head, remoteSha, confirmPublished: true }]);
});

test('while the agent writes it cannot be confirmed; what the person types is never replaced', async ({ page }) => {
  let release;
  const hold = new Promise((r) => { release = r; });
  await open(page, { hold });
  await expect(dialog(page)).toContainText('Un agente está escribiendo el mensaje');
  await expect(box(page)).toHaveValue(FACTS.message);
  await expect(go(page)).toBeDisabled();
  await box(page).fill('feat: typed');
  await expect(go(page)).toBeEnabled();
  const answered = page.waitForResponse('**/rewrite/message');
  release();
  await answered;
  await expect(box(page)).toHaveValue('feat: typed');
  await box(page).fill('  ');
  await expect(go(page)).toBeDisabled();
});

test('an agent that fails leaves the commits\' own message, and says so', async ({ page }) => {
  await open(page, { draft: { status: 500, json: { error: 'x' } } });
  await expect(dialog(page)).toContainText('El agente no pudo escribir el mensaje');
  await expect(box(page)).toHaveValue(FACTS.message);
  await expect(go(page)).toBeEnabled();
});

test('a refusal is shown with its details and nothing to confirm; a failure keeps the text', async ({ page }) => {
  await open(page, { check: { status: 409, json: { error: 'raw', code: 'stacked', detail: ['feat/top', 'PR #9'] } } });
  await expect(dialog(page).getByRole('alert')).toContainText('Hay otras ramas o PRs montados sobre esta');
  await expect(dialog(page).getByRole('listitem')).toHaveText(['feat/top', 'PR #9']);
  await expect(go(page)).toHaveCount(0);
  await dialog(page).getByRole('button', { name: 'Cerrar', exact: true }).last().click();
  await expect(dialog(page)).toHaveCount(0);
  await page.unrouteAll();

  await open(page, { rewrite: { status: 409, json: { error: 'lease', code: 'push_failed' } } });
  await box(page).fill('feat: keep me');
  await go(page).click();
  await expect(dialog(page).getByRole('alert')).toContainText('La rama está como estaba');
  await expect(box(page)).toHaveValue('feat: keep me');
});

test('cancel sends nothing', async ({ page }) => {
  const posts = await open(page);
  await expect(box(page)).toHaveValue(DRAFT);
  await dialog(page).getByRole('button', { name: 'Cancelar' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(posts).toEqual([]);
});

test('the button waits while the task works, and a finished task has none', async ({ page }) => {
  await open(page, { query: '?busy=1', click: false });
  await expect(page.getByRole('button', { name: 'Rebase + squash' })).toBeDisabled();
  await page.goto('/test/browser/rewriteDialog.html?state=done');
  await expect(page.getByRole('button', { name: /Pull/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Rebase + squash' })).toHaveCount(0);
});
