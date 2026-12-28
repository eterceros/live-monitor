import './isolate.mjs';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { removeTree, tempDir } from './teardown.mjs';
import { maskRecipe, secretsIn } from '../src/recipefile.js';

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
const route = async (board, id, stack, { replace, path: sub = '', ...body } = {}) => {
  const res = await fetch(`http://127.0.0.1:${board.port}/api/projects/${id}/start-recipe${sub}`, stack === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stack, replace, ...body }),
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
  assert.equal(r.body.startRecipe.proposal.status, 'complete');
  assert.equal(saved(board, 'ready').overrides.stack, null, 'complete or not, nothing is used before a person confirms it');
  assert.deepEqual(r.body.startRecipe.proposal.notes, []);
  assert.equal((await route(board, 'ready', r.body.startRecipe.proposal.stack)).body.source, 'board');
  const { stack, e2e } = saved(board, 'ready').overrides;
  assert.equal(e2e, null, 'nothing to install at a root with no manifest');
  assert.deepEqual(stack, { ...r.body.startRecipe.proposal.stack, portRange: range });
  assert.equal(stack.services.web.env.API_PORT, '{port:api}');
  assert.equal(saved(board, 'ready').startRecipe, undefined, 'the answer is not stored');

  stack.services.web.command = 'npm run other';
  const blind = await route(board, 'ready', stack);
  assert.deepEqual([blind.status, blind.body.code], [409, 'recipe_exists'], 'another recipe is never replaced without saying so');
  assert.equal((await route(board, 'ready', r.body.startRecipe.proposal.stack)).status, 200, 'the same one is not a replacement');
  const changed = await route(board, 'ready', stack, { replace: true });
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


test('the file of the team: written without a commit, never over another or with secrets, and it says which rules', async () => {
  const board = await startBoard({ stack: null });
  const { body: { startRecipe } } = await importFiles(board, 'team', app());
  const file = path.join(board.dir, 'team', '.board', 'stack.json');
  const team = (stack, extra) => route(board, 'team', stack, { path: '/team', ...extra });
  assert.deepEqual(startRecipe.team, { file, exists: false });

  const secret = structuredClone(startRecipe.proposal.stack);
  secret.services.api.env = { DB_PASSWORD: 'hunter2' };
  const refused = await team(secret);
  assert.deepEqual([refused.status, refused.body.code, refused.body.names], [400, 'team_secrets', ['services.api.env.DB_PASSWORD']]);
  assert.doesNotMatch(JSON.stringify(refused.body), /hunter2/);
  assert.equal(existsSync(file), false);

  const written = await team({ ...startRecipe.proposal.stack, portRange: { from: 18440, to: 18450 } });
  assert.equal(written.status, 200, written.body.error);
  assert.equal(written.body.source, 'repo', 'with nothing else, the file rules');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), startRecipe.proposal.stack, 'the ports are each board\'s own');
  assert.deepEqual(written.body.current.services, startRecipe.proposal.stack.services);

  const again = await team(startRecipe.proposal.stack);
  assert.deepEqual([again.status, again.body.code], [409, 'team_exists']);
  assert.equal((await route(board, 'team', secret)).body.code, 'recipe_exists', 'a file that rules is a recipe too');
  assert.equal((await route(board, 'team', secret, { replace: true })).body.source, 'board');
  assert.equal((await route(board, 'team', secret, { path: '/mask' })).body.stack.services.api.env.DB_PASSWORD, '•••');
  const over = await team(startRecipe.proposal.stack, { replace: true });
  assert.equal(over.body.source, 'board', 'the board\'s own goes on ruling over the file');
});

test('a recipe the person saw masked: tried or shared only as it was shown, and never a value it hides', async () => {
  const board = await startBoard({ stack: null });
  await importFiles(board, 'filed', app());
  const own = path.join(board.dir, 'stacks', 'filed.json');
  const write = (env) => { mkdirSync(path.dirname(own), { recursive: true }); writeFileSync(own, JSON.stringify({ services: { web: { command: 'node a.js', env } } })); };
  const post = (sub, body) => route(board, 'filed', null, { path: sub, ...body });
  write({ REGION: 'plaza-9' });
  const shown = (await route(board, 'filed')).body;
  assert.equal(shown.source, 'machine');
  assert.equal(shown.current.services.web.env.REGION, '•••');
  const hidden = await post('/team', { hash: shown.hash });
  assert.deepEqual([hidden.status, hidden.body.code, hidden.body.names], [400, 'team_hidden', ['services.web.env.REGION']]);
  assert.doesNotMatch(JSON.stringify([shown, hidden.body]), /plaza-9/);

  write({ CI: 'true' });
  for (const [sub, body] of [['/try', { accept: true, hash: shown.hash }], ['/try', { accept: true }], ['/team', { hash: shown.hash }]]) {
    const r = await post(sub, body);
    assert.deepEqual([r.status, r.body.code], [409, 'recipe_changed'], sub);
  }
  assert.equal((await route(board, 'filed', undefined, { path: '/try' })).body.trial, null, 'nothing ran');
  const now = (await route(board, 'filed', undefined, { path: '?last=1' })).body;
  assert.notEqual(now.hash, shown.hash);
  assert.equal((await post('/team', { hash: now.hash })).status, 200);
});

test('a recipe is tried only when accepted, and leaves its mark until it changes', async () => {
  const board = await startBoard({ stack: { portRange: { from: 18470, to: 18489 }, services: { x: { command: 'x' } } } });
  const repo = path.join(board.dir, 'trial');
  const server = "require('http').createServer((q, r) => r.end('ok')).listen(process.env.PORT, '127.0.0.1')";
  mkdirSync(repo);
  writeFileSync(path.join(repo, 'server.cjs'), server);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'one');
  await importProject(board, { repoPath: repo, kind: 'node-web' });
  const stack = { services: { web: { command: 'node server.cjs', portEnv: 'PORT' } } };
  const refused = await route(board, 'trial', stack, { path: '/try' });
  assert.deepEqual([refused.status, refused.body.code], [400, 'not_accepted']);
  const started = await route(board, 'trial', stack, { path: '/try', accept: true });
  assert.equal(started.status, 202, started.body.error);
  assert.equal((await route(board, 'trial', stack, { path: '/try', accept: true })).body.code, 'trial_running');
  let answer;
  for (let i = 0; i < 300; i++) {
    answer = (await route(board, 'trial', undefined, { path: '/try' })).body;
    if (answer.trial.state === 'done') break;
    await new Promise((r) => { setTimeout(r, 400); });
  }
  assert.equal(answer.trial.ok, true, JSON.stringify(answer.trial));
  assert.equal(answer.trial.cleanupError, null);
  assert.ok(answer.tried.seconds.web >= 0);
  assert.equal(git('worktree', 'list').trim().split('\n').length, 1);
  assert.equal(git('status', '--porcelain'), '');

  const kept = await route(board, 'trial', stack);
  assert.ok(kept.body.tried?.at, 'the mark stays with the recipe once saved');
  stack.services.web.healthPath = '/other';
  assert.equal((await route(board, 'trial', stack, { replace: true })).body.tried, null, 'another recipe was not tried');
});

test('what looks like a secret is named by its place and hidden; ports, local addresses and switches are not secrets', () => {
  const stack = {
    installCommand: 'npm ci',
    services: {
      web: { command: 'npm run dev -- --port {port} --host 127.0.0.1', healthPath: '/', env: { API_PORT: '{port:api}', VITE_API_URL: 'http://127.0.0.1:{port:api}/api', CI: 'true', TOKENIZER: 'fast' } },
      api: { command: 'run --token abc123', stopCommand: 'run --env-file ../x.env', env: { DATABASE_URL: 'postgres://u:pw@db/x', PIN: 1234, API_KEY: '123456', PASSWORD_FILE: '/run/x', JWT: `a1${'bcdefghijklmno'.repeat(3)}` } },
    },
  };
  assert.deepEqual(secretsIn(stack), ['services.api.command', 'services.api.env.DATABASE_URL', 'services.api.env.PIN', 'services.api.env.API_KEY', 'services.api.env.JWT']);
  const { web, api } = maskRecipe(stack).services;
  assert.deepEqual(web, { ...stack.services.web, env: { ...stack.services.web.env, TOKENIZER: '•••' } }, 'a variable that is not plainly harmless is hidden');
  assert.equal(api.command, '•••');
  assert.equal(api.env.PIN, '•••');
  assert.equal(maskRecipe(null), null);
});
