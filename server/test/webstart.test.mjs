import './isolate.mjs';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { removeTree, tempDir } from './teardown.mjs';
import { decideStart, hasWebApp, readProject, withoutComments } from '../src/webstart.js';
import { detectProfile } from '../src/profiles.js';
import { stackProblem } from '../src/stack.js';

/** What the board reads in a web project to propose how to start it. */

const dirs = [];
after(() => Promise.all(dirs.map(removeTree)));
function repo(files) {
  const dir = tempDir('hfsmon-webstart-');
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
}
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
/** The proposal of these files; `compose` is what docker would have said, and `recipe` what comes of it. */
async function propose(files, { compose = null, recipe = null, ...answers } = {}) {
  const dir = typeof files === 'string' ? files : repo(files);
  const given = [];
  const p = decideStart(await readProject(dir, answers), compose, { ...answers, composeRecipe: (c, o) => { given.push(o); return structuredClone(recipe); } });
  return Object.assign(p, { given });
}
const codes = (list) => list.map((n) => n.code);
const asides = (p) => p.aside.map((a) => `${a.kind} ${a.file}`);

const vite = (framework, scripts = { dev: 'vite', build: 'vite build', preview: 'vite preview' }) => ({
  name: 'web', scripts, dependencies: { [framework]: '1' }, devDependencies: { vite: '7' },
});
const WEB = { 'web/package.json': vite('vue'), 'web/package-lock.json': '{}', 'web/index.html': '' };
const API = { 'api/package.json': { name: 'api', dependencies: { '@nestjs/core': '11' } } };
const PROXY = "export default { server: { proxy: { '/api': `http://localhost:${process.env.API_PORT ?? 3000}` } } };";

const composed = (more) => ({ docker: 'ok', files: [{ value: 'compose.yaml', label: 'compose.yaml' }], file: 'compose.yaml', ask: false, problem: null, services: [], pages: [], brings: null, ...more });
const PAGE = composed({
  brings: 'page', pages: [{ service: 'web', dir: 'web', label: 'web' }],
  services: [{ name: 'web', role: 'front', dir: 'web', label: 'web' }, { name: 'api', role: 'back', dir: 'api', label: 'api' }, { name: 'db', role: 'db', dir: null, label: 'db' }],
});
const recipeOf = (more) => ({
  how: 'compose', stack: { services: { web: { command: 'docker compose up' } } }, fixedPorts: [], values: [], reasons: [], notes: [], ...more,
});

/* ------------------------------------------------------- one front end */

test('a front end that calls nothing starts alone, in its folder, whatever else the repository holds', async () => {
  const dir = repo({
    ...WEB, 'README.md': '# app', 'web/Dockerfile': 'FROM nginx', 'pyproject.toml': '[project]', 'ocr/requirements.txt': 'numpy', 'compose.yaml': '', '.env.example': 'ROBOT_KEY=x',
    'bench/go.mod': '', 'api/pom.xml': '', 'tools/panel/package.json': vite('vue'), 'tools/panel/index.html': '',
  });
  const p = await propose(dir);
  assert.deepEqual([p.level, p.how, p.front, p.reasons, p.questions, p.fixedPorts, p.file, p.cut], ['ready', 'native', 'web', [], [], [], null, null]);
  assert.deepEqual(p.fronts, [{ dir: 'web', label: 'Vue (Vite)' }], 'a tool is not one more application');
  assert.deepEqual(p.apps, [{ role: 'front', dir: 'web', label: 'Vue (Vite)' }]);
  assert.deepEqual(p.stack, {
    installCommand: 'npm --prefix web install', installFolders: ['web'], requireHealthy: true,
    services: { web: { label: 'Vue (Vite)', command: 'npm run dev -- --port {port} --strictPort --host 127.0.0.1', cwd: 'web', healthPath: '/' } },
  });
  assert.equal(stackProblem(p.stack), null);
  assert.deepEqual(asides(p).sort(), ['compose compose.yaml', 'dockerfile web/Dockerfile', 'go bench/go.mod', 'java api/pom.xml', 'python ocr/requirements.txt', 'python pyproject.toml']);
  assert.equal(detectProfile(repo(WEB)), 'node-web', 'a repository with no manifest at its root is still a web project');
});

test('each tool gets its port, its host and no browser tab', async () => {
  const command = async (files) => { const { web } = (await propose(files)).stack.services; return [web.command, web.env]; };
  assert.deepEqual(await command({ 'package.json': { scripts: { serve: 'vue-cli-service serve --open' }, devDependencies: { '@vue/cli-service': '5' } }, 'package-lock.json': '{}' }),
    ['npm run serve -- --port {port} --host 127.0.0.1', { BROWSER: 'none' }]);
  assert.deepEqual(await command({ 'package.json': { scripts: { start: 'ng serve -o' }, dependencies: { '@angular/core': '21' } }, 'yarn.lock': '', 'angular.json': '{}' }),
    ['yarn run start --port {port} --host 127.0.0.1 --open=false', { NG_CLI_ANALYTICS: 'false' }]);
  assert.deepEqual(await command({ 'package.json': { scripts: { ui: 'next dev --turbopack' }, dependencies: { next: '16' } }, 'pnpm-lock.yaml': '' }),
    ['pnpm run ui -p {port} -H 127.0.0.1', undefined]);
  assert.deepEqual(await command({ 'package.json': { ...vite('vue', { dev: 'concurrently "vite web" "tsc -w"' }) }, 'package-lock.json': '{}', 'web/index.html': '' }),
    ['npx --no-install vite web --port {port} --strictPort --host 127.0.0.1', undefined]);
});

test('Next.js: a literal basePath is the health path; one that cannot be read is said', async () => {
  const look = async (config) => {
    const p = await propose({ 'package.json': { scripts: { dev: 'next dev' }, dependencies: { next: '15' } }, 'package-lock.json': '{}', 'next.config.mjs': config });
    return [p.stack.services.web.healthPath, ...codes(p.notes)];
  };
  assert.deepEqual(await look("export default { basePath: '/docs', output: 'standalone' };"), ['/docs']);
  assert.deepEqual(await look("const basePath = '/docs';\nexport default { basePath };"), ['/docs']);
  assert.deepEqual(await look("// basePath: '/old'\nexport default { basePath: '' };"), ['/']);
  for (const unread of ["export default { basePath: process.env.BASE ?? '' };", "import { basePath } from './b.mjs';\nexport default { basePath };"]) {
    assert.deepEqual(await look(unread), ['/', 'base_path'], unread);
  }
});

test('a workspace installs once at the root and builds the shared package it needs', async () => {
  const files = {
    'package.json': { workspaces: ['apps/*', 'packages/*'], packageManager: 'yarn@1.22.0' }, 'yarn.lock': '', 'package-lock.json': '{}',
    'apps/web/package.json': { scripts: { dev: 'next dev' }, dependencies: { next: '16', '@x/shared': '*' } },
    'packages/shared/package.json': { name: '@x/shared', main: 'dist/index.js', scripts: { build: 'tsc' } },
  };
  const p = await propose(files);
  assert.deepEqual([p.level, p.stack.installCommand, p.stack.installFolders, p.stack.buildCommand], ['ready', 'yarn install --frozen-lockfile', undefined, 'yarn --cwd packages/shared run build']);
  const shared = await propose({ ...files, 'packages/shared/src/api.ts': 'fetch("http://localhost:4000/x")' });
  assert.deepEqual([shared.level, shared.reasons[0].file], ['needs_ai', 'packages/shared/src/api.ts:1'], 'the code of a package it uses goes into the page');
  for (const yaml of ['packages:\n- "apps/*"\n', "packages: ['apps/*']\n", 'packages:\n  # the apps\n\n  - apps/*   # all\ncatalog:\n  x: 1\n']) {
    const q = await propose({ 'package.json': {}, 'pnpm-workspace.yaml': yaml, 'pnpm-lock.yaml': '', 'apps/web/package.json': vite('react'), 'apps/web/index.html': '' });
    assert.equal(q.stack.installCommand, 'pnpm install --frozen-lockfile', yaml);
  }
});

test('several lockfiles are a question, and the answer rules', async () => {
  const files = { ...WEB, 'web/pnpm-lock.yaml': '' };
  for (const lockfile of [undefined, 'nope.lock']) {
    const p = await propose(files, { lockfile });
    assert.deepEqual([p.level, p.stack], ['needs_input', null]);
    assert.deepEqual(p.questions, [{ id: 'lockfile', dir: 'web', options: [{ value: 'pnpm-lock.yaml', label: 'pnpm (pnpm-lock.yaml)' }, { value: 'package-lock.json', label: 'npm (package-lock.json)' }] }]);
  }
  const npm = await propose(files, { lockfile: 'package-lock.json' });
  assert.deepEqual([npm.level, npm.questions, npm.stack.installCommand], ['ready', [], 'npm --prefix web install']);
  assert.equal((await propose(files, { lockfile: 'pnpm-lock.yaml' })).stack.installCommand, 'pnpm --dir web install --frozen-lockfile');
  const none = await propose({ 'package.json': vite('vue'), 'index.html': '' });
  assert.deepEqual([none.level, none.notes], ['ready', [{ code: 'no_lockfile', params: { dir: '.' } }]]);
});

/* --------------------------------------------------- what the page calls */

test('a front end that calls something of this machine needs more than itself', async () => {
  const cases = [
    [{ 'web/vite.config.ts': PROXY }, 'fixed_address', 'web/vite.config.ts:1'],
    [{ 'web/vite.config.ts': "export default { server: { proxy: { '/api': 'http://localhost:7420' } } };" }, 'fixed_address', 'web/vite.config.ts:1'],
    [{ 'web/vite.config.ts': "import { target } from './x';\nexport default { server: { proxy: { '/api': target } } };" }, 'fixed_address', 'web/vite.config.ts'],
    [{ 'web/src/a.ts': '// see http://localhost:1/docs\nfetch("http://localhost:3000/items");' }, 'fixed_address', 'web/src/a.ts:2'],
    [{ 'web/src/a.ts': "const u = import.meta.env.VITE_API_URL ?? 'http://localhost:8000';" }, 'fixed_address', 'web/src/a.ts:1'],
    [{ 'web/src/a.ts': 'fetch(import.meta.env.VITE_API_URL + "/x")' }, 'api_variable', 'web/src/a.ts:1'],
    [{ 'web/src/a.ts': 'login(import.meta.env.VITE_KEYCLOAK_URL)' }, 'api_variable', 'web/src/a.ts:1'],
    [{ 'web/src/a.ts': "get('/api/items')" }, 'fixed_address', 'web/src/a.ts'],
    [{ 'web/package.json': vite('vue', { dev: 'concurrently "vite" "node server.mjs"' }) }, 'fixed_address', 'web/package.json'],
    [{ 'web/package.json': { ...vite('vue'), dependencies: { pg: '8' } } }, 'database', 'web/package.json'],
  ];
  for (const [files, code, file] of cases) {
    const p = await propose({ ...WEB, ...files });
    assert.deepEqual([p.level, p.stack, p.how], ['needs_ai', null, null], JSON.stringify(files));
    assert.deepEqual(p.reasons.map((r) => [r.code, r.file]), [[code, file]]);
  }
  const both = await propose({ ...WEB, ...API, 'web/vite.config.ts': PROXY, 'api/Dockerfile': '', 'bench/pom.xml': '' });
  assert.deepEqual(both.reasons[0], { code: 'backend', params: { label: 'NestJS', dir: 'api' }, file: 'api/package.json' });
  assert.deepEqual(both.apps.map((a) => `${a.role} ${a.dir}`), ['front web', 'back api']);
  assert.deepEqual(asides(both).sort(), ['dockerfile api/Dockerfile', 'java bench/pom.xml'], 'what is a reason is not aside');
});

test('what only looks like a call does not lower a front end', async () => {
  const quiet = {
    'web/src/own.ts': "const me = 'http://localhost:5173/';\nnew URL(path, 'http://localhost');",
    'web/src/a.test.ts': 'fetch("http://localhost:9999")', 'web/scripts/check.mjs': 'fetch("http://localhost:9999")', 'web/mock/server.ts': 'fetch("http://localhost:9999")',
    'web/src/remote.ts': "fetch(import.meta.env.VITE_API_URL ?? 'https://api.example.org')",
    'web/vite.config.ts': "export default { server: { proxy: { '/x': 'https://example.org' } } };",
  };
  assert.equal((await propose({ ...WEB, ...quiet })).level, 'ready');
  // The API is the dev server's own.
  assert.equal((await propose({ ...WEB, 'web/src/a.ts': "get('/api/runs')", 'web/server/plugin.ts': 'export const p = { configureServer(server) {} };' })).level, 'ready');
  const next = { 'package.json': { scripts: { dev: 'next dev' }, dependencies: { next: '15' } }, 'package-lock.json': '{}', 'src/ui.tsx': "fetch('/api/items')" };
  assert.deepEqual([(await propose(next)).level, (await propose({ ...next, 'src/app/api/items/route.ts': '' })).level], ['needs_ai', 'ready']);
});

test('no value of an env file is answered, only names and local addresses', async () => {
  const p = await propose({ ...WEB, 'web/src/a.ts': 'fetch(import.meta.env.VITE_API_URL)', 'web/.env.example': 'VITE_API_URL=https://user:hunter2@db.example.org\n' });
  assert.deepEqual(p.reasons, [{ code: 'api_variable', params: { name: 'VITE_API_URL' }, file: 'web/src/a.ts:1' }]);
  assert.doesNotMatch(JSON.stringify(p), /hunter2|example\.org/);
});

/* -------------------------------------------------------------- compose */

test('a compose that brings the page is the recipe, and its values stay as a question', async () => {
  const files = { ...WEB, ...API, 'web/vite.config.ts': PROXY, 'compose.yaml': '', 'bench/compose.yaml': '' };
  const p = await propose(files, { compose: PAGE, recipe: recipeOf({ fixedPorts: [8080], notes: [{ code: 'x', params: {} }] }), filled: ['A'] });
  assert.deepEqual([p.level, p.how, p.file, p.front, p.fixedPorts, p.reasons, codes(p.notes)], ['ready', 'compose', 'compose.yaml', 'web', [8080], [], ['x']]);
  assert.deepEqual(p.given, [{ front: 'web', native: null, filled: ['A'] }]);
  assert.deepEqual(p.apps.map((a) => a.role), ['front', 'back', 'db']);
  assert.deepEqual(asides(p), ['compose bench/compose.yaml']);
  for (const [filled, level] of [[false, 'needs_input'], [true, 'ready']]) {
    const values = [{ name: 'DB_PASSWORD', file: '.env.example', filled }];
    const q = await propose(files, { compose: PAGE, recipe: recipeOf({ values }) });
    assert.deepEqual([q.level, q.questions, !!q.stack], [level, [{ id: 'values', names: values }], true]);
  }
  const calm = await propose({ ...WEB, ...API }, { compose: PAGE, recipe: recipeOf() });
  assert.equal(calm.how, 'compose', 'a compose with the page and its backend is not second-guessed');
});

test('choices come before any recipe: the file, then the page', async () => {
  const files = { ...WEB, 'web/vite.config.ts': PROXY };
  const two = [{ value: 'a.yml', label: 'a.yml' }, { value: 'b.yml', label: 'b.yml' }];
  const p = await propose(files, { compose: { ...PAGE, files: two, ask: true }, recipe: recipeOf() });
  assert.deepEqual([p.level, p.stack, p.questions], ['needs_input', null, [{ id: 'compose', options: two }]]);
  const pages = { ...PAGE, pages: [...PAGE.pages, { service: 'admin', dir: 'admin', label: 'admin' }] };
  const q = await propose(files, { compose: pages, recipe: recipeOf() });
  assert.deepEqual([q.level, q.stack, q.questions.map((x) => x.id), q.questions[0].options.map((o) => o.value)], ['needs_input', null, ['front'], ['web', 'admin']]);
  const chosen = await propose(files, { compose: pages, recipe: recipeOf(), front: 'admin' });
  assert.deepEqual([chosen.level, chosen.front, chosen.given[0].front], ['ready', 'admin', 'admin']);
});

test('a compose with only the backend is joined to the front end, when it covers what the page calls', async () => {
  const back = composed({ brings: 'back', services: [{ name: 'api', role: 'back', dir: 'api', label: 'api' }] });
  const mixed = (web, api = { fixedPort: 3000 }) => recipeOf({ how: 'mixed', fixedPorts: [3000], stack: { services: { compose: { command: 'x', ...api }, web } } });
  const proxied = await propose({ ...WEB, 'web/vite.config.ts': "export default { server: { proxy: { '/api': 'http://localhost:3000' } } };" }, { compose: back, recipe: mixed({}) });
  assert.deepEqual([proxied.level, proxied.how, proxied.given[0].native.services.web.fixedPort], ['ready', 'mixed', undefined]);
  assert.deepEqual(proxied.apps.map((a) => a.role), ['front', 'back']);
  // The browser calls it: the page keeps its usual port, for CORS, and gets the suggested address.
  const direct = { ...WEB, 'web/src/a.ts': 'fetch(import.meta.env.VITE_API_URL)', 'web/.env.example': 'VITE_API_URL=http://localhost:3000/v1\n' };
  const p = await propose(direct, { compose: back, recipe: mixed({ fixedPort: 5173 }) });
  assert.equal(p.level, 'ready');
  assert.deepEqual([p.given[0].native.services.web.fixedPort, p.given[0].native.services.web.env], [5173, { VITE_API_URL: 'http://localhost:3000/v1' }]);
  const clash = await propose(direct, { compose: back, recipe: mixed({ fixedPort: 3000 }) });
  assert.deepEqual([clash.level, clash.stack, codes(clash.reasons)], ['needs_ai', null, ['port_clash', 'api_variable']]);
  const more = await propose({ ...direct, 'web/src/b.ts': 'fetch("http://localhost:8180/realms")' }, { compose: back, recipe: mixed({ fixedPort: 5173 }) });
  assert.equal(more.level, 'needs_ai', 'something it calls is started by nobody');
  assert.ok(more.reasons.some((r) => r.file === 'web/src/b.ts:1'));
});

test('a compose that cannot be used says why, and a stopped docker is a note', async () => {
  const files = { ...WEB, 'web/vite.config.ts': PROXY };
  const problem = { code: 'compose_unreadable', params: {}, file: 'compose.yaml' };
  const p = await propose(files, { compose: composed({ docker: 'missing', problem }) });
  assert.deepEqual([p.level, codes(p.reasons), codes(p.notes)], ['needs_ai', ['compose_unreadable', 'fixed_address'], ['docker_missing']]);
  const refused = await propose(files, { compose: PAGE, recipe: recipeOf({ stack: null, reasons: [{ code: 'compose_outside', params: {}, file: 'compose.yaml' }] }) });
  assert.deepEqual([refused.level, refused.how, codes(refused.reasons)], ['needs_ai', null, ['compose_outside', 'fixed_address']]);
});

/* ------------------------------------------------- none, collection, others */

test('nothing web to start: a library, notes, a server with no page', async () => {
  for (const files of [{}, { 'package.json': { bin: 'x.js', dependencies: { chalk: '4' }, scripts: { start: 'node .' } } }, { 'README.md': '#', 'notes/a.md': '' }, { 'requirements.txt': 'flask' }, { 'Cargo.toml': '' }, API]) {
    const p = await propose(files);
    assert.deepEqual([p.level, p.how, p.stack, p.reasons, p.questions, p.notes, p.fronts], ['none', null, null, [], [], [], []]);
  }
  assert.equal(hasWebApp(repo({ 'README.md': '#' })), false);
  assert.equal(hasWebApp(repo(API)), true);
  assert.equal(hasWebApp(path.join(dirs[0], 'nope')), false);
});

test('a web application the board has no commands for needs an AI', async () => {
  const pages = await propose({ 'Cargo.toml': '', 'crates/ui/templates/base.html': '' });
  assert.deepEqual([pages.level, pages.reasons], ['needs_ai', [{ code: 'backend', params: { label: 'Rust', dir: '.' }, file: 'Cargo.toml' }]]);
  const astro = await propose({ 'site/package.json': { scripts: { dev: 'astro dev' }, dependencies: { astro: '5' } } });
  assert.deepEqual([astro.level, astro.reasons], ['needs_ai', [{ code: 'unknown_app', params: { dir: 'site', label: 'Astro' } }]]);
  const silent = await propose({ ...WEB, 'web/package.json': vite('vue', { build: 'vite build' }) });
  assert.deepEqual([silent.level, silent.reasons], ['needs_ai', [{ code: 'no_script', params: { dir: 'web' } }]]);
});

test('a compose with no page: an API of the project starts, a test bench deep in it does not', async () => {
  const back = composed({ brings: 'back', services: [{ name: 'api', role: 'back', dir: '.', label: 'api' }] });
  const notes = [{ code: 'compose_api_only', params: {} }];
  const api = await propose({ 'requirements.txt': 'fastapi' }, { compose: back, recipe: recipeOf({ notes }) });
  assert.deepEqual([api.level, codes(api.notes)], ['ready', ['compose_api_only']]);
  const page = await propose({ 'requirements.txt': 'fastapi', 'app/static/index.html': '' }, { compose: back, recipe: recipeOf({ notes }) });
  assert.deepEqual([page.level, codes(page.notes)], ['ready', []]);
  const deep = await propose({ 'Cargo.toml': '' }, { compose: { ...PAGE, file: 'docker/bulk/compose.yaml' }, recipe: recipeOf() });
  assert.equal(deep.level, 'none');
});

test('several front ends are a question; independent ones with nothing at the root, a collection', async () => {
  const app = (dir) => ({ [`${dir}/package.json`]: vite('vue'), [`${dir}/package-lock.json`]: '{}', [`${dir}/index.html`]: '' });
  const pair = { ...app('web'), ...app('admin') };
  for (const front of [undefined, 'nope', '../web']) {
    const p = await propose(pair, { front });
    assert.deepEqual([p.level, p.stack, p.front, p.apps], ['needs_input', null, null, []]);
    assert.deepEqual(p.questions, [{ id: 'front', options: [{ value: 'admin', label: 'Vue (Vite) (admin)' }, { value: 'web', label: 'Vue (Vite) (web)' }] }]);
  }
  const web = await propose(pair, { front: 'web' });
  assert.deepEqual([web.level, web.questions, web.stack.services.web.cwd], ['ready', [], 'web']);

  const many = { ...app('m1/a'), ...app('m1/b'), ...app('m2/c/web'), 'm2/c/web/vite.config.ts': PROXY, 'm2/c/api/pom.xml': '', 'm1/z/pom.xml': '' };
  const all = await propose(many);
  assert.deepEqual([all.level, all.questions[0].id, all.fronts.length], ['collection', 'front', 3]);
  assert.equal((await propose(many, { front: 'm1/a' })).level, 'ready');
  const one = await propose(many, { front: 'm2/c/web' });
  assert.deepEqual(one.reasons.map((r) => r.file), ['m2/c/api/pom.xml', 'm2/c/web/vite.config.ts:1'], 'only what is beside it');
  assert.equal((await propose({ ...many, 'package.json': {} })).level, 'needs_input');
});

/* ---------------------------------------------------------------- the look */

test('git says which files there are: the ignored ones are not walked, the new ones are said', async () => {
  const dir = repo({ ...WEB, '.gitignore': 'copies/\n', 'copies/x/package.json': vite('vue'), 'copies/x/index.html': '' });
  git(dir, 'init', '-q');
  const fresh = await propose(dir);
  assert.deepEqual([fresh.level, fresh.fronts.length, codes(fresh.notes)], ['ready', 1, ['not_committed']]);
  git(dir, 'add', '.');
  assert.deepEqual((await propose(dir)).notes, []);
  const walked = await propose({ ...WEB, 'web/node_modules/x/pom.xml': '', '.venv/pom.xml': '', 'py/pyvenv.cfg': '', 'py/pom.xml': '', 'tests/pom.xml': '' });
  assert.deepEqual([walked.level, walked.aside], ['ready', []]);
});

test('a folder or script name never becomes a second command', async () => {
  for (const name of ['dev & echo PWNED>pwned.txt &', 'dev$(id)', 'dev`id`', 'dev;id', 'dev|id', '%PATH%', 'dev\nid', '--prefix']) {
    const p = await propose({ ...WEB, 'web/package.json': vite('react', { [name]: 'vite' }) });
    assert.deepEqual([p.level, p.stack, codes(p.reasons)], ['needs_ai', null, ['unsafe_name']], name);
  }
  for (const dir of ['a&ver&rem', 'a$(id)', 'a;id', '-x', 'a%PATH%', "a'b"]) {
    const p = await propose(Object.fromEntries(Object.entries(WEB).map(([f, v]) => [f.replace(/^web/, dir), v])));
    assert.deepEqual([p.stack, codes(p.reasons)], [null, ['unsafe_name']], dir);
  }
  const spaced = await propose({ 'mi página/package.json': vite('vue'), 'mi página/index.html': '', 'mi página/package-lock.json': '{}' });
  assert.deepEqual([spaced.level, spaced.stack.installCommand], ['ready', 'npm --prefix "mi página" install']);
});

test('nothing outside the project is read, by path or by link', async () => {
  const outside = repo({ 'index.html': '', 'package.json': vite('vue'), 'src/a.ts': 'fetch("http://localhost:3000")' });
  const out = await propose({ 'package.json': vite('vue', { dev: `vite ../${path.basename(outside)}` }), 'package-lock.json': '{}' });
  assert.deepEqual(codes(out.reasons), ['unsafe_name']);
  const linked = repo({ 'package.json': vite('vue', { dev: 'vite linked' }), 'package-lock.json': '{}' });
  symlinkSync(outside, path.join(linked, 'linked'), 'junction');
  assert.deepEqual(codes((await propose(linked)).reasons), ['unsafe_name']);
});

test('text of the repository is shown as one short line', async () => {
  const deep = `${'d'.repeat(90)}/${'e'.repeat(90)}`;
  const p = await propose({
    [`${deep}/package.json`]: vite('vue', { [`serve\n${'x'.repeat(1500)}`]: 'vite' }), [`${deep}/index.html`]: '', [`${deep}/a/requirements.txt`]: 'flask',
  });
  assert.equal(p.level, 'needs_ai');
  JSON.stringify(p, (k, v) => { if (typeof v === 'string') assert.ok(v.length <= 160 && !/[\p{Cc}\p{Cf}\p{Zl}]/u.test(v), JSON.stringify(v)); return v; });
});

test('odd manifests and hostile text: an answer, and in time', async () => {
  for (const json of [{ workspaces: 7, scripts: 'x', dependencies: { vite: '1' } }, { workspaces: [1, null, '('], scripts: { dev: 5 } }, []]) {
    assert.equal((await propose({ ...WEB, 'package.json': json })).level, 'ready');
  }
  const nasty = [' /*', ' //', 'http://localhost:${', 'process.env.A ?? ', '\n ', "'/a':", 'http://localhost:3000 ', 'basePath: '];
  for (const text of nasty) {
    const body = text.repeat(Math.floor(190_000 / text.length));
    const from = Date.now();
    await propose({ ...WEB, 'web/vite.config.ts': body, 'web/src/a.ts': body, 'web/.env': body, 'api/main.py': body });
    // flaky-ok: it takes 0.1 s, a hundredth of the limit; an expression that backtracks over 190 KB takes minutes
    assert.ok(Date.now() - from < 10_000, `${JSON.stringify(text)} took ${Date.now() - from} ms`);
  }
  const from = Date.now();
  await propose({ ...WEB, 'package.json': { workspaces: [`${'*a'.repeat(40)}!`] } });
  assert.ok(Date.now() - from < 10_000); // flaky-ok: as above; that glob has 40 stars to backtrack over
  const big = await propose({ ...WEB, 'web/src/big.ts': 'x'.repeat(600_000) });
  assert.deepEqual([big.level, big.cut], ['needs_ai', 'files'], 'a look that did not finish is not ready');
});

test('comments are blanked in place', () => {
  assert.equal(withoutComments('a // b\nc /* d\ne */ f "http://x" /* open'), 'a     \nc     \n     f "http://x" /* open');
  assert.equal(withoutComments('// a'), '    ');
});
