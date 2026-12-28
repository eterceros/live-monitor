import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// «Arranque de la app»: each state with its one main action, the questions, the
// values, one trial, the AI's loop, the comparison before replacing, and the
// team's file. START_RECIPE_SHOTS=<folder> also saves every case at desktop and
// phone width, in both themes.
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
const PROPOSAL = { level: 'ready', how: 'native', file: null, stack: STACK, apps: [FRONT, BACK], fronts: [{ dir: 'frontend', label: 'Vite' }], front: 'frontend', questions: [], fixedPorts: [], reasons: [], notes: [], aside: [], cut: null };
const recipe = (o = {}, proposal = {}) => ({
  source: null, file: null, hash: null, stack: null, current: null, tried: null, proposalTried: null, proposalHash: 'p1', trial: null, ai: null,
  team: { file: 'C:/src/tienda/.board/stack.json', exists: false },
  ...o, proposal: { ...PROPOSAL, ...proposal },
});
const DOCKER_STACK = { requireHealthy: true, services: { app: {
  label: 'Docker Compose', command: 'docker compose -p tienda-{port} -f docker-compose.yml up -d --build --wait', stopCommand: 'docker compose -p tienda-{port} -f docker-compose.yml down',
  healthPath: '/', fixedPort: 8080, env: { POSTGRES_PASSWORD: '{value:POSTGRES_PASSWORD}' },
} } };
const DOCKER = { how: 'compose', file: 'docker-compose.yml', stack: DOCKER_STACK, fixedPorts: [8080], apps: [{ role: 'front', label: 'React', dir: 'web' }, { role: 'back', label: 'Django', dir: 'api' }, { role: 'db', label: 'PostgreSQL', dir: null }] };
const names = (...filled) => ['POSTGRES_PASSWORD', 'DJANGO_SECRET_KEY', 'EMAIL_API_KEY'].map((name, i) => ({ name, file: 'docker-compose.yml', filled: Boolean(filled[i]) }));
const VALUES = { ...DOCKER, level: 'needs_input', questions: [{ id: 'values', names: names() }] };
const NEEDS_AI = {
  level: 'needs_ai', how: null, stack: null, apps: [FRONT, { role: 'back', label: 'Django', dir: 'api' }],
  reasons: [{ code: 'backend', params: { label: 'Django', dir: 'api' } }, { code: 'fixed_address', params: {}, file: 'frontend/src/api.ts:12' }, { code: 'a_new_one', params: {} }],
  aside: [{ kind: 'dockerfile', file: 'deploy/Dockerfile' }, { kind: 'bench', file: 'tools/bench/package.json' }],
};
const APPS = ['semana-1/hola', 'semana-1/contador', 'semana-2/lista', 'semana-3/mapa', 'semana-4/chat'].map((dir) => ({ value: dir, label: 'Vite' }));
const COLLECTION = { level: 'collection', stack: null, apps: [], fronts: APPS.map((a) => ({ dir: a.value, label: a.label })), front: null, questions: [{ id: 'front', options: APPS }] };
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

const main = (page) => foot(page).locator('.btn-primary');

test('reading, then ready to try: the app, its commands, and one thing to do', async ({ page }) => {
  let release;
  const held = new Promise((r) => { release = r; });
  const { of } = await open(page, { answers: { 'GET /': async () => { await held; return { json: recipe({}, { notes: [{ code: 'no_lockfile', params: { dir: 'frontend' } }, { code: 'a_new_one', params: {} }], aside: NEEDS_AI.aside }) }; } } });
  await expect(dialog(page).getByRole('status')).toHaveText('Analizando el proyecto…');
  release();
  await expect(dialog(page)).toContainText('Lista para probar');
  await expect(page.locator('.start-recipe-apps li')).toHaveText([/Página\s*Vite\s*frontend/, /Servidor\s*NestJS\s*backend/]);
  await expect(dialog(page)).toContainText('npm --prefix frontend ci && npm --prefix backend ci');
  await expect(dialog(page)).toContainText('cada instalación puede traer versiones distintas');
  await expect(dialog(page)).not.toContainText('a_new_one');
  await expect(page.locator('.ui-pill-ok')).toHaveCount(0);
  await expect(page.locator('.btn-primary')).toHaveText(['Probar una vez']);
  await inView(page, 'Probar una vez');
  await expect(page.getByText('deploy/Dockerfile')).toBeHidden();
  await shots(page, 'ready');
  await page.getByText('También hay otras 2 cosas en el repositorio').click();
  await expect(page.getByText('deploy/Dockerfile')).toBeVisible();
  await page.waitForTimeout(400);
  await page.keyboard.press('Enter');
  expect(of('POST /'), 'a stray Enter confirms nothing').toEqual([]);
});

test('using it without trying is possible, after reading the commands and what it allows', async ({ page }) => {
  const { of } = await open(page, { answers: { 'POST /': (body) => ({ json: recipe({ source: 'board', stack: body.stack, current: body.stack }) }) } });
  await press(page, 'Editar a mano');
  await page.getByLabel('Comando').first().fill('npm run other');
  await shots(page, 'edit');
  await press(page, 'Usar sin probar');
  await expect(dialog(page)).toContainText('npm run other');
  await expect(dialog(page)).toContainText('también sin nadie delante');
  await shots(page, 'use-untried');
  await press(page, 'Usar esta receta');
  await expect(dialog(page)).toContainText('Guardado en tu tablero');
  await expect(dialog(page)).toContainText('En uso, sin probar');
  await expect(main(page)).toHaveText('Probar una vez');
  expect(of('POST /')[0].body).toMatchObject({ replace: false, stack: { services: { web: { command: 'npm run other' } } } });
});

test('questions come one at a time, every answer is sent again, and one can be changed', async ({ page }) => {
  const front = { id: 'front', options: [{ value: 'web', label: 'Vite' }, { value: '.', label: 'Next.js' }] };
  const lockfile = { id: 'lockfile', dir: 'web', options: [{ value: 'package-lock.json', label: 'npm (package-lock.json)' }, { value: 'pnpm-lock.yaml', label: 'pnpm (pnpm-lock.yaml)' }] };
  const compose = { id: 'compose', options: [{ value: 'docker-compose.yml', label: 'docker-compose.yml' }, { value: 'docker-compose.e2e.yml', label: 'docker-compose.e2e.yml' }] };
  const asks = (questions) => ({ json: recipe({}, { level: 'needs_input', stack: null, questions }) });
  const { of } = await open(page, { answers: { 'GET /': (_b, { searchParams: q }) => (!q.has('front') ? asks([front, compose, lockfile]) : !q.has('compose') ? asks([compose, lockfile]) : !q.has('lockfile') ? asks([lockfile]) : { json: recipe() }) } });
  const next = foot(page).getByRole('button', { name: 'Continuar' });
  await expect(dialog(page)).toContainText('Falta un dato tuyo');
  await expect(page.getByRole('group')).toHaveCount(1);
  await expect(page.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(next).toBeDisabled();
  await page.getByRole('radio', { name: /web/ }).check();
  await shots(page, 'question-front');
  await inView(page, 'Continuar');
  await next.click();
  await expect(page.getByRole('group', { name: '¿Con qué archivo de Docker se arranca?' })).toBeVisible();
  await page.getByRole('radio', { name: 'docker-compose.e2e.yml' }).check();
  await shots(page, 'question-compose');
  await next.click();
  await expect(page.getByRole('group', { name: '¿Con qué se instala web?' })).toBeVisible();
  await page.getByRole('radio', { name: /^npm/ }).check();
  await shots(page, 'question-lockfile');
  await next.click();
  await expect(main(page)).toHaveText('Probar una vez');
  expect(of('GET /').map((x) => x.search)).toEqual(['', '?front=web', '?front=web&compose=docker-compose.e2e.yml', '?front=web&compose=docker-compose.e2e.yml&lockfile=package-lock.json']);
  await press(page, 'Cambiar: docker-compose.e2e.yml');
  await expect(page.getByRole('group', { name: '¿Con qué archivo de Docker se arranca?' })).toBeVisible();
  expect(of('GET /').at(-1).search).toBe('?front=web');
});

test('a value written in the project is copied, never generated; fixed Docker names mean one task at a time', async ({ page }) => {
  const own = { name: 'DB_PASSWORD', file: 'compose.yaml', filled: false, fixed: true };
  await open(page, { get: recipe({}, { ...VALUES, stack: { oneAtATime: true, services: { app: { command: 'docker compose up' } } }, fixedPorts: [], questions: [{ id: 'values', names: [own, ...names(0, 0, 1).slice(0, 2)] }] }) });
  await expect(dialog(page)).toContainText('Está escrita en compose.yaml: cópiala de ahí.');
  await expect(dialog(page).getByRole('button', { name: 'Generar: DB_PASSWORD' })).toHaveCount(0);
  await expect(dialog(page)).toContainText('Una tarea a la vez: usa nombres fijos en Docker.');
  await press(page, 'Lo escribo yo: DB_PASSWORD');
  await page.getByLabel('Valor de DB_PASSWORD').fill('x');
  await press(page, 'Generar todos');
  await expect(foot(page).getByRole('button', { name: 'Guardar y continuar' })).toBeEnabled();
});

test('values by name: generated or written, sent once, never shown again, and changeable', async ({ page }) => {
  const { of } = await open(page, { get: recipe({}, VALUES), answers: { 'POST /values': () => ({ json: recipe({}, { ...VALUES, level: 'ready', questions: [{ id: 'values', names: names(1, 1, 1) }] }) }) } });
  await expect(dialog(page)).toContainText('Faltan 3 valores');
  await expect(foot(page).getByRole('button', { name: 'Guardar y continuar' })).toBeDisabled();
  await shots(page, 'values');
  await press(page, 'Generar todos');
  await press(page, 'Lo escribo yo: EMAIL_API_KEY');
  await expect(foot(page).getByRole('button', { name: 'Guardar y continuar' })).toBeDisabled();
  const field = page.getByLabel('Valor de EMAIL_API_KEY');
  await expect(field).toHaveAttribute('type', 'password');
  await field.fill('k-123');
  await shots(page, 'values-chosen');
  await inView(page, 'Guardar y continuar');
  await press(page, 'Guardar y continuar');
  await expect(main(page)).toHaveText('Probar una vez');
  expect(of('POST /values')[0].body).toEqual({ values: { EMAIL_API_KEY: 'k-123' }, generate: ['POSTGRES_PASSWORD', 'DJANGO_SECRET_KEY'], replace: false });
  await expect(dialog(page)).toContainText('POSTGRES_PASSWORD=(se guarda en este equipo)');
  await expect(dialog(page)).not.toContainText('k-123');
  await expect(dialog(page)).toContainText('Una tarea a la vez: usa siempre el puerto 8080.');
  await shots(page, 'ready-docker');
  await press(page, 'Cambiar los valores guardados');
  await expect(page.locator('.start-recipe-values')).toContainText('guardado');
  await expect(foot(page).getByRole('button', { name: 'Guardar y continuar' })).toBeDisabled();
  await expect(page.locator('.start-recipe-values')).toContainText('una base de datos conserva la contraseña');
  await shots(page, 'values-stored');
  await press(page, 'Cancelar');
  await expect(main(page)).toHaveText('Probar una vez');
  await press(page, 'Cambiar los valores guardados');
  await press(page, 'Generar: DJANGO_SECRET_KEY');
  await press(page, 'Guardar y continuar');
  await expect(main(page)).toHaveText('Probar una vez');
  expect(of('POST /values')[1].body).toEqual({ values: {}, generate: ['DJANGO_SECRET_KEY'], replace: true });
});

test('Docker off or absent is said before trying, and checked again', async ({ page }) => {
  let code = 'docker_missing';
  await open(page, { answers: { 'GET /': () => ({ json: recipe({}, { ...DOCKER, notes: code ? [{ code, params: {} }] : [] }) }) } });
  await expect(dialog(page)).toContainText('no está instalado');
  await shots(page, 'docker-missing');
  code = 'docker_stopped';
  await press(page, 'Comprobar otra vez');
  await expect(dialog(page)).toContainText('está apagado');
  await expect(dialog(page).getByRole('button', { name: 'Probar una vez' })).toHaveCount(0);
  await shots(page, 'docker-stopped');
  code = null;
  await press(page, 'Comprobar otra vez');
  await press(page, 'Probar una vez');
  await expect(dialog(page)).toContainText('puede tardar muchos minutos');
  await expect(dialog(page)).toContainText('Una tarea a la vez');
  await shots(page, 'trial-consent-docker');
});

test('a server with no page is tried all the same, and it says what will open', async ({ page }) => {
  await open(page, { get: recipe({}, { ...DOCKER, apps: DOCKER.apps.slice(1), fronts: [], front: null, notes: [{ code: 'compose_api_only', params: {} }] }) });
  await expect(dialog(page)).toContainText('se abre lo que responda su servidor');
  await expect(main(page)).toHaveText('Probar una vez');
  await shots(page, 'ready-api');
});

test('a collection: choose one', async ({ page }) => {
  await open(page, { get: recipe({}, COLLECTION) });
  await expect(dialog(page)).toContainText('Colección de apps');
  await page.getByRole('radio', { name: /semana-3/ }).check();
  await shots(page, 'collection');
  await expect(main(page)).toHaveText('Continuar');
});

test('nothing web to start: close, and nothing else', async ({ page }) => {
  await open(page, { get: recipe({}, { level: 'none', how: null, stack: null, apps: [], fronts: [], front: null }) });
  await expect(dialog(page)).toContainText('Nada web que arrancar');
  await shots(page, 'none');
  await expect(page.locator('.start-recipe').getByRole('button')).toHaveCount(0);
  await expect(foot(page).getByRole('button')).toHaveText(['Cerrar']);
  await foot(page).getByRole('button').click();
  await expect(page.locator('#closed')).toBeVisible();
});

const loop = (o = {}) => ({ state: 'writing', attempt: 1, stack: null, hash: null, changed: null, reason: null, code: null, trial: null, values: [], startedAt: new Date(Date.now() - 95_000).toISOString(), endedAt: null, ...o });
const AI_STACK = { ...DOCKER_STACK, services: { ...DOCKER_STACK.services, web: { label: 'Vite', command: 'npm run dev -- --port {port}', cwd: 'frontend', env: { API_URL: 'http://127.0.0.1:8080' } } } };

test('with AI: what it costs, then writing, reading, trying, reading what changed, and using it', async ({ page }) => {
  let ai = loop();
  const saved = recipe({ source: 'board', stack: AI_STACK, current: AI_STACK, tried: TRIED });
  const { of } = await open(page, { answers: {
    'GET /': () => ({ json: recipe({ ai: ai.state === 'writing' && ai.attempt === 1 ? null : ai }, NEEDS_AI) }), 'GET /ai': () => ({ json: ai }), 'POST /ai': () => ({ status: 202, json: ai }),
    'POST /values': () => { ai = { ...ai, values: names(1).slice(0, 1) }; return { json: recipe({ ai }, NEEDS_AI) }; },
    'POST /ai/accept': () => { ai = loop({ ...ai, state: 'trying', trial: trial({ state: 'starting' }) }); return { json: ai }; }, 'POST /': () => ({ json: saved }),
  } });
  await expect(dialog(page)).toContainText('Necesita IA');
  await expect(page.locator('.start-recipe-why li')).toHaveText([/un servidor \(Django\)/, /frontend\/src\/api\.ts:12/, 'Hay una parte de la app que el tablero no sabe arrancar.']);
  await inView(page, 'Que la IA la prepare y la pruebe');
  await shots(page, 'needs-ai');
  await press(page, 'Que la IA la prepare y la pruebe');
  for (const text of ['Gasta tokens', 'hasta 3 intentos', 'Ejecuta comandos en este equipo']) await expect(dialog(page)).toContainText(text);
  await shots(page, 'ai-consent');
  await press(page, 'Cancelar');
  expect(of('POST /ai')).toEqual([]);
  await press(page, 'Que la IA la prepare y la pruebe');
  await press(page, 'Aceptar y empezar');
  expect(of('POST /ai')[0].body).toEqual({ accept: true });
  await expect(dialog(page)).toContainText('escribe la receta…');
  await expect(page.locator('.start-recipe-clock')).toHaveText(/^1:\d\d$/);
  await inView(page, 'Detener');
  await shots(page, 'ai-writing');
  ai = loop({ state: 'review', stack: AI_STACK, hash: 'a1', values: names().slice(0, 1) });
  await expect(dialog(page)).toContainText('Falta 1 valor');
  await expect(dialog(page)).toContainText('docker compose -p');
  await shots(page, 'ai-values');
  await press(page, 'Generar: POSTGRES_PASSWORD');
  await press(page, 'Guardar y continuar');
  await expect(dialog(page)).toContainText('Lee los comandos de la IA');
  await expect(page.locator('.is-new')).toHaveCount(0);
  await inView(page, 'Aceptar y probar');
  await shots(page, 'ai-review');
  await press(page, 'Aceptar y probar');
  expect(of('POST /ai/accept')[0].body).toEqual({ hash: 'a1' });
  await expect(dialog(page)).toContainText('Arrancando la app');
  await shots(page, 'ai-trying');
  ai = loop({ state: 'review', attempt: 2, stack: AI_STACK, hash: 'a2', changed: { commands: ['web'], folders: [], variables: ['API_URL'] } });
  await expect(dialog(page)).toContainText('La IA cambió los comandos');
  await expect(page.locator('.is-new')).toHaveCount(1);
  await expect(page.locator('mark')).toHaveText('API_URL');
  await shots(page, 'ai-review-changed');
  await press(page, 'Aceptar y probar');
  ai = loop({ ...ai, state: 'done', trial: trial({ state: 'done', ok: true, dirty: 0, endedAt: '2027-02-12T14:06:00Z', services: [{ name: 'app', label: 'Docker Compose', ok: true, seconds: 412, log: [] }, { name: 'web', label: 'Vite', ok: true, seconds: 9, log: [] }] }) });
  await expect(dialog(page)).toContainText('Probada el 12 feb 2027');
  await expect(dialog(page)).toContainText('Docker Compose respondió en 7 min');
  await inView(page, 'Usar esta receta');
  await shots(page, 'ai-done');
  await press(page, 'Usar esta receta');
  await expect(dialog(page)).toContainText('Guardado en tu tablero');
  await expect(main(page)).toHaveText('Cerrar');
  expect(of('POST /')[0].body).toEqual({ hash: 'a2', replace: false });
});

test('the AI is stopped at any moment, and what it could not do is said', async ({ page }) => {
  let ai = loop({ state: 'review', stack: AI_STACK, hash: 'a1' });
  await open(page, { answers: { 'GET /': () => ({ json: recipe({ ai }, NEEDS_AI) }), 'DELETE /ai': () => { ai = loop({ state: 'cancelled' }); return { json: ai }; } } });
  await foot(page).getByRole('button', { name: 'Detener' }).click();
  await expect(dialog(page)).toContainText('Detenida.');
  await expect(main(page)).toHaveText('Que la IA la prepare y la pruebe');
  ai = loop({ state: 'failed', attempt: 3, code: 'trial', reason: 'the app did not start', stack: AI_STACK, trial: FAILED });
  await page.reload();
  await expect(dialog(page)).toContainText('Abajo está lo último que dijo');
  await expect(dialog(page)).toContainText('ECONNREFUSED');
  await expect(main(page)).toHaveText('Que la IA lo intente otra vez');
  await shots(page, 'ai-failed');
  ai = loop({ state: 'failed', code: 'gave_up', reason: 'It needs the university login server.' });
  await page.reload();
  await expect(dialog(page)).toContainText('It needs the university login server.');
  await shots(page, 'ai-gave-up');
  ai = loop({ state: 'cancelled', code: 'board_stopped' });
  await page.reload();
  await expect(dialog(page)).toContainText('El tablero se reinició');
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
  await inView(page, 'Cancelar la prueba');
  await shots(page, 'trial-running');
  now = FAILED;
  await expect(dialog(page)).toContainText('web · Vite respondió en 9 s');
  await expect(dialog(page)).toContainText('api · NestJS no respondió');
  await expect(page.getByRole('region', { name: 'Últimas líneas de api · NestJS' })).toContainText('ECONNREFUSED');
  await shots(page, 'trial-failed');
  await expect(main(page)).toHaveText('Que la IA la prepare y la pruebe');
  const polls = of('GET /try').length;
  await page.waitForTimeout(1800);
  expect(of('GET /try').length, 'a finished trial is not asked about again').toBe(polls);
});

test('after a trial that failed, the AI starts from the commands already accepted; one failed before opening does not count', async ({ page }) => {
  let get = recipe();
  const { of } = await open(page, { answers: { 'GET /': () => ({ json: get }), 'POST /try': () => { get = recipe({ trial: FAILED }); return { status: 202, json: FAILED }; }, 'POST /ai': { status: 202, json: loop() }, 'GET /ai': { json: loop() } } });
  const askAi = async () => { await press(page, 'Que la IA la prepare y la pruebe'); await press(page, 'Aceptar y empezar'); await expect(foot(page).getByRole('button', { name: 'Detener' })).toBeVisible(); };
  await press(page, 'Probar una vez');
  await press(page, 'Aceptar y probar');
  await askAi();
  await page.reload();
  await askAi();
  expect(of('POST /ai').map((x) => x.body)).toEqual([{ hash: 'p1', accept: true }, { accept: true }]);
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

for (const [errorCode, errorInfo, text] of [['trial_too_long', { n: 15 }, 'La prueba se cortó: tardó más de 15 min.'], ['trial_board_stopped', null, 'El tablero se detuvo durante la prueba.'], [null, null, 'raw'],
  ['port_busy', { port: 8080, who: { kind: 'task', issue: 12 } }, 'El puerto 8080 está ocupado por la tarea #12. Deténlo y prueba otra vez.']]) {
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

test('a good trial is the only green one, and then using it is what is left; editing it takes both away', async ({ page }) => {
  let get = recipe();
  const good = trial({ state: 'done', ok: true, services: [{ name: 'web', label: 'Vite', ok: true, seconds: 9, log: [] }, { name: 'api', label: 'NestJS', ok: true, seconds: 4, log: [] }] });
  const { of } = await open(page, { answers: { 'GET /': () => ({ json: get }), 'POST /try': () => { get = recipe({ trial: good, proposalTried: TRIED }); return { status: 202, json: trial() }; }, 'GET /try': { json: { trial: good, tried: TRIED } }, 'POST /': (b) => ({ json: recipe({ source: 'board', stack: b.stack, tried: TRIED }) }) } });
  await press(page, 'Probar una vez');
  await press(page, 'Aceptar y probar');
  await expect(dialog(page)).toContainText('Todo respondió');
  await expect(dialog(page)).toContainText('Probada el 12 feb 2027');
  await inView(page, 'Usar esta receta');
  await shots(page, 'tried');
  await press(page, 'Editar a mano');
  await page.getByLabel('Compilar').fill('npm run build');
  await expect(dialog(page)).toContainText('Lista para probar');
  await expect(dialog(page)).not.toContainText('Todo respondió');
  await expect(main(page)).toHaveText('Probar una vez');
  await page.getByLabel('Compilar').fill('');
  await press(page, 'Usar esta receta');
  await expect(dialog(page)).toContainText('Guardado en tu tablero');
  expect(of('POST /')[0].body).toEqual({ stack: STACK, replace: false });
});

test('an existing recipe: which one rules, the differences, and replacing only from there', async ({ page }) => {
  const file = '~/.config/live-monitor/stacks/ana/tienda.json';
  const { of } = await open(page, { get: recipe({ source: 'machine', file, current: OWN, tried: TRIED }), answers: {
    'POST /': (body) => ({ json: recipe({ source: 'board', stack: body.stack, current: body.stack }) }),
  } });
  await expect(dialog(page)).toContainText(file);
  await expect(dialog(page)).toContainText('Probada el 12 feb 2027');
  await expect(dialog(page).getByRole('button', { name: 'Editar a mano' })).toHaveCount(0);
  await expect(dialog(page).getByRole('button', { name: /Reemplazar|IA/ })).toHaveCount(0);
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
  let get = recipe({ proposalTried: TRIED });
  const { of } = await open(page, { answers: {
    'GET /': () => ({ json: get }),
    'POST /': (body) => (body.replace ? { json: recipe({ source: 'board', stack: body.stack }) } : { status: 409, json: { error: 'raw', code: 'recipe_exists' } }),
  } });
  await expect(dialog(page)).toContainText('Probada');
  get = recipe({ source: 'repo', file: '.board/stack.json', current: OWN });
  await press(page, 'Usar esta receta');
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
  await expect(dialog(page)).toContainText('Lista para probar');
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
  let startRecipe = recipe({}, VALUES);
  await page.route('**/api/projects', (r) => r.fulfill({ status: 201, json: { id: 'tienda', name: 'Tienda', startRecipe } }));
  await page.getByLabel('Ruta del checkout local').fill('C:/src/tienda');
  await press(page, 'Importar');
  await expect(dialog(page)).toContainText('Importado: Tienda');
  await expect(page.getByLabel('Ruta del checkout local')).toHaveCount(0);
  await expect(dialog(page)).toContainText('Faltan 3 valores');
  await shots(page, 'import');
  await press(page, 'Ahora no');
  await expect(page.locator('#closed')).toBeVisible();
  startRecipe = null; // nothing web: the dialog just closes
  await page.reload();
  await page.getByLabel('Ruta del checkout local').fill('C:/src/tienda');
  await press(page, 'Importar');
  await expect(page.locator('#closed')).toBeVisible();
});

test('the AI\'s warnings are its own words, never a link; a docker service says what it waits for', async ({ page }) => {
  const warnings = ['The login needs https://example.com, <b>not</b> set up'];
  await open(page, { get: recipe({ ai: loop({ state: 'review', stack: AI_STACK, hash: 'a1', warnings }) }, NEEDS_AI) });
  const box = page.locator('.start-recipe-warnings');
  await expect(box).toContainText('Lo que la IA avisa');
  await expect(box.locator('li')).toHaveText(warnings);
  await expect(box.locator('a, b')).toHaveCount(0);
  const waiting = (names) => trial({ state: 'starting', services: [{ name: 'web', label: 'web', ok: null, seconds: null, log: [], waiting: names ? { code: 'containers', names } : { code: 'command' } }] });
  await open(page, { get: recipe({ trial: waiting(['migrate', 'db']) }) });
  await expect(page.locator('.start-recipe-answers')).toContainText('web: esperando a migrate, db');
  await open(page, { get: recipe({ trial: waiting() }) });
  await expect(page.locator('.start-recipe-answers')).toContainText('sus comandos todavía no terminan');
});
