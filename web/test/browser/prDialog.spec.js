import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// «Publicar PR» on a parked PR (#135): the window loads the body the board
// would publish from GET …/pr/draft, lets you edit it, and sends it with the
// title; a refusal stays in the window next to the text.
const DRAFT = 'Closes #2918\n\nThe `Admisión` and `Médico` roles could not log in';

async function open(page, { what = 'body', draft = { status: 200, json: { title: 'x', body: DRAFT } }, publish } = {}) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const posts = [];
  await mockSocket(page);
  await page.route('**/api/**', (r) => {
    const { pathname } = new URL(r.request().url());
    if (r.request().method() === 'GET' && pathname === '/api/projects/demo/tasks/2918/pr/draft') {
      return r.fulfill({ status: draft.status, json: draft.json });
    }
    if (r.request().method() === 'POST' && pathname === '/api/projects/demo/tasks/2918/pr') {
      posts.push(r.request().postDataJSON());
      return r.fulfill(publish ? publish(posts.length) : { json: { ok: true, title: 'fix' } });
    }
    return r.fulfill({ json: {} });
  });
  await page.goto(`/test/browser/prDialog.html${what ? `?what=${what}` : ''}`);
  return { errors, posts };
}

const bodyBox = (page) => page.getByLabel('Cuerpo del PR');
const titleBox = (page) => page.getByLabel('Título del PR');
const publishButton = (page) => page.getByRole('dialog').getByRole('button', { name: 'Publicar PR' });

test('a park on the body loads the draft body, focuses it, and publishes the edited body with the title', async ({ page }) => {
  const { errors, posts } = await open(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('No se publicó el cuerpo del PR:');
  await expect(dialog).toContainText('contiene vocales acentuadas');
  await expect(bodyBox(page)).toHaveValue(DRAFT);
  await expect(bodyBox(page)).toBeFocused();
  await expect(titleBox(page)).toHaveValue('fix: let the admission and doctor roles log in');
  await page.screenshot({ path: test.info().outputPath('pr-dialog-body.png') });

  // The body keeps its lines: only the ends are trimmed.
  await bodyBox(page).fill(`${DRAFT}\n\n## Testing\n\n- logged in as \`Médico\`\n\n`);
  await publishButton(page).click();
  await expect(page.locator('#closed')).toBeVisible();
  expect(posts).toEqual([{
    title: 'fix: let the admission and doctor roles log in',
    body: `${DRAFT}\n\n## Testing\n\n- logged in as \`Médico\``,
  }]);
  expect(errors).toEqual([]);
});

test('a refused body stays in the window with the reasons, and a second try sends the fix', async ({ page }) => {
  const { errors, posts } = await open(page, {
    publish: (n) => (n === 1
      ? { status: 400, json: { error: 'The PR body is not published', problems: ['contiene vocales acentuadas: ó'] } }
      : { json: { ok: true, title: 'fix' } }),
  });
  await expect(bodyBox(page)).toHaveValue(DRAFT);
  await bodyBox(page).fill('Closes #2918\n\nThe Admisión role logs in.');
  await publishButton(page).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('El control lo rechazó otra vez:');
  await expect(dialog).toContainText('contiene vocales acentuadas: ó');
  await expect(bodyBox(page)).toHaveValue('Closes #2918\n\nThe Admisión role logs in.');

  await bodyBox(page).fill('Closes #2918\n\nThe `Admisión` role logs in.');
  await publishButton(page).click();
  await expect(page.locator('#closed')).toBeVisible();
  expect(posts.map((p) => p.body)).toEqual([
    'Closes #2918\n\nThe Admisión role logs in.',
    'Closes #2918\n\nThe `Admisión` role logs in.',
  ]);
  expect(errors).toEqual([]);
});

test('a body left as it loaded, or edited and put back, is not sent: only the title is', async ({ page }) => {
  for (const edit of [false, true]) {
    const { errors, posts } = await open(page);
    await expect(bodyBox(page)).toHaveValue(DRAFT);
    if (edit) {
      await bodyBox(page).fill(`${DRAFT}\n\nOne more line.`);
      await bodyBox(page).fill(DRAFT);
    }
    await publishButton(page).click();
    await expect(page.locator('#closed')).toBeVisible();
    expect(posts).toEqual([{ title: 'fix: let the admission and doctor roles log in' }]);
    expect(errors).toEqual([]);
    await page.unrouteAll();
  }
});

test('when the draft cannot be loaded the window says so and sends only the title', async ({ page }) => {
  const { errors, posts } = await open(page, { what: 'other', draft: { status: 409, json: { error: 'This task has no parked PR to publish' } } });
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('No se pudo abrir el PR:');
  await expect(dialog).toContainText('No se pudo cargar el cuerpo del PR');
  await expect(bodyBox(page)).toHaveValue('');
  await publishButton(page).click();
  await expect(page.locator('#closed')).toBeVisible();
  expect(posts).toEqual([{ title: 'fix: let the admission and doctor roles log in' }]);
  expect(errors).toEqual([]);
});

test('a park saved before `what` existed reads as a title problem and focuses the title', async ({ page }) => {
  const { errors } = await open(page, { what: '' });
  await expect(page.getByRole('dialog')).toContainText('No se publicó el título propuesto:');
  await expect(titleBox(page)).toBeFocused();
  await expect(bodyBox(page)).toHaveValue(DRAFT);
  expect(errors).toEqual([]);
});
