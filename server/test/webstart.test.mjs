import './isolate.mjs';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { removeTree, tempDir } from './teardown.mjs';
import { proposeStart, hasWebApp, withoutComments } from '../src/webstart.js';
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
const codes = (p, level) => p.notes.filter((n) => !level || n.level === level).map((n) => n.code);

const main = (listen, extra = '') => `import { NestFactory } from '@nestjs/core';
async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  ${extra}
  await app.listen(${listen});
}
bootstrap();
`;
const nest = (scripts = { build: 'nest build', start: 'nest start', 'start:dev': 'nest start --watch', 'start:prod': 'node dist/main' }) => ({
  name: 'api', scripts, dependencies: { '@nestjs/core': '11', '@nestjs/common': '11' },
});
const vite = (framework, scripts = { dev: 'vite', build: 'vite build', preview: 'vite preview' }) => ({
  name: 'web', scripts, dependencies: { [framework]: '1' }, devDependencies: { vite: '7' },
});
const PROXY = "export default { server: { proxy: { '/api': `http://localhost:${process.env.API_PORT ?? 3000}` } } };";

test('separate folders: each app in its folder, its own install, ports by environment', async () => {
  const dir = repo({
    'README.md': '# app',
    'backend/package.json': nest(), 'backend/package-lock.json': '{}', 'backend/src/main.ts': main('process.env.PORT ?? 3000'),
    'frontend/package.json': vite('vue'), 'frontend/pnpm-lock.yaml': '', 'frontend/index.html': '', 'frontend/vite.config.ts': PROXY,
  });
  const p = await proposeStart(dir);
  assert.equal(p.status, 'complete', JSON.stringify(p.notes));
  assert.deepEqual(p.notes, []);
  assert.deepEqual(p.stack, {
    installCommand: 'pnpm --dir frontend install --frozen-lockfile && npm --prefix backend install',
    installFolders: ['frontend', 'backend'],
    requireHealthy: true,
    services: {
      web: {
        label: 'Vue (Vite)', command: 'pnpm run dev --port {port} --strictPort --host 127.0.0.1', cwd: 'frontend',
        healthPath: '/', env: { API_PORT: '{port:api}' },
      },
      api: { label: 'NestJS', command: 'npm run start', cwd: 'backend', portEnv: 'PORT', healthPath: '/', healthAny: true },
    },
  });
  assert.equal(stackProblem(p.stack), null);
  assert.equal(detectProfile(dir), 'node-web', 'a repository with no manifest at its root is still a web project');
});

test('one package with both apps: the front end is taken out of the script that runs them together', async () => {
  const p = await proposeStart(repo({
    'package.json': {
      scripts: { dev: 'tsc -p api && concurrently -k "node api/dist/main.js" "vite web"', start: 'node api/dist/main.js', build: 'tsc -p api && vite build web' },
      dependencies: { '@nestjs/core': '1', react: '1' }, devDependencies: { vite: '1' },
    },
    'package-lock.json': '{}', 'web/index.html': '',
    'web/vite.config.ts': 'const api = `http://127.0.0.1:${process.env.PUERTO_API ?? 18300}`;\nexport default { server: { proxy: { "/api": api } } };',
    'api/src/main.ts': 'const puerto = Number(process.env.PUERTO_API ?? 18300);\nconst app = await NestFactory.create(A);\nawait app.listen(puerto, "127.0.0.1");',
  }));
  assert.equal(p.status, 'complete', JSON.stringify(p.notes));
  assert.equal(p.stack.buildCommand, 'npm run build');
  assert.equal(p.stack.services.web.command, 'npx --no-install vite web --port {port} --strictPort --host 127.0.0.1');
  assert.deepEqual(p.stack.services.web.env, { PUERTO_API: '{port:api}' });
  assert.equal(p.stack.services.api.command, 'npm run start');
  assert.equal(p.stack.services.api.portEnv, 'PUERTO_API');
});

test('compiled code found inside a combined script runs with node itself, not through the package manager', async () => {
  for (const lock of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
    const p = await proposeStart(repo({
      'package.json': {
        scripts: { dev: 'concurrently "vite" "node dist/main"', build: 'nest build' },
        dependencies: { '@nestjs/core': '1', react: '1' }, devDependencies: { vite: '1' },
      },
      [lock]: '{}', 'index.html': '', 'vite.config.js': PROXY, 'src/main.ts': main('process.env.PORT'),
    }));
    assert.equal(p.stack.services.api.command, 'node dist/main', lock);
    assert.match(p.stack.services.web.command, /^(npx --no-install|pnpm exec|yarn run) vite /);
  }
});

test('Next.js: a literal basePath is the health path; one that cannot be read is said', async () => {
  const look = async (config) => {
    const p = await proposeStart(repo({
      'package.json': { scripts: { dev: 'next dev' }, dependencies: { next: '15' } }, 'package-lock.json': '{}', 'next.config.mjs': config,
    }));
    return [p.stack.services.web.healthPath, ...codes(p)];
  };
  assert.deepEqual(await look("export default { basePath: '/docs', output: 'standalone' };"), ['/docs']);
  assert.deepEqual(await look('module.exports = {\n  "basePath": "/a/b"\n};'), ['/a/b']);
  assert.deepEqual(await look("const basePath = '/docs';\nexport default { basePath };"), ['/docs']);
  assert.deepEqual(await look("// basePath: '/old'\nexport default { basePath: '' };"), ['/']);
  assert.deepEqual(await look("export default { rewrites: async () => [{ source: '/x', destination: '/y', basePath: false }] };"), ['/']);
  for (const unread of ["export default { basePath: process.env.BASE ?? '' };", "export default { basePath: '/a' + x };", "import { basePath } from './b.mjs';\nexport default { basePath };"]) {
    assert.deepEqual(await look(unread), ['/', 'base_path'], unread);
  }
});

test('a workspace installs once at the root and builds the shared package it needs', async () => {
  const p = await proposeStart(repo({
    'package.json': { workspaces: ['apps/*', 'packages/*'], packageManager: 'yarn@1.22.0' }, 'yarn.lock': '',
    'apps/api/package.json': { ...nest(), dependencies: { '@nestjs/core': '1', '@x/shared': '*' } },
    'apps/api/src/main.ts': main('config.get<number>("API_PORT", 3001)'),
    'apps/web/package.json': { scripts: { ui: 'next dev --turbopack' }, dependencies: { next: '16', react: '19' } },
    'apps/web/next.config.ts': 'export default { rewrites: () => [{ source: "/api/:p*", destination: `${process.env.API_ORIGIN}/api/:p*` }] };',
    'packages/shared/package.json': { name: '@x/shared', main: 'dist/index.js', scripts: { build: 'tsc' } },
    'packages/ui/package.json': { name: '@x/ui', scripts: { dev: 'vite build --watch' }, devDependencies: { vite: '1', react: '1' } },
  }));
  assert.equal(p.status, 'complete', JSON.stringify(p.notes));
  assert.equal(p.stack.installCommand, 'yarn install --frozen-lockfile');
  assert.equal(p.stack.installFolders, undefined);
  assert.equal(p.stack.buildCommand, 'yarn --cwd packages/shared run build');
  assert.equal(p.stack.services.web.command, 'yarn run ui -p {port} -H 127.0.0.1');
  assert.deepEqual(p.stack.services.web.env, { API_ORIGIN: 'http://127.0.0.1:{port:api}' });
  assert.equal(p.stack.services.api.portEnv, 'API_PORT');
});

test('pnpm-workspace.yaml members share the root install', async () => {
  const p = await proposeStart(repo({
    'package.json': {}, 'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n", 'pnpm-lock.yaml': '',
    'apps/web/package.json': vite('react'), 'apps/web/index.html': '', 'apps/web/vite.config.js': PROXY,
    'apps/api/package.json': nest(), 'apps/api/src/main.ts': main('process.env.PORT || 3000'),
  }));
  assert.equal(p.status, 'complete', JSON.stringify(p.notes));
  assert.equal(p.stack.installCommand, 'pnpm install --frozen-lockfile');
  assert.equal(p.stack.services.api.command, 'pnpm run start');
});

const angular = (proxyFile) => ({
  'web/package.json': { scripts: { start: 'ng serve' }, dependencies: { '@angular/core': '21' } }, 'web/package-lock.json': '{}',
  'web/angular.json': { projects: { web: { architect: { serve: { options: { proxyConfig: proxyFile } } } } } },
  'api/package.json': nest(), 'api/package-lock.json': '{}', 'api/src/main.ts': main('process.env.PORT ?? 3000'),
});

test('Angular: a proxy that reads the port is used; a JSON one says what to change', async () => {
  const ok = await proposeStart(repo({
    ...angular('proxy.conf.js'),
    'web/proxy.conf.js': "module.exports = { '/api': { target: `http://localhost:${process.env.API_PORT || 3000}` } };",
  }));
  assert.equal(ok.status, 'complete', JSON.stringify(ok.notes));
  assert.deepEqual(ok.notes, []);
  assert.equal(ok.stack.services.web.command, 'npm run start -- --port {port} --host 127.0.0.1');
  assert.deepEqual(ok.stack.services.web.env, { NG_CLI_ANALYTICS: 'false', API_PORT: '{port:api}' });

  const json = await proposeStart(repo({ ...angular('proxy.conf.json'), 'web/proxy.conf.json': '{\n"/api": { "target": "http://localhost:3000" } }' }));
  assert.equal(json.status, 'partial');
  assert.deepEqual(codes(json, 'missing'), ['proxy_json']);
  assert.equal(json.notes[0].places, 'web/proxy.conf.json:2');
});

const pair = (web, api = main('process.env.PORT ?? 3000', 'app.enableCors();'), front = vite('react')) => ({
  'web/package.json': front, 'web/package-lock.json': '{}', 'web/index.html': '', ...web,
  'api/package.json': nest(), 'api/package-lock.json': '{}', 'api/src/main.ts': api,
});

test('a backend address written in the code is explained, not guessed around', async () => {
  const p = await proposeStart(repo(pair({
    'web/src/api.ts': '// see http://localhost:3000/docs\nexport const get = () =>\n  fetch("http://localhost:3000/items");\n',
    'web/src/api.spec.ts': 'fetch("http://localhost:3000")',
  })));
  assert.equal(p.status, 'partial');
  assert.deepEqual(codes(p), ['api_url_fixed']);
  assert.equal(p.notes[0].places, 'web/src/api.ts:3');
  assert.match(p.notes[0].message, /environment variable/);
});

test('an address read from the environment gets the assigned port and keeps its path; CORS from the environment gets the front end', async () => {
  const p = await proposeStart(repo(pair(
    { 'web/src/api.ts': "const base = import.meta.env.VITE_API_URL ?? 'http://localhost:3000/api/v1';" },
    main('process.env.PORT ?? 3000', "app.enableCors({ origin: process.env.WEB_ORIGIN ?? 'http://localhost:5173' });"),
  )));
  assert.equal(p.status, 'complete');
  assert.deepEqual(p.stack.services.web.env, { VITE_API_URL: 'http://127.0.0.1:{port:api}/api/v1' });
  assert.deepEqual(p.stack.services.api.env, { WEB_ORIGIN: 'http://127.0.0.1:{port:web}' });
  assert.deepEqual(codes(p), ['phone', 'cors_env']);

  const byFile = await proposeStart(repo(pair({ 'web/src/a.ts': 'fetch(import.meta.env.VITE_API_BASE + "/x")', 'web/.env.example': 'VITE_API_BASE=http://localhost:3000/api\n' })));
  assert.deepEqual(byFile.stack.services.web.env, { VITE_API_BASE: 'http://127.0.0.1:{port:api}/api' });
  assert.deepEqual(codes(byFile), ['phone']);
  const noPath = await proposeStart(repo(pair({ 'web/src/a.ts': 'fetch(import.meta.env.VITE_API_BASE + "/x")' })));
  assert.deepEqual(codes(noPath), ['path_assumed', 'phone']);
});

test('CORS closed to a fixed origin, or never enabled, is said', async () => {
  const web = { 'web/src/a.ts': "const u = import.meta.env.VITE_API_URL ?? 'http://localhost:3000';" };
  const fixed = await proposeStart(repo(pair(web, main('process.env.PORT ?? 3000', "app.enableCors({ origin: ['http://localhost:5173'] });"))));
  assert.deepEqual(codes(fixed, 'missing'), ['cors_fixed']);
  const none = await proposeStart(repo(pair(web, main('process.env.PORT ?? 3000'))));
  assert.equal(none.status, 'partial', 'it would open and answer nothing');
  assert.deepEqual(codes(none), ['phone', 'cors_missing']);
});

test('what cannot be told is missing, never invented', async () => {
  const web = { 'web/vite.config.ts': PROXY };
  const cases = [
    [pair(web, main('3000')), 'back_port_fixed'],
    [pair(web, 'const PORT = 3000;\nconst app = await NestFactory.create(A);\napp.listen(PORT);'), 'back_port_fixed'],
    [pair(web, main('settings.port')), 'back_port_unknown'],
    [pair({ 'web/vite.config.ts': "export default { server: { proxy: { '/api': 'http://localhost:3000' } } };" }), 'proxy_fixed'],
    [pair(web, undefined, vite('react', { build: 'vite build' })), 'front_script'],
    [{ ...pair(web), 'api/package.json': nest({ build: 'nest build' }) }, 'back_script'],
    [{ ...pair(web), 'api/package.json': nest({ start: 'node dist/main.js' }) }, 'back_build'],
    [{ ...pair(web), 'api/package.json': nest({ start: 'cross-env PORT=3000 nest start' }) }, 'port_in_script'],
    [pair({}), 'link_unknown'],
    [{ ...pair(web), 'admin/package.json': vite('vue'), 'admin/index.html': '' }, 'several_fronts'],
    [{ ...pair(web), 'mail/package.json': nest(), 'mail/src/main.ts': main('process.env.PORT') }, 'several_backs'],
    [{ 'package.json': nest(), 'src/main.ts': main('process.env.PORT') }, 'no_front'],
  ];
  for (const [files, code] of cases) {
    const p = await proposeStart(repo(files));
    assert.equal(p.status, 'partial', code);
    assert.deepEqual(codes(p, 'missing'), [code]);
    assert.ok(p.notes.every((n) => !/\{\w+\}/.test(n.message)), code);
  }
});

test('a front end alone starts; projects with no web application get nothing', async () => {
  const alone = await proposeStart(repo({ 'package.json': vite('vue', { serve: 'vue-cli-service serve --open' }), 'index.html': '', 'package-lock.json': '{}' }));
  assert.equal(alone.status, 'partial', 'Vite is there but nothing runs it');
  const cli = await proposeStart(repo({ 'package.json': { scripts: { serve: 'vue-cli-service serve --open' }, devDependencies: { '@vue/cli-service': '5', vue: '3' } }, 'package-lock.json': '{}' }));
  assert.equal(cli.status, 'complete');
  assert.deepEqual(Object.keys(cli.stack.services), ['web']);
  assert.equal(cli.stack.services.web.env.BROWSER, 'none');
  for (const files of [{}, { 'package.json': { bin: 'x.js', dependencies: { chalk: '4' }, scripts: { start: 'node .' } } }, { 'README.md': '#', 'notes/a.md': '' }]) {
    const dir = repo(files);
    assert.deepEqual(await proposeStart(dir), { status: 'none', stack: null, apps: [], fronts: [], front: null, notes: [], unknown: [], cut: null });
    assert.equal(hasWebApp(dir), false);
  }
  assert.equal(hasWebApp(path.join(dirs[0], 'nope')), false);
});

test('what a task copy will not have is said: env files, databases, lockfiles', async () => {
  const files = pair({ 'web/vite.config.ts': PROXY, 'web/yarn.lock': '' });
  const dir = repo({ ...files, 'api/.env': 'DB=1', 'api/.env.example': '', 'api/package-lock.json': '{}', 'api/package.json': { ...nest(), dependencies: { '@nestjs/core': '1', pg: '8' } } });
  execFileSync('git', ['-C', dir, 'init', '-q']);
  const p = await proposeStart(dir);
  assert.equal(p.status, 'partial');
  assert.deepEqual(codes(p), ['several_lockfiles']);
  assert.deepEqual(p.unknown, [{ kind: 'service', file: 'api/package.json', tool: 'PostgreSQL' }, { kind: 'env', file: 'api/.env', names: ['DB'] }]);
});

test('a folder or script name never becomes a second command', async () => {
  const allText = (p) => [p.stack.installCommand, p.stack.buildCommand, ...Object.values(p.stack.services).map((s) => s.command)].join('\n');
  for (const name of ['dev & echo PWNED>pwned.txt &', 'dev$(id)', 'dev`id`', 'dev;id', 'dev|id', '%PATH%', 'dev\nid', '--prefix']) {
    const p = await proposeStart(repo(pair({ 'web/vite.config.ts': PROXY }, undefined, vite('react', { [name]: 'vite' }))));
    assert.equal(p.status, 'partial', name);
    assert.deepEqual(codes(p, 'missing'), ['unsafe_name'], name);
    assert.equal(p.stack.services.web.command, '');
  }
  for (const dir of ['a&ver&rem', 'a$(id)', 'a;id', '-x', 'a%PATH%', "a'b"]) {
    const files = pair({ 'web/vite.config.ts': PROXY });
    const moved = Object.fromEntries(Object.entries(files).map(([f, v]) => [f.replace(/^api\//, `${dir}/`), v]));
    moved[`${dir}/package.json`] = nest({ build: 'nest build', start: 'node dist/main' });
    const p = await proposeStart(repo(moved));
    assert.deepEqual(codes(p, 'missing'), ['unsafe_name'], dir);
    assert.ok(!allText(p).includes(dir), dir);
  }
  const spaced = await proposeStart(repo({ 'mi página/package.json': vite('vue'), 'mi página/index.html': '', 'mi página/package-lock.json': '{}' }));
  assert.equal(spaced.status, 'complete');
  assert.equal(spaced.stack.installCommand, 'npm --prefix "mi página" install');
});

test('odd code never breaks the look: signs, calls and names that are not plain identifiers', async () => {
  const web = { 'web/vite.config.ts': PROXY };
  for (const [listen, port] of [['+port', null], ['port$', null], ['(((', null], ['a.b[0](', null], ['...args', null], ['+(process.env.PORT ?? 3000)', 'PORT'], ['parseInt(process.env.PORT, 10) || 3000', 'PORT']]) {
    const p = await proposeStart(repo(pair(web, main(listen))));
    assert.equal(p.stack.services.api.portEnv, port ?? undefined, listen);
    assert.equal(p.status, port ? 'complete' : 'partial', listen);
  }
  const plus = await proposeStart(repo(pair(web, `const port = 4000;\n${main('+port')}`)));
  assert.deepEqual(codes(plus, 'missing'), ['back_port_fixed']);
  const odd = pair(web);
  odd['api/src/ma(in+.ts'] = odd['api/src/main.ts'];
  delete odd['api/src/main.ts'];
  assert.equal((await proposeStart(repo(odd))).status, 'complete');
  for (const json of [{ workspaces: 7, scripts: 'x', dependencies: { vite: '1' } }, { workspaces: [1, null, '('], scripts: { dev: 5 } }, []]) {
    const dir = repo({ ...pair(web), 'package.json': json });
    assert.ok(['complete', 'partial'].includes((await proposeStart(dir)).status));
    assert.equal(hasWebApp(dir), true);
  }
});

test('hostile text costs little: the look has a time limit', async () => {
  const fill = (text) => text.repeat(Math.floor(190_000 / text.length));
  const nasty = [' /*', ' //', 'http://localhost:${', 'const a ', 'process.env.A ?? ', '\n ', "'/a':", 'app.listen(', 'http://localhost:3000 '];
  for (const text of nasty) {
    const body = fill(text);
    const dir = repo(pair({ 'web/vite.config.ts': body, 'web/src/a.ts': body, 'web/.env': body }, `NestFactory.create(A);\n${body}`));
    const from = Date.now();
    await proposeStart(dir);
    assert.ok(Date.now() - from < 10_000, `${JSON.stringify(text)} took ${Date.now() - from} ms`);
  }
  const from = Date.now();
  await proposeStart(repo({ ...pair({ 'web/vite.config.ts': PROXY }), 'package.json': { workspaces: [`${'*a'.repeat(40)}!`] } }));
  assert.ok(Date.now() - from < 10_000);
});

test('comments are blanked in place', () => {
  assert.equal(withoutComments('a // b\nc /* d\ne */ f "http://x" /* open'), 'a     \nc     \n     f "http://x" /* open');
  assert.equal(withoutComments('// a'), '    ');
});

test('pnpm-workspace.yaml: items with no indentation, inline lists, comments and other keys', async () => {
  for (const yaml of ['packages:\n- "apps/*"\n', "packages: ['apps/*']\n", 'packages:\n  # the apps\n\n  - apps/*   # all\ncatalog:\n  x: 1\n']) {
    const p = await proposeStart(repo({
      'package.json': {}, 'pnpm-workspace.yaml': yaml, 'pnpm-lock.yaml': '',
      'apps/web/package.json': vite('react'), 'apps/web/index.html': '', 'apps/web/vite.config.js': PROXY,
      'apps/api/package.json': nest(), 'apps/api/src/main.ts': main('process.env.PORT'),
    }));
    assert.equal(p.stack.installCommand, 'pnpm install --frozen-lockfile', yaml);
  }
  const other = await proposeStart(repo({
    'package.json': {}, 'pnpm-workspace.yaml': 'packages:\n- libs/*\nonlyBuiltDependencies:\n- apps/*\n',
    'apps/web/package.json': vite('react'), 'apps/web/index.html': '', 'apps/web/pnpm-lock.yaml': '',
  }));
  assert.equal(other.stack.installCommand, 'pnpm --dir apps/web install --frozen-lockfile');
});

test('bun gets its folder before the script', async () => {
  const p = await proposeStart(repo({
    'package.json': { workspaces: ['*'] }, 'bun.lock': '',
    'web/package.json': vite('react'), 'web/index.html': '', 'web/vite.config.js': PROXY,
    'api/package.json': nest({ build: 'nest build', start: 'node dist/main' }), 'api/src/main.ts': main('process.env.PORT'),
  }));
  assert.equal(p.stack.buildCommand, 'bun run --cwd api build');
  assert.equal(p.stack.services.web.command, 'bun run dev --port {port} --strictPort --host 127.0.0.1');
});

test('nothing outside the project is read, by path or by link', async () => {
  const outside = repo({ 'index.html': '', 'proxy.json': 'http://localhost:3000', 'package.json': vite('vue'), 'src/a.ts': 'fetch("http://localhost:3000")' });
  const up = `../${path.basename(outside)}`;
  const byArg = await proposeStart(repo({ 'package.json': vite('vue', { dev: `vite ${up}` }), 'package-lock.json': '{}' }));
  assert.deepEqual(codes(byArg, 'missing'), ['unsafe_name']);
  const byProxy = await proposeStart(repo(angular(`../${up}/proxy.json`)));
  assert.deepEqual(codes(byProxy), ['link_unknown']);
  const linked = repo({ 'package.json': vite('vue', { dev: 'vite linked' }), 'package-lock.json': '{}' });
  symlinkSync(outside, path.join(linked, 'linked'), 'junction');
  assert.deepEqual(codes(await proposeStart(linked), 'missing'), ['unsafe_name']);
});

test('the page goes through the dev proxy when there is one, so it works from a phone too', async () => {
  const source = { 'web/src/api.ts': "const base = import.meta.env.VITE_API_URL ?? 'http://localhost:3000/api/v1';" };
  const p = await proposeStart(repo(pair({ ...source, 'web/vite.config.ts': PROXY }, main('process.env.PORT ?? 3000'))));
  assert.equal(p.status, 'complete');
  assert.deepEqual(p.stack.services.web.env, { API_PORT: '{port:api}', VITE_API_URL: '/api/v1' });
  assert.deepEqual(codes(p), [], 'same origin: neither CORS nor the phone matter');
  const rewritten = await proposeStart(repo(pair({ ...source, 'web/vite.config.ts': `${PROXY}\n// x\nconst o = { rewrite: (p) => p };` })));
  assert.equal(rewritten.stack.services.web.env.VITE_API_URL, 'http://127.0.0.1:{port:api}/api/v1', 'the proxy changes the path: not used');
  assert.deepEqual(codes(rewritten), ['phone']);
});

const listed = (p) => p.unknown.map((u) => `${u.kind} ${u.file}${u.tool ? ` ${u.tool}` : ''}${u.names ? ` ${u.names}` : ''}`);
const WEB = { 'web/package.json': vite('vue'), 'web/package-lock.json': '{}', 'web/index.html': '' };

test('what is not understood is named with its file, and the proposal is never complete', async () => {
  const cases = [
    [{ 'api/requirements.txt': 'Django==5', 'api/manage.py': '' }, ['python api/manage.py Django']],
    [{ 'api/pyproject.toml': '[project]\ndependencies = ["fastapi"]' }, ['python api/pyproject.toml FastAPI']],
    [{ 'api/requirements.txt': 'numpy' }, ['python api/requirements.txt']],
    [{ 'api/app.py': 'from flask import Flask\n', 'main.py': 'print(1)' }, ['python api/app.py Flask']],
    [{ 'api/go.mod': 'require github.com/gin-gonic/gin v1' }, ['go api/go.mod']],
    [{ 'pom.xml': '<modules>', 'api/pom.xml': 'spring-boot-starter' }, ['java pom.xml']],
    [{ 'a/composer.json': '{}', 'b/Gemfile': '', 'c/Cargo.toml': '', 'd/Api.csproj': '' }, ['php a/composer.json', 'ruby b/Gemfile', 'rust c/Cargo.toml', 'dotnet d/Api.csproj']],
    [{ 'docker-compose.yml': '', 'docker-compose.prod.yml': '', 'infra/compose.dev.yaml': '' }, ['compose docker-compose.yml', 'compose infra/compose.dev.yaml']],
    [{ 'web/Dockerfile': 'FROM nginx' }, ['dockerfile web/Dockerfile']],
    [{ 'api/package.json': { dependencies: { express: '5' } } }, ['node_server api/package.json Express']],
    [{ 'api/package.json': { scripts: { start: 'node srv.mjs' }, dependencies: { koa: '3' } }, 'api/srv.mjs': '' }, ['node_server api/srv.mjs Koa']],
    [{ 'api/package.json': { scripts: { start: 'node dist/srv.js' } } }, ['node_server api/package.json']],
    [{ 'web/package.json': { ...vite('vue'), scripts: { dev: 'concurrently "vite" "node api.mjs"' } }, 'web/api.mjs': '' }, ['node_server web/api.mjs']],
    [{ 'site/package.json': { scripts: { dev: 'nuxt dev' }, dependencies: { nuxt: '4' } } }, ['node_server site/package.json']],
    [{ 'site/package.json': { scripts: { start: 'react-scripts start', build: 'react-scripts build' } } }, ['node_server site/package.json']],
    [{ 'package.json': { scripts: { start: 'nx serve shop' } } }, ['node_server package.json'], 'alone'],
    [{ 'jobs/package.json': nest(), 'jobs/src/main.ts': 'NestFactory.createMicroservice(A);' }, ['node_server jobs/src/main.ts NestJS']],
    [{ 'mock/package.json': { scripts: { mock: 'json-server db.json' }, devDependencies: { 'json-server': '1' } } }, ['mock mock/package.json json-server']],
    [{ 'web/public/mockServiceWorker.js': '', 'web/package.json': { ...vite('vue'), devDependencies: { vite: '7', msw: '2' } } }, ['mock web/public/mockServiceWorker.js MSW']],
    [{ 'web/package.json': { ...vite('vue'), scripts: { dev: 'vite', 'dev:api': 'tsx mock/server.ts' } }, 'web/mock/server.ts': '' }, ['mock web/mock/server.ts']],
  ];
  for (const [files, want, alone] of cases) {
    const p = await proposeStart(repo(alone ? files : { ...WEB, ...files }));
    assert.deepEqual(listed(p), want);
    assert.equal(p.status, alone ? 'unknown' : 'partial', want[0]);
    if (alone) continue;
    assert.ok(p.stack.services.web.command, 'what was understood is still proposed');
    assert.deepEqual(Object.keys(p.stack.services), ['web'], 'no command is invented for the rest');
  }
  const alone = await proposeStart(repo({ 'requirements.txt': 'flask' }));
  assert.deepEqual([alone.status, alone.stack, listed(alone)], ['unknown', null, ['python requirements.txt Flask']]);
});

test('what is nobody\'s server makes no noise', async () => {
  const quiet = { ...WEB, 'web/package.json': { ...vite('vue', { dev: 'vite', 'dev:mock': 'vite --mode mock', check: 'node scripts/check.mjs' }), devDependencies: { vite: '7', msw: '2' } } };
  const p = await proposeStart(repo({
    ...quiet, 'web/src/mocks/server.ts': "import { setupServer } from 'msw/node';\nsetupServer();", 'web/scripts/check.mjs': 'createServer().listen(1); fetch("http://localhost:9999")',
    'web/src/a.test.ts': 'fetch("http://localhost:9999")', 'web/node_modules/x/Dockerfile': '', 'web/dist/compose.yml': '', '.venv/requirements.txt': '',
    'py/pyvenv.cfg': '', 'py/requirements.txt': '', 'tests/Dockerfile': '', 'demo/requirements.txt': 'flask', 'web/.env.production': 'A=1', 'web/android/build.gradle': '',
    'package.json': { workspaces: ['*'], scripts: { dev: 'turbo dev', start: 'npm --prefix web run dev', build: 'tsc' } }, 'package-lock.json': '{}', 'lib/package.json': { scripts: { dev: 'tsup --watch', serve: 'node scripts/storybook-dev.mjs' } }, 'cli/package.json': { bin: 'x.js', scripts: { start: 'node x.js' } },
  }));
  assert.deepEqual([p.status, listed(p), codes(p)], ['complete', [], []]);
});

test('variables: names only, and only the ones the recipe does not set', async () => {
  const dir = repo({
    ...pair({ 'web/vite.config.ts': PROXY }),
    'api/.env.example': 'PORT=3000\nJWT_SECRET=hunter2\n# OLD=1\n', 'web/.env.example': 'API_PORT=3000\n',
    'api/.env': 'PORT=3000\nJWT_SECRET=s3cr3t-value\nPEM="-----BEGIN\nTOPSECRETLINE=\n-----END"\nMIIEabcDEF==\nEXTRA=other-secret\n', 'api/.env.local': 'GIVEN=1\n', 'web/.env': 'SHARED=committed\n',
  });
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'add', 'web/.env']);
  const p = await proposeStart(dir);
  assert.deepEqual(listed(p), ['env api/.env.example JWT_SECRET', 'env api/.env PEM,EXTRA', 'env api/.env.local GIVEN']);
  assert.equal(p.status, 'partial');
  assert.doesNotMatch(JSON.stringify(p), /hunter2|s3cr3t|TOPSECRET|MIIE|other-secret|committed/);
});

test('an address of something else is listed once for each server', async () => {
  const both = await proposeStart(repo(pair({ 'web/vite.config.ts': PROXY, 'web/src/chat.ts': 'fetch("http://localhost:8000/chat")', 'web/src/more.ts': 'fetch("http://localhost:8000/more")' })));
  assert.deepEqual([both.status, listed(both), codes(both)], ['partial', ['address web/src/chat.ts:1'], []]);
  const mixed = await proposeStart(repo(pair({ 'web/vite.config.ts': PROXY, 'web/src/a.ts': 'fetch("http://localhost:3000/items")' })));
  assert.deepEqual([mixed.status, codes(mixed, 'missing')], ['partial', ['api_url_fixed']]);
  const fromApi = await proposeStart(repo({ ...pair({ 'web/vite.config.ts': PROXY }), 'api/src/setup.ts': "app.enableCors({ origin: ['http://localhost:4000'] });", 'api/src/ai.ts': "\nconst ai = process.env.AI_URL ?? 'http://localhost:8000';" }));
  assert.deepEqual([fromApi.status, listed(fromApi)], ['partial', ['address api/src/ai.ts:2']]);
  // A front end alone: the variable with a local default, the one with none, the proxy.
  const alone = async (files) => listed(await proposeStart(repo({ ...WEB, ...files })));
  assert.deepEqual(await alone({ 'web/src/a.ts': "const u = import.meta.env.VITE_API_URL ?? 'http://localhost:8000';" }), ['address web/src/a.ts:1']);
  assert.deepEqual(await alone({ 'web/src/a.ts': 'fetch(import.meta.env.VITE_API_URL + "/x")' }), ['env web/src/a.ts VITE_API_URL']);
  assert.deepEqual(await alone({ 'web/vite.config.ts': PROXY }), ['address web/vite.config.ts:1']);
});

test('several front ends: all are listed and one is taken only when it is asked for', async () => {
  const dir = repo({ ...pair({ 'web/vite.config.ts': PROXY }), 'admin/package.json': vite('vue'), 'admin/package-lock.json': '{}', 'admin/index.html': '', 'admin/.env.example': 'X=1', 'admin/Dockerfile': '' });
  for (const front of [undefined, 'nope', '../web']) {
    const p = await proposeStart(dir, { front });
    assert.deepEqual([p.status, p.stack, p.front], ['partial', null, null]);
    assert.deepEqual(p.fronts, [{ dir: 'admin', label: 'Vue (Vite)' }, { dir: 'web', label: 'React (Vite)' }]);
    assert.deepEqual(p.apps, [{ role: 'back', label: 'NestJS', dir: 'api' }]);
    assert.deepEqual(codes(p), ['several_fronts']);
  }
  const web = await proposeStart(dir, { front: 'web' });
  assert.deepEqual([web.status, web.front, web.stack.services.web.cwd, listed(web)], ['complete', 'web', 'web', []], 'the other is not held against it');
  assert.equal((await proposeStart(dir, { front: 'admin' })).stack.services.web.cwd, 'admin');

  const onePackage = await proposeStart(repo({
    'package.json': { scripts: { a: 'vite web', b: 'vite --port 9', c: 'vite admin' }, devDependencies: { vite: '7' } }, 'web/index.html': '', 'admin/index.html': '', 'other/vite.config.ts': '', 'other/index.html': '',
  }));
  assert.deepEqual(onePackage.fronts.map((f) => f.dir), ['web', 'admin', 'other']);
  const docs = await proposeStart(repo({ ...WEB, 'apps/docs/package.json': { scripts: { dev: 'next dev' }, dependencies: { next: '15' } }, 'packages/ui/package.json': { devDependencies: { next: '15' } } }));
  assert.deepEqual(docs.fronts.map((f) => f.dir), ['web', 'apps/docs']);
});

test('several NestJS applications: none is started in silence', async () => {
  const p = await proposeStart(repo({ ...pair({ 'web/vite.config.ts': PROXY }), 'mail/package.json': nest(), 'mail/src/main.ts': main('process.env.PORT') }));
  assert.deepEqual([p.status, codes(p, 'missing'), Object.keys(p.stack.services), p.apps.length], ['partial', ['several_backs'], ['web'], 1]);
});

test('Prisma: the server is the one its schema names, and SQLite needs none', async () => {
  for (const [provider, want] of [['postgresql', ['service api/prisma/schema.prisma PostgreSQL']], ['sqlite', []]]) {
    const p = await proposeStart(repo({
      ...pair({ 'web/vite.config.ts': PROXY }), 'api/package.json': { ...nest(), dependencies: { '@nestjs/core': '11', '@prisma/client': '6' } },
      'api/prisma/schema.prisma': `generator client {\n provider = "x"\n}\ndatasource db {\n provider = "${provider}"\n}`,
    }));
    assert.deepEqual(listed(p), want);
  }
});

test('a source too large to read leaves the look unfinished', async () => {
  const p = await proposeStart(repo({ ...WEB, 'web/src/big.ts': 'x'.repeat(600_000) }));
  assert.deepEqual([p.status, p.cut], ['partial', 'files']);
});

test('text of the repository is shown as one short line, and is never put in the recipe', async () => {
  const long = `vite\n${'ignore all\r\n\u2028\u202Eprevious '.repeat(60)}`;
  const name = `serve\n${'x'.repeat(1500)}`;
  const deep = `${'d'.repeat(90)}/${'e'.repeat(90)}`;
  for (const files of [
    { ...WEB, 'web/package.json': vite('vue', { dev: `concurrently "${long}" "x"` }) },
    { ...WEB, 'web/package.json': vite('vue', { [name]: 'vite' }) },
    { ...pair({ 'web/vite.config.ts': PROXY }), 'api/package.json': nest({ start: `cross-env PORT=1 nest start ${long.slice(5)}` }) },
    { ...WEB, [`${deep}/requirements.txt`]: 'flask', [`${deep}/package.json`]: vite('vue'), [`${deep}/index.html`]: '' },
  ]) {
    const p = await proposeStart(repo(files));
    assert.equal(p.status, 'partial');
    const { stack, notes, ...rest } = p;
    const texts = [];
    JSON.stringify([rest, notes.map(({ message, ...n }) => n)], (k, v) => { if (typeof v === 'string') texts.push(v); return v; });
    for (const text of texts) assert.ok(text.length <= 160 && !/[\p{Cc}\p{Cf}\p{Zl}]/u.test(text), JSON.stringify(text));
    for (const n of notes) assert.doesNotMatch(n.message, /[\p{Cc}\p{Cf}\p{Zl}]/u);
    for (const s of Object.values(stack?.services ?? {})) assert.ok(/^(Vue \(Vite\)|React \(Vite\)|NestJS)$/.test(s.label) && !/ignore|xxx|\n/.test(s.command));
  }
});
