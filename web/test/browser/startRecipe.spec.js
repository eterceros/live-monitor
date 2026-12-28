import { test, expect } from '@playwright/test';
import { mockSnapshot, mockSocket } from './mockBoard.js';

// «Arranque de la app»: what the board understood of a project and what it did
// not, one trial, the comparison before replacing, the team's file, and the
// message left in the project's chat. START_RECIPE_SHOTS=<folder> also saves
// every case at desktop and phone width, in both themes.
const SHOTS = process.env.START_RECIPE_SHOTS ?? null;
const API = '**/api/projects/tienda/start-recipe**';

const STACK = {
  installCommand: 'npm --prefix frontend ci && npm --prefix backend ci',
  installFolders: ['frontend', 'backend'],
  requireHealthy: true,
  services: {
    web: { label: 'Vite', command: 'npm run dev -- --port {port} --strictPort --host 127.0.0.1', cwd: 'frontend', healthPath: '/', env: { API_PORT: '{port:api}' } },
    api: { label: 'NestJS', command: 'npm run start', cwd: 'backend', portEnv: 'PORT', healthPath: '/', healthAny: true },
  },
};
const FRONT = { role: 'front', label: 'Vite', dir: 'frontend' };
const BACK = { role: 'back', label: 'NestJS', dir: 'backend' };
const COMPLETE = { status: 'complete', stack: STACK, apps: [FRONT, BACK], fronts: [{ dir: 'frontend', label: 'Vite' }], front: 'frontend', notes: [], unknown: [], cut: null };
const recipe = (o = {}, proposal = {}) => ({
  source: null, file: null, hash: null, stack: null, current: null, tried: null, proposalTried: null, trial: null,
  team: { file: 'C:/src/tienda/.board/stack.json', exists: false },
  machineFile: '~/.config/live-monitor/stacks/ana/tienda.json', guide: 'C:/tools/live-monitor/docs/project-stack.md',
  ...o, proposal: { ...COMPLETE, ...proposal },
});
const PARTIAL = {
  status: 'partial', apps: [FRONT], stack: { ...STACK, installCommand: 'npm --prefix frontend ci', installFolders: ['frontend'], services: { web: { ...STACK.services.web, env: undefined } } },
  notes: [{ level: 'warning', code: 'no_lockfile', dir: 'frontend', message: 'x' }, { level: 'missing', code: 'api_url_fixed', places: 'frontend/src/api.ts:12', message: 'x' }],
  unknown: [
    { kind: 'compose', file: 'docker-compose.yml' },
    { kind: 'python', tool: 'Django', file: 'api/requirements.txt' },
    { kind: 'env', file: 'api/.env.example', names: ['DATABASE_URL', 'DJANGO_SECRET_KEY', 'REDIS_URL', 'EMAIL_HOST', 'EMAIL_USER', 'SENTRY_DSN', 'DEBUG'] },
    { kind: 'env', file: 'frontend/.env.example', names: ['VITE_MAPS_KEY'] },
    { kind: 'address', file: 'frontend/src/api.ts:12' }, { kind: 'address', file: 'frontend/src/pages/orders/history/useOrders.ts:48' },
  ],
};
const UNKNOWN = {
  status: 'unknown', apps: [], stack: null, fronts: [], front: null, notes: [], cut: 'time',
  unknown: [{ kind: 'dockerfile', file: 'Dockerfile' }, { kind: 'node_server', tool: 'Express', file: 'server/package.json' }, { kind: 'mock', tool: 'json-server', file: 'package.json' }, { kind: 'service', tool: 'PostgreSQL', file: 'server/package.json' }],
};
const FRONTS = [{ dir: 'web', label: 'Vite' }, { dir: 'admin', label: 'Angular' }, { dir: '.', label: 'Next.js' }];
const SEVERAL = { status: 'partial', apps: [BACK], stack: null, fronts: FRONTS, front: null, notes: [{ level: 'missing', code: 'several_fronts', list: 'web, admin, .', message: 'x' }] };
const TRIED = { at: '2027-02-12T14:05:00Z', seconds: { web: 9, api: 4 } };
const OWN = { ...STACK, installCommand: 'npm run setup', services: { api: STACK.services.api, web: { ...STACK.services.web, command: 'npm run dev:tienda -- --port {port}', env: { API_PORT: '{port:api}', MAPS_KEY: '•••' } } } };
const trial = (o = {}) => ({
  state: 'installing', ok: null, cancelled: false, error: null, cleanupError: null, startedAt: '2027-02-12T14:05:00Z', endedAt: null, dirty: 3, commit: 'a1b2c3d',
  services: [{ name: 'web', label: 'Vite', ok: null, seconds: null, log: [] }, { name: 'api', label: 'NestJS', ok: null, seconds: null, log: [] }], log: [], ...o,
});
const FAILED = trial({
  state: 'done', ok: false, endedAt: '2027-02-12T14:06:00Z',
  services: [{ name: 'web', label: 'Vite', ok: true, seconds: 9.2, log: [] }, {
    name: 'api', label: 'NestJS', ok: false, seconds: null,
    log: ['[Nest] 21480  - LOG [NestFactory] Starting Nest application...', '[Nest] 21480  - LOG [InstanceLoader] TypeOrmModule dependencies initialized +38ms',
      '[Nest] 21480  - ERROR [TypeOrmModule] Unable to connect to the database. Retrying (1)...', 'Error: connect ECONNREFUSED 127.0.0.1:5432', '    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1611:16)', '[ELIFECYCLE] Command failed with exit code 1.'],
  }],
});

/** The dialog over mocks. `answers` maps `METHOD /tail` to a `{ status, json }`, or to a function of the request's body and url. */
async function open(page, { get = recipe(), answers = {}, query = '' } = {}) {
  const sent = [];
  await mockSocket(page);
  await page.route('**/api/**', (r) => r.fulfill({ json: {} }));
  await page.route(API, async (r) => {
    const url = new URL(r.request().url());
    const key = `${r.request().method()} ${url.pathname.split('/start-recipe')[1] || '/'}`;
    const body = r.request().postDataJSON?.() ?? null;
    sent.push({ key, body, search: url.search });
    const answer = answers[key] ?? (key === 'GET /' ? { json: get } : { json: {} });
    return r.fulfill(typeof answer === 'function' ? await answer(body, url) : answer);
  });
  await page.goto(`/test/browser/startRecipe.html${query}`);
  return { sent, of: (key) => sent.filter((x) => x.key === key) };
}
/** The footer, and that its main action is on screen before any scrolling, on a phone too. */
const foot = (page) => page.locator('.start-recipe-foot');
async function inView(page, name) {
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
    await page.setViewportSize(viewport);
    await page.locator('.modal').evaluate((n) => { for (const x of [n, ...n.querySelectorAll('*')]) x.scrollTop = 0; });
    await expect(foot(page).getByRole('button', { name })).toBeInViewport({ ratio: 1 });
  }
}
const dialog = (page) => page.getByRole('dialog').last();
const press = (page, name) => dialog(page).getByRole('button', { name, exact: true }).click();

/** The case on screen, at both widths and in both themes. `at` is scrolled into view. */
async function shots(page, name, at = null) {
  if (!SHOTS) return;
  for (const [size, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((v) => { document.documentElement.dataset.theme = v; }, theme);
      await page.waitForTimeout(300); // the buttons fade from one theme to the other
      await at?.evaluate((n) => n.scrollIntoView({ block: 'start' }));
      await page.screenshot({ path: `${SHOTS}/${name}-${size}-${theme}.png` });
    }
    const wide = await page.locator('.modal-body').last().evaluate((n) => n.scrollWidth - n.clientWidth);
    expect(wide, `${name} does not scroll sideways at ${size}`).toBeLessThanOrEqual(0);
  }
}

test('reading, then complete: what was understood, the commands, and saving says so', async ({ page }) => {
  let release;
  const held = new Promise((r) => { release = r; });
  const { of } = await open(page, { answers: {
    'GET /': async () => { await held; return { json: recipe() }; },
    'POST /': (body) => ({ json: recipe({ source: 'board', stack: body.stack, current: body.stack }) }),
  } });
  await expect(dialog(page).getByRole('status')).toHaveText('Analizando el proyecto…');
  release();
  await expect(dialog(page)).toContainText('Propuesta completa');
  await expect(dialog(page)).toContainText('frontend Vite en frontend');
  await expect(dialog(page)).toContainText('backend NestJS en backend');
  await expect(dialog(page)).not.toContainText('No entendí');
  await expect(dialog(page).getByRole('textbox')).toHaveCount(0);
  await expect(dialog(page)).toContainText('npm --prefix frontend ci && npm --prefix backend ci');
  await shots(page, 'complete');
  await inView(page, 'Confirmar y permitir');
  await expect(foot(page)).toContainText('Puedes hacerlo luego en Gestionar proyectos → Arranque de la app…');
  await page.waitForTimeout(400);
  await page.keyboard.press('Enter');
  expect(of('POST /'), 'a stray Enter confirms nothing').toEqual([]);
  await press(page, 'Editar a mano');
  await page.getByLabel('Comando').first().fill('npm run other');
  await page.getByLabel('Comando').first().press('Enter');
  await expect(dialog(page)).toBeVisible();
  await shots(page, 'edit');
  await press(page, 'Confirmar y permitir');
  await expect(dialog(page)).toContainText('Guardado en tu tablero');
  await expect(dialog(page)).toContainText('Ya tiene arranque');
  await expect(foot(page).getByRole('button')).toHaveText(['Cerrar']);
  await expect(foot(page)).not.toContainText('Sin confirmar');
  expect(of('POST /')[0].body.stack.services.web.command).toBe('npm run other');
  expect(of('POST /')[0].body.replace).toBe(false);
});

test('partial: what was not understood by kind, with files, folded names and what is missing first', async ({ page }) => {
  await open(page, { get: recipe({}, PARTIAL) });
  await expect(dialog(page)).toContainText('Propuesta parcial');
  await expect(dialog(page)).toContainText('No entendí');
  await expect(dialog(page)).toContainText('docker-compose.yml');
  await expect(dialog(page)).toContainText('Django');
  await expect(dialog(page)).not.toContainText('SENTRY_DSN');
  await shots(page, 'partial');
  await press(page, 'y 3 más');
  await expect(dialog(page)).toContainText('SENTRY_DSN');
  await expect(dialog(page).locator('.start-recipe-notes li').first()).toContainText('Falta:');
  await expect(dialog(page).locator('.btn-primary')).toHaveText(/Terminar con IA/);
  await inView(page, 'Terminar con IA');
  await expect(page.locator('.modal-body').getByRole('button', { name: 'Confirmar y permitir' })).toBeVisible();
});

test('only code that may be a library: it says nothing may be needed, and names the language alone', async ({ page }) => {
  await open(page, { get: recipe({}, { ...UNKNOWN, cut: null, unknown: [{ kind: 'python', file: 'pyproject.toml' }, { kind: 'go', file: 'tools/go.mod' }] }) });
  await expect(dialog(page)).toContainText('Si es una librería, no hace falta nada: cierra.');
  await expect(dialog(page).locator('dt')).toHaveText(['Python', 'Go']);
  await shots(page, 'only-code');
  await press(page, 'Cerrar');
  await expect(page.locator('#closed')).toBeVisible();
});

test('not understood and cut short: no commands, no trial, only what is known', async ({ page }) => {
  await open(page, { get: recipe({}, UNKNOWN) });
  await expect(dialog(page)).toContainText('Sin propuesta');
  await expect(dialog(page)).toContainText('el análisis se detuvo antes de terminar');
  await expect(dialog(page)).toContainText('PostgreSQL');
  await expect(dialog(page).getByRole('button', { name: 'Probar una vez' })).toHaveCount(0);
  await expect(dialog(page).getByRole('button', { name: 'Confirmar y permitir' })).toHaveCount(0);
  await shots(page, 'unknown');
});

test('several front ends: none is chosen; choosing one asks again with it', async ({ page }) => {
  const { of } = await open(page, { answers: {
    'GET /': (_b, url) => ({ json: url.searchParams.get('front') === 'admin' ? recipe({}, { fronts: FRONTS, front: 'admin', apps: [{ role: 'front', label: 'Angular', dir: 'admin' }, BACK] }) : recipe({}, SEVERAL) }),
  } });
  await expect(page.getByRole('radio')).toHaveCount(3);
  await expect(page.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(dialog(page)).not.toContainText('Falta:');
  await shots(page, 'several-fronts');
  await page.getByRole('radio', { name: /admin/ }).check();
  await expect(page.getByRole('radio', { name: /admin/ })).toBeChecked();
  await expect(dialog(page)).toContainText('npm run dev -- --port');
  expect(of('GET /').map((x) => x.search)).toEqual(['', '?front=admin']);
});

test('trying once: accepted first, followed by phase, and each service answers for itself', async ({ page }) => {
  let now = trial();
  const { of } = await open(page, { answers: {
    'GET /': () => ({ json: recipe({ trial: now === FAILED ? FAILED : null }) }),
    'POST /try': () => ({ status: 202, json: now }), 'GET /try': () => ({ json: { trial: now, tried: null } }),
  } });
  await press(page, 'Probar una vez');
  await expect(dialog(page)).toContainText('copia temporal del último commit');
  await expect(dialog(page)).toContainText('npm run start');
  await expect(dialog(page).locator('li').nth(1)).toContainText('frontend');
  await expect(dialog(page)).toContainText('Variables: API_PORT');
  await expect(dialog(page)).not.toContainText('{port:api}');
  await shots(page, 'trial-consent');
  await press(page, 'Cancelar');
  expect(of('POST /try')).toEqual([]);
  await press(page, 'Editar a mano');
  await page.getByLabel('Comando').last().fill('npm run start:dev');
  await press(page, 'Probar una vez');
  await press(page, 'Aceptar y probar');
  await expect(dialog(page)).toContainText('Instalando dependencias…');
  await expect(dialog(page)).toContainText('no incluye 3 archivos con cambios sin commit');
  expect(of('POST /try')[0].body).toMatchObject({ accept: true, stack: { services: { api: { command: 'npm run start:dev' } } } });
  now = trial({ state: 'starting', services: [{ name: 'web', label: 'Vite', ok: true, seconds: 9, log: [] }, { name: 'api', label: 'NestJS', ok: null, log: [] }] });
  await expect(dialog(page).locator('[aria-current="step"]')).toHaveText('Arrancar');
  await press(page, 'Editar a mano');
  await shots(page, 'trial-running', page.locator('.start-recipe-trial'));
  now = FAILED;
  await expect(dialog(page)).toContainText('web · Vite respondió en 9 s');
  await expect(dialog(page)).toContainText('api · NestJS no respondió');
  await expect(page.getByRole('region', { name: 'Últimas líneas de api · NestJS' })).toContainText('ECONNREFUSED');
  await shots(page, 'trial-result', page.locator('.start-recipe-trial'));
  await expect(foot(page).locator('.btn-primary')).toHaveText(/Terminar con IA/);
  const polls = of('GET /try').length;
  await page.waitForTimeout(1800);
  expect(of('GET /try').length, 'a finished trial is not asked about again').toBe(polls);
});

test('a running trial is picked up and can be cancelled; what could not be cleaned is said', async ({ page }) => {
  let now = trial({ state: 'building' });
  await open(page, { answers: {
    'GET /': () => ({ json: recipe({ trial: now }) }),
    'GET /try': { json: { trial: trial({ state: 'building' }), tried: null } },
    'DELETE /try': () => { now = trial({ state: 'done', cancelled: true, cleanupError: 'EBUSY: _prueba' }); return { json: { trial: now, tried: null } }; },
  } });
  await expect(dialog(page)).toContainText('Compilando…');
  await expect(dialog(page).getByRole('button', { name: 'Probar una vez' })).toHaveCount(0);
  await press(page, 'Cancelar la prueba');
  await expect(dialog(page)).toContainText('Prueba cancelada');
  await expect(dialog(page)).toContainText('EBUSY: _prueba');
});

for (const [errorCode, errorInfo, text] of [['trial_too_long', { n: 15 }, 'La prueba se cortó: tardó más de 15 min.'], ['trial_board_stopped', null, 'El tablero se detuvo durante la prueba.'], [null, null, 'raw']]) {
  test(`why a trial failed: ${errorCode ?? 'as the process said it'}`, async ({ page }) => {
    await open(page, { get: recipe({ trial: trial({ state: 'done', ok: false, error: 'raw', errorCode, errorInfo, services: [] }) }) });
    await expect(dialog(page).locator('.start-recipe-trial .import-error')).toHaveText(text);
  });
}

test('a recipe that changed since it was shown is not run nor written: the new one is shown, and accepted again', async ({ page }) => {
  let get = recipe({ source: 'repo', hash: 'h1', current: OWN });
  const changed = { status: 409, json: { error: 'raw', code: 'recipe_changed' } };
  const { of } = await open(page, { answers: { 'GET /': () => ({ json: get }), 'POST /try': (b) => (b.hash === 'h2' ? { status: 202, json: trial() } : changed), 'POST /team': changed, 'GET /try': { json: { trial: trial(), tried: null } } } });
  await expect(dialog(page)).toContainText('npm run setup');
  get = recipe({ source: 'repo', hash: 'h2', current: { ...OWN, installCommand: 'npm run other-setup' } });
  await press(page, 'Probar una vez');
  await press(page, 'Aceptar y probar');
  await expect(dialog(page).getByRole('alert')).toContainText('No se ejecutó ni se escribió nada');
  await expect(dialog(page)).toContainText('npm run other-setup');
  await shots(page, 'changed');
  await press(page, 'Probar una vez');
  await press(page, 'Aceptar y probar');
  await expect(dialog(page)).toContainText('Instalando dependencias…');
  expect(of('POST /try').map((x) => x.body)).toEqual([{ hash: 'h1', accept: true }, { hash: 'h2', accept: true }]);
  expect(of('GET /').at(-1).search).toBe('?last=1');
});

test('a good trial marks what was tried, and editing it takes the mark away', async ({ page }) => {
  let get = recipe();
  const good = trial({ state: 'done', ok: true, services: [{ name: 'web', ok: true, seconds: 9, log: [] }] });
  await open(page, { answers: { 'GET /': () => ({ json: get }), 'POST /try': () => { get = recipe({ trial: good, proposalTried: TRIED }); return { status: 202, json: trial() }; }, 'GET /try': { json: { trial: good, tried: TRIED } } } });
  await expect(dialog(page)).toContainText('Sin probar');
  await press(page, 'Probar una vez');
  await press(page, 'Aceptar y probar');
  await expect(dialog(page)).toContainText('Todo respondió');
  await expect(dialog(page)).toContainText('Probada el 12 feb 2027');
  await press(page, 'Editar a mano');
  await page.getByLabel('Compilar').fill('npm run build');
  await expect(dialog(page)).toContainText('Sin probar');
});

test('an existing recipe: which one rules, the differences, and replacing only from there', async ({ page }) => {
  const file = '~/.config/live-monitor/stacks/ana/tienda.json';
  const { of } = await open(page, { get: recipe({ source: 'machine', file, current: OWN, tried: TRIED }), answers: {
    'POST /': (body) => ({ json: recipe({ source: 'board', stack: body.stack, current: body.stack }) }),
  } });
  await expect(dialog(page)).toContainText('Ya tiene arranque');
  await expect(dialog(page)).toContainText(file);
  await expect(dialog(page)).toContainText('Probada el 12 feb 2027');
  await expect(dialog(page).getByRole('button', { name: 'Editar a mano' })).toHaveCount(0);
  await expect(dialog(page).getByRole('button', { name: /Reemplazar|Terminar con IA/ })).toHaveCount(0);
  await shots(page, 'has-recipe');
  await press(page, 'Ver diferencias con la propuesta');
  const rows = page.locator('.start-recipe-diff > li');
  await expect(rows).toHaveCount(4);
  await expect(rows.first()).toContainText('api, web');
  await expect(page.locator('.start-recipe-diff')).toContainText('npm run setup');
  await expect(rows.last()).toContainText('MAPS_KEY');
  await shots(page, 'compare', page.locator('.start-recipe-compare'));
  expect(of('POST /')).toEqual([]);
  await press(page, 'Reemplazar el arranque actual');
  await expect(dialog(page)).toContainText('Guardado en tu tablero');
  expect(of('POST /')[0].body).toEqual({ stack: STACK, replace: true });
});

test('saving over a recipe that appeared meanwhile shows the comparison instead', async ({ page }) => {
  let get = recipe();
  const { of } = await open(page, { answers: {
    'GET /': () => ({ json: get }),
    'POST /': (body) => (body.replace ? { json: recipe({ source: 'board', stack: body.stack }) } : { status: 409, json: { error: 'raw', code: 'recipe_exists' } }),
  } });
  await expect(dialog(page)).toContainText('Propuesta completa');
  get = recipe({ source: 'repo', file: '.board/stack.json', current: OWN });
  await press(page, 'Confirmar y permitir');
  await expect(dialog(page)).toContainText('No se guardó: este proyecto ya tiene un arranque');
  await expect(dialog(page)).toContainText('Lo que ibas a guardar');
  await press(page, 'Reemplazar el arranque actual');
  await expect(dialog(page)).toContainText('Guardado en tu tablero');
  expect(of('POST /').map((x) => x.body.replace)).toEqual([false, true]);
});

test('the board\'s own recipe: edits are saved over it, and removing it asks', async ({ page }) => {
  const own = recipe({ source: 'board', stack: STACK, current: STACK });
  const { of } = await open(page, { get: own, answers: { 'POST /': (body) => ({ json: body.stack ? recipe({ source: 'board', stack: body.stack }) : recipe() }) } });
  await expect(dialog(page).getByRole('button', { name: 'Guardar cambios' })).toHaveCount(0);
  await press(page, 'Editar a mano');
  await page.getByLabel('Compilar').fill('npm run build');
  await press(page, 'Guardar cambios');
  await expect(dialog(page)).toContainText('Guardado en tu tablero');
  await press(page, 'Quitar el arranque');
  await press(page, 'Quitar el arranque');
  await expect(dialog(page)).toContainText('Propuesta completa');
  expect(of('POST /').map((x) => [x.body.stack?.buildCommand ?? null, x.body.replace])).toEqual([['npm run build', true], [null, true]]);
});

test('for the team: explained, asks before overwriting, names the secrets, and says which copy rules', async ({ page }) => {
  let refuse = { status: 409, json: { error: 'raw', code: 'team_exists' } };
  const { of } = await open(page, { get: recipe({ source: 'board', stack: STACK, current: STACK }), answers: {
    'POST /team': (body) => (refuse && !(body.replace && refuse.status === 409) ? refuse : { json: recipe({ source: 'board', stack: STACK, team: { file: 'C:/src/tienda/.board/stack.json', exists: true } }) }),
  } });
  await press(page, 'Guardar para el equipo');
  await expect(dialog(page)).toContainText('sin hacer commit');
  await shots(page, 'team-save');
  await press(page, 'Escribir el archivo');
  await expect(dialog(page)).toContainText('ya existe');
  await shots(page, 'team-warning');
  await press(page, 'Reemplazar el archivo');
  await expect(dialog(page)).toContainText('En tu tablero sigue mandando tu propia copia');
  expect(of('POST /team').map((x) => x.body.replace)).toEqual([false, true]);
  refuse = { status: 400, json: { error: 'raw', code: 'team_secrets', names: ['web.env.MAPS_KEY'] } };
  await press(page, 'Guardar para el equipo');
  await press(page, 'Reemplazar el archivo');
  await expect(dialog(page).getByRole('alert')).toContainText('web.env.MAPS_KEY');
  refuse = { status: 400, json: { error: 'raw', code: 'team_hidden', names: ['api.env.DB_PASS'] } };
  await press(page, 'Guardar para el equipo');
  await press(page, 'Reemplazar el archivo');
  await expect(dialog(page).getByRole('alert')).toContainText('no los escribe: api.env.DB_PASS');
  await expect(dialog(page)).not.toContainText('C:/src');
});

test('importing: the path gives way to how the app starts', async ({ page }) => {
  await open(page, { query: '?mount=import' });
  await page.route('**/api/projects', (r) => r.fulfill({ status: 201, json: { id: 'tienda', name: 'Tienda', startRecipe: recipe({}, PARTIAL) } }));
  await page.getByLabel('Ruta del checkout local').fill('C:/src/tienda');
  await press(page, 'Importar');
  await expect(dialog(page)).toContainText('Importado: Tienda');
  await expect(page.getByLabel('Ruta del checkout local')).toHaveCount(0);
  await expect(dialog(page)).toContainText('No entendí');
  await shots(page, 'import');
  await inView(page, 'Terminar con IA');
  await press(page, 'Ahora no');
  await expect(page.locator('#closed')).toBeVisible();
});

// «Terminar con IA», on the real board: the text lands in the box of the
// project's chat, whatever is on screen, and nothing is sent.
const holder = (project) => ({
  kind: 'project', key: `${project}@local`, project, machine: 'local', issue: null, title: project, busy: false,
  chats: [{ id: `old-${project}`, title: 'Old', messageCount: 0, busy: false, closedAt: '2027-01-01T00:00:00Z' }, { id: `main-${project}`, title: 'Main', messageCount: 0, busy: false }],
});
async function board(page, { drafts = {}, projects = ['demo', 'tienda'] } = {}) {
  const wire = [];
  await page.addInitScript((d) => localStorage.setItem('hfsmon-chat-drafts', JSON.stringify(d)), drafts);
  await mockSocket(page, (ws) => ws.onMessage((m) => wire.push(String(m))));
  await page.route('**/api/**', (r) => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/api/version') return r.fulfill({ status: 404, json: {} });
    if (pathname === '/api/projects' && r.request().method() === 'POST') return r.fulfill({ status: 201, json: { id: 'tienda', name: 'Tienda', startRecipe: recipe({}, PARTIAL) } });
    if (pathname.endsWith('/start-recipe/mask')) return r.fulfill({ json: { stack: { ...r.request().postDataJSON().stack, masked: '•••' } } });
    if (pathname.endsWith('/start-recipe')) return r.fulfill({ json: recipe({}, PARTIAL) });
    const chat = /project-chats\/local(\/chat)?$/.test(pathname) && holder(pathname.split('/')[3]);
    if (chat) return r.fulfill({ json: pathname.endsWith('/chat') ? { chatId: chat.chats[1].id, chat: [], busy: false } : chat });
    return r.fulfill({ json: {} });
  });
  await mockSnapshot(page, {
    tasks: [], projectChats: [holder('demo')], active: 0, settings: { maxActiveTasks: 3, ceiling: 6, machineLimits: {}, projects: {} },
    dataHealth: [], github: {}, models: [], poll: { running: false }, projects: projects.map((id) => ({ id, name: id })), activeProject: 'demo',
    machines: [{ name: 'local', kind: 'local' }], upgrade: null, quota: null, usage: null,
  });
  await page.goto('/');
  return wire;
}
const composer = (page) => page.locator('.cp-input');
async function fromManager(page, project) {
  await page.getByRole('button', { name: /demo/ }).first().click();
  await page.getByRole('button', { name: /Gestionar proyectos/ }).click();
  await page.getByRole('button', { name: `Arranque de la app…: ${project}` }).click();
  await press(page, 'Terminar con IA');
  await expect(page.getByRole('dialog')).toHaveCount(0);
}
const expectMessage = async (page) => {
  await expect(composer(page)).toHaveValue(/Ayúdame a completar la receta de arranque/);
  const text = await composer(page).inputValue();
  for (const part of ['Contenedores (Docker Compose): docker-compose.yml', 'SENTRY_DSN', 'frontend/src/api.ts:12', '"installCommand": "npm --prefix frontend ci"', '"masked": "•••"',
    'C:/tools/live-monitor/docs/project-stack.md', '~/.config/live-monitor/stacks/ana/tienda.json', 'No modifiques el código', 'espera mi visto bueno', 'contraseñas']) expect(text).toContain(part);
  return text;
};

test('with AI, from the projects list: another project comes on screen with the message after its draft', async ({ page }) => {
  const wire = await board(page, { drafts: { 'main-tienda': { text: 'half a thought', at: 1 } } });
  await fromManager(page, 'tienda');
  expect(await expectMessage(page)).toMatch(/^half a thought\n\nAyúdame/);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/ai-chat-desktop-dark.png` });
  expect(wire.filter((m) => m.includes('"type":"chat"'))).toEqual([]);
});

test('with AI, on the chat already open: what was just typed stays, and asking twice adds it once', async ({ page }) => {
  await board(page);
  await fromManager(page, 'demo');
  await expectMessage(page);
  await composer(page).fill('typed a moment ago');
  await fromManager(page, 'demo');
  expect(await expectMessage(page)).toMatch(/^typed a moment ago\n\nAyúdame/);
  const before = await composer(page).inputValue();
  await fromManager(page, 'demo');
  await expect(composer(page)).toHaveValue(before);
  await page.waitForTimeout(600);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('hfsmon-chat-drafts'))['main-demo'].text)).toBe(before);
});

test('with AI, right after importing: the new project and its chat, not the machines table', async ({ page }) => {
  await board(page, { projects: ['demo'] });
  await page.locator('.mm-trigger').click();
  await page.getByRole('button', { name: 'Importar proyecto' }).click();
  await page.getByLabel('Ruta del checkout local').fill('C:/src/tienda');
  await press(page, 'Importar');
  await press(page, 'Terminar con IA');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expectMessage(page);
});
