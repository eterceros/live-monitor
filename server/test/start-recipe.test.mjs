import './isolate.mjs';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { removeTree, tempDir } from './teardown.mjs';
import { envToText, textToEnv, withField, withService, initialRecipe, recipeState } from '../../web/src/startRecipe.js';

/**
 * Importing a web project proposes how to start it and says what is missing,
 * leaves it unused until a person confirms it, and never touches a project that
 * already says how it starts. Each board runs in its own process.
 */

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const boards = [];

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port: p } = srv.address();
    srv.close(() => resolve(p));
  });
});

async function startBoard(extra = {}) {
  const dir = tempDir('hfsmon-start-recipe-');
  const dataDir = path.join(dir, 'data');
  const checkout = path.join(dir, 'checkout');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  writeFileSync(path.join(dataDir, 'projects.json'), '[]');
  const port = await freePort();
  const configFile = path.join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    port,
    github: { repo: 'nobody/nothing-at-all', assignee: 'me' },
    poll: { intervalSeconds: 36000 },
    project: { repoPath: '', worktreeRoot: '' },
    ...extra,
    limits: { defaultMaxActiveTasks: 1, maxActiveTasksCeiling: 2, maxFixIterations: 1, completedShown: 5 },
    claude: {
      chatModel: 'sonnet', advisorModel: 'opus', fixModel: 'sonnet',
      available: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }],
    },
  }));
  const child = spawn(process.execPath, [path.join('server', 'src', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, HFSMON_CONFIG: configFile, HFSMON_DATA_DIR: dataDir, HFSMON_NO_AUTOSTART: '1',
      HFSMON_STACKS_DIR: path.join(dir, 'stacks'),
      GIT_CEILING_DIRECTORIES: [dir, tmpdir()].join(path.delimiter) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  child.stdout.on('data', (b) => log.push(String(b)));
  child.stderr.on('data', (b) => log.push(String(b)));
  child.once('exit', (code) => log.push(`[exit ${code}]`));
  const board = { dir, dataDir, checkout, child, port };
  boards.push(board);

  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/tasks`)).status === 200) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`the board did not start:\n${log.join('')}`);
    await new Promise((r) => { setTimeout(r, 150); });
  }
  return board;
}

async function importProject(board, body) {
  const res = await fetch(`http://127.0.0.1:${board.port}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repoPath: board.checkout, ...body }),
  });
  return { status: res.status, body: await res.json() };
}

const registry = (board) => JSON.parse(readFileSync(path.join(board.dataDir, 'projects.json'), 'utf8'));

after(async () => {
  for (const { child, dir } of boards) {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
    await removeTree(dir);
  }
});


/** A folder beside the board's checkout with these files, imported. */
async function importFiles(board, name, files, body = {}) {
  const repoPath = path.join(board.dir, name);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repoPath, file)), { recursive: true });
    writeFileSync(path.join(repoPath, file), typeof text === 'string' ? text : JSON.stringify(text));
  }
  return importProject(board, { repoPath, ...body });
}
const route = async (board, id, stack) => {
  const res = await fetch(`http://127.0.0.1:${board.port}/api/projects/${id}/start-recipe`, stack === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stack }),
  });
  return { status: res.status, body: await res.json() };
};
const saved = (board, id) => registry(board).find((p) => p.id === id);

const app = (listen = 'process.env.PORT ?? 3000') => ({
  'README.md': '# app',
  'frontend/package.json': { scripts: { dev: 'vite' }, dependencies: { vue: '3', vite: '7' } }, 'frontend/package-lock.json': '{}', 'frontend/index.html': '',
  'frontend/vite.config.js': "export default { server: { proxy: { '/api': `http://localhost:${process.env.API_PORT ?? 3000}` } } };",
  'backend/package.json': { scripts: { start: 'nest start' }, dependencies: { '@nestjs/core': '11' } }, 'backend/package-lock.json': '{}',
  'backend/src/main.ts': `const app = await NestFactory.create(A);\nawait app.listen(${listen});`,
});

test('a complete recipe waits for a person, and once confirmed it can be corrected or removed', async () => {
  const range = { from: 18440, to: 18460 };
  const board = await startBoard({ stack: { portRange: range, services: { hfs: { label: 'HFS', binName: 'hfs' } } } });
  const r = await importFiles(board, 'ready', app());
  assert.equal(r.status, 201, r.body.error);
  assert.equal(r.body.kind, 'node-web');
  assert.equal(r.body.startRecipe.source, null);
  assert.equal(r.body.startRecipe.proposal.status, 'ready');
  assert.equal(saved(board, 'ready').overrides.stack, null, 'complete or not, nothing is used before a person confirms it');
  assert.deepEqual(r.body.startRecipe.proposal.notes, []);
  assert.equal((await route(board, 'ready', r.body.startRecipe.proposal.stack)).body.source, 'board');
  const { stack, e2e } = saved(board, 'ready').overrides;
  assert.equal(e2e, null, 'nothing to install at a root with no manifest');
  assert.deepEqual(stack, { ...r.body.startRecipe.proposal.stack, portRange: range });
  assert.equal(stack.services.web.env.API_PORT, '{port:api}');
  assert.equal(saved(board, 'ready').startRecipe, undefined, 'the answer is not stored');

  stack.services.web.command = 'npm run other';
  const changed = await route(board, 'ready', stack);
  assert.equal(changed.status, 200, changed.body.error);
  assert.equal(saved(board, 'ready').overrides.stack.services.web.command, 'npm run other');
  const bad = await route(board, 'ready', { services: { web: { command: '' } } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /command/);
  assert.equal(saved(board, 'ready').overrides.stack.services.web.command, 'npm run other', 'a refused recipe changes nothing');

  // Taken off the board and back: what the person decided stays.
  const gone = () => fetch(`http://127.0.0.1:${board.port}/api/projects/ready`, { method: 'DELETE' });
  await gone();
  assert.equal((await importFiles(board, 'ready', {})).body.startRecipe.stack.services.web.command, 'npm run other');
  const none = await route(board, 'ready', null);
  assert.equal(none.body.source, null);
  await gone();
  const back = await importFiles(board, 'ready', {});
  assert.equal(back.body.startRecipe.source, null);
  assert.equal(saved(board, 'ready').overrides.stack, null, 'a recipe removed on purpose does not come back');
  assert.equal((await route(board, 'nope')).status, 404);
});

test('a project that is missing something, has its own recipe or is no web project is left as it was', async () => {
  const board = await startBoard({ stack: null });
  const fixed = await importFiles(board, 'fixed', app('3000'));
  assert.equal(fixed.status, 201);
  assert.equal(fixed.body.startRecipe.source, null);
  assert.deepEqual(fixed.body.startRecipe.proposal.notes.map((n) => [n.level, n.code]), [['missing', 'back_port_fixed']]);
  assert.equal(saved(board, 'fixed').overrides.stack, null);

  const own = await importFiles(board, 'own', { ...app(), '.board/stack.json': { services: { mine: { command: 'x', env: { SECRET: 'hush' } } } } });
  assert.equal(own.body.startRecipe.source, 'repo');
  assert.equal(saved(board, 'own').overrides.stack, null, 'its file still decides');
  assert.doesNotMatch(JSON.stringify(own.body), /hush/);

  const strange = await importFiles(board, 'strange', { ...app('+port'), 'backend/src/main.ts': 'const app = await NestFactory.create(A); app.listen(+port)' });
  assert.equal(strange.status, 201, strange.body.error);
  assert.equal((await route(board, 'strange')).status, 200);

  const docs = await importFiles(board, 'docs', { 'README.md': '#', 'notes/a.md': 'a' });
  assert.equal('startRecipe' in docs.body, false);
  assert.deepEqual(saved(board, 'docs').overrides, { e2e: null, stack: null, qa: null });
});

test('the form edits a recipe without losing what it does not show', () => {
  assert.equal(envToText({ A: '1', B: 'x=y' }), 'A=1\nB=x=y');
  assert.deepEqual(textToEnv(' A = 1\nB=x=y\n\nhalf\n=no'), { A: '1', B: 'x=y' });
  assert.equal(textToEnv(''), undefined);
  assert.deepEqual(withField({ a: 1, b: 2 }, 'a', ''), { b: 2 });
  const stack = { portRange: 1, services: { web: { command: 'x', healthPath: '/' }, api: { command: 'y', healthAny: true } } };
  const next = withService(withService(stack, 'web', 'command', 'z'), 'api', 'env', { A: '1' });
  assert.deepEqual(next, { portRange: 1, services: { web: { command: 'z', healthPath: '/' }, api: { command: 'y', healthAny: true, env: { A: '1' } } } });
  assert.deepEqual(Object.keys(next.services), ['web', 'api'], 'the start order stays');
  assert.equal(stack.services.web.command, 'x');
  assert.equal(recipeState({ source: 'board' }), 'ready');
  assert.equal(recipeState({ source: 'repo' }), 'external');
  assert.equal(recipeState({ source: null, proposal: { status: 'ready', stack } }), 'proposal');
  assert.equal(recipeState({ source: null, proposal: { status: 'incomplete', stack } }), 'draft');
  assert.equal(recipeState({ source: null, proposal: { status: 'none', stack: null } }), 'none');
  assert.equal(initialRecipe({ stack: null, proposal: { stack } }), stack);
});
