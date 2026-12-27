import './isolate.mjs';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { removeTree, tempDir } from './teardown.mjs';
import { proposeStart, hasWebApp } from '../src/webstart.js';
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
  assert.equal(p.status, 'ready', JSON.stringify(p.notes));
  assert.deepEqual(p.notes, []);
  assert.deepEqual(p.stack, {
    installCommand: 'pnpm --dir frontend install --frozen-lockfile && npm --prefix backend install',
    installFolders: ['frontend', 'backend'],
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
  assert.equal(p.status, 'ready', JSON.stringify(p.notes));
  assert.equal(p.stack.buildCommand, 'npm run build');
  assert.equal(p.stack.services.web.command, 'npx --no-install vite web --port {port} --strictPort --host 127.0.0.1');
  assert.deepEqual(p.stack.services.web.env, { PUERTO_API: '{port:api}' });
  assert.equal(p.stack.services.api.command, 'npm run start');
  assert.equal(p.stack.services.api.portEnv, 'PUERTO_API');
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
  assert.equal(p.status, 'ready', JSON.stringify(p.notes));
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
  assert.equal(p.status, 'ready', JSON.stringify(p.notes));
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
  assert.equal(ok.status, 'ready', JSON.stringify(ok.notes));
  assert.deepEqual(ok.notes, []);
  assert.equal(ok.stack.services.web.command, 'npm run start -- --port {port} --host 127.0.0.1');
  assert.deepEqual(ok.stack.services.web.env, { NG_CLI_ANALYTICS: 'false', API_PORT: '{port:api}' });

  const json = await proposeStart(repo({ ...angular('proxy.conf.json'), 'web/proxy.conf.json': '{\n"/api": { "target": "http://localhost:3000" } }' }));
  assert.equal(json.status, 'incomplete');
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
  assert.equal(p.status, 'incomplete');
  assert.deepEqual(codes(p), ['api_url_fixed']);
  assert.equal(p.notes[0].places, 'web/src/api.ts:3');
  assert.match(p.notes[0].message, /environment variable/);
});

test('an address read from the environment gets the assigned port and keeps its path; CORS from the environment gets the front end', async () => {
  const p = await proposeStart(repo(pair(
    { 'web/src/api.ts': "const base = import.meta.env.VITE_API_URL ?? 'http://localhost:3000/api/v1';" },
    main('process.env.PORT ?? 3000', "app.enableCors({ origin: process.env.WEB_ORIGIN ?? 'http://localhost:5173' });"),
  )));
  assert.equal(p.status, 'ready');
  assert.deepEqual(p.stack.services.web.env, { VITE_API_URL: 'http://127.0.0.1:{port:api}/api/v1' });
  assert.deepEqual(p.stack.services.api.env, { WEB_ORIGIN: 'http://127.0.0.1:{port:web}' });
  assert.deepEqual(codes(p), ['cors_env']);

  const byFile = await proposeStart(repo(pair({ 'web/src/a.ts': 'fetch(import.meta.env.VITE_API_BASE + "/x")', 'web/.env.example': 'VITE_API_BASE=http://localhost:3000/api\n' })));
  assert.deepEqual(byFile.stack.services.web.env, { VITE_API_BASE: 'http://127.0.0.1:{port:api}/api' });
  assert.deepEqual(codes(byFile), []);
  const noPath = await proposeStart(repo(pair({ 'web/src/a.ts': 'fetch(import.meta.env.VITE_API_BASE + "/x")' })));
  assert.deepEqual(codes(noPath), ['path_assumed']);
});

test('CORS closed to a fixed origin, or never enabled, is said', async () => {
  const web = { 'web/src/a.ts': "const u = import.meta.env.VITE_API_URL ?? 'http://localhost:3000';" };
  const fixed = await proposeStart(repo(pair(web, main('process.env.PORT ?? 3000', "app.enableCors({ origin: ['http://localhost:5173'] });"))));
  assert.deepEqual(codes(fixed, 'missing'), ['cors_fixed']);
  const none = await proposeStart(repo(pair(web, main('process.env.PORT ?? 3000'))));
  assert.equal(none.status, 'ready');
  assert.deepEqual(codes(none), ['cors_missing']);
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
    [{ ...pair(web), 'admin/package.json': vite('vue'), 'admin/index.html': '' }, 'several_fronts'],
    [{ ...pair(web), 'mail/package.json': nest(), 'mail/src/main.ts': main('process.env.PORT') }, 'several_backs'],
    [{ 'package.json': nest(), 'src/main.ts': main('process.env.PORT') }, 'no_front'],
  ];
  for (const [files, code] of cases) {
    const p = await proposeStart(repo(files));
    assert.equal(p.status, 'incomplete', code);
    assert.deepEqual(codes(p, 'missing'), [code]);
    assert.ok(p.notes.every((n) => !/\{\w+\}/.test(n.message)), code);
  }
});

test('a front end alone starts; projects with no web application get nothing', async () => {
  const alone = await proposeStart(repo({ 'package.json': vite('vue', { serve: 'vue-cli-service serve --open' }), 'index.html': '', 'package-lock.json': '{}' }));
  assert.equal(alone.status, 'incomplete', 'Vite is there but nothing runs it');
  const cli = await proposeStart(repo({ 'package.json': { scripts: { serve: 'vue-cli-service serve --open' }, devDependencies: { '@vue/cli-service': '5', vue: '3' } }, 'package-lock.json': '{}' }));
  assert.equal(cli.status, 'ready');
  assert.deepEqual(Object.keys(cli.stack.services), ['web']);
  assert.equal(cli.stack.services.web.env.BROWSER, 'none');
  for (const files of [{}, { 'package.json': { dependencies: { express: '4' }, scripts: { start: 'node .' } } }, { 'README.md': '#', 'notes/a.md': '' }]) {
    const dir = repo(files);
    assert.deepEqual(await proposeStart(dir), { status: 'none', stack: null, apps: [], notes: [] });
    assert.equal(hasWebApp(dir), false);
  }
  assert.equal(hasWebApp(path.join(dirs[0], 'nope')), false);
});

test('what a task copy will not have is said: env files, databases, lockfiles', async () => {
  const files = pair({ 'web/vite.config.ts': PROXY, 'web/yarn.lock': '' });
  const dir = repo({ ...files, 'api/.env': 'DB=1', 'api/.env.example': '', 'api/package-lock.json': '{}', 'api/package.json': { ...nest(), dependencies: { '@nestjs/core': '1', pg: '8' } } });
  execFileSync('git', ['-C', dir, 'init', '-q']);
  const p = await proposeStart(dir);
  assert.equal(p.status, 'ready');
  assert.deepEqual(codes(p), ['external_service', 'several_lockfiles', 'env_file']);
  assert.equal(p.notes.at(-1).list, 'api/.env');
});
