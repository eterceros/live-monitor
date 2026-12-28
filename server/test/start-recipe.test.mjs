import './isolate.mjs';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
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

async function startBoard(extra = {}, { node = [], env = {} } = {}) {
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
  const child = spawn(process.execPath, [...node, path.join('server', 'src', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, ...env, HFSMON_CONFIG: configFile, HFSMON_DATA_DIR: dataDir, HFSMON_NO_AUTOSTART: '1',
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

const app = (vite = '') => ({
  'README.md': '# app',
  'frontend/package.json': { scripts: { dev: 'vite' }, dependencies: { vue: '3', vite: '7' } }, 'frontend/package-lock.json': '{}', 'frontend/index.html': '',
  'frontend/vite.config.js': `export default { ${vite} };`,
});
const PROXY = "server: { proxy: { '/api': 'http://localhost:3000' } }";

test('a whole recipe waits for a person, and once confirmed it can be corrected or removed', async () => {
  const range = { from: 18440, to: 18460 };
  const board = await startBoard({ stack: { portRange: range, services: { hfs: { label: 'HFS', binName: 'hfs' } } } });
  const r = await importFiles(board, 'ready', app());
  assert.equal(r.status, 201, r.body.error);
  assert.equal(r.body.kind, 'node-web');
  assert.equal(r.body.startRecipe.source, null);
  assert.equal(r.body.startRecipe.proposal.level, 'ready');
  assert.equal(saved(board, 'ready').overrides.stack, null, 'complete or not, nothing is used before a person confirms it');
  assert.equal((await route(board, 'ready', r.body.startRecipe.proposal.stack)).body.source, 'board');
  const { stack, e2e } = saved(board, 'ready').overrides;
  assert.equal(e2e, null, 'nothing to install at a root with no manifest');
  assert.deepEqual(stack, { ...r.body.startRecipe.proposal.stack, portRange: range });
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

test('a project whose backend nobody wrote, with its own recipe or with no page is left as it was', async () => {
  const board = await startBoard({ stack: null });
  const half = await importFiles(board, 'half', app(PROXY));
  assert.equal(half.status, 201);
  assert.equal(half.body.startRecipe.source, null);
  assert.equal(half.body.startRecipe.proposal.level, 'needs_ai');
  assert.equal(saved(board, 'half').overrides.stack, null);

  const own = await importFiles(board, 'own', { ...app(), '.board/stack.json': { services: { mine: { command: 'x', env: { SECRET: 'hush' } } } } });
  assert.equal(own.body.startRecipe.source, 'repo');
  assert.equal(saved(board, 'own').overrides.stack, null, 'its file still decides');
  assert.doesNotMatch(JSON.stringify(own.body), /hush/);

  const docs = await importFiles(board, 'docs', { 'README.md': '#', 'notes/a.md': 'a' });
  assert.equal('startRecipe' in docs.body, false, 'null: nothing to start');
  assert.deepEqual(saved(board, 'docs').overrides, { e2e: null, stack: null, qa: null });
});


test('the file of the team: written without a commit, never over another or with secrets, and it says which rules', async () => {
  const board = await startBoard({ stack: null });
  const { body: { startRecipe } } = await importFiles(board, 'team', app());
  const file = path.join(board.dir, 'team', '.board', 'stack.json');
  const team = (stack, extra) => route(board, 'team', stack, { path: '/team', ...extra });
  assert.deepEqual(startRecipe.team, { file, exists: false });

  const secret = structuredClone(startRecipe.proposal.stack);
  secret.services.web.env = { DB_PASSWORD: 'hunter2' };
  const refused = await team(secret);
  assert.deepEqual([refused.status, refused.body.code, refused.body.names], [400, 'team_secrets', ['services.web.env.DB_PASSWORD']]);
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

  writeFileSync(own, JSON.stringify({ services: { web: { command: 'node a.js --token=plaza-9-plaza-9' } } }));
  const blind = (await route(board, 'filed', undefined, { path: '?last=1' })).body;
  assert.equal(blind.current.services.web.command, '•••');
  for (const sub of ['/try', '/ai']) {
    const r = await post(sub, { accept: true, hash: blind.hash });
    assert.deepEqual([r.status, r.body.code, r.body.names], [409, 'recipe_hidden', ['services.web.command']], sub);
  }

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

test('the AI writes it, the board tries it: a wrong recipe, a value the person gives, a right one, and it is saved by its hash', async () => {
  const answers = path.join(tempDir('hfsmon-fake-model-'), 'answers');
  const write = (command) => ({ services: { web: { command, env: { APP_TOKEN: '{value:APP_TOKEN}' } } } });
  writeFileSync(answers, `${JSON.stringify(write('node server.cjs {port} --nope'))}\n${JSON.stringify(write('node server.cjs {port}'))}\n`);
  const fake = pathToFileURL(path.join(import.meta.dirname, 'fake-model.mjs')).href;
  const board = await startBoard({ stack: { portRange: { from: 18470, to: 18489 }, services: { x: { command: 'x' } } } }, { node: ['--import', fake], env: { HFSMON_FAKE_MODEL: answers } });
  const repo = path.join(board.dir, 'lmtest-s3-loop');
  mkdirSync(repo);
  writeFileSync(path.join(repo, 'server.cjs'), "console.log('got ' + process.env.APP_TOKEN); if (process.argv[3]) throw new Error('no such flag'); require('http').createServer((q, r) => r.end('ok')).listen(process.argv[2], '127.0.0.1')");
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'one');
  const id = (await importProject(board, { repoPath: repo, kind: 'node-web' })).body.id;
  const post = async (sub, body) => {
    const res = await fetch(`http://127.0.0.1:${board.port}/api/projects/${id}/start-recipe${sub}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    assert.doesNotMatch(text, /plaza-secret/);
    return { status: res.status, body: JSON.parse(text) };
  };
  const wait = async (...states) => {
    for (let i = 0; i < 300; i++) {
      const { body } = await route(board, id, undefined, { path: '/ai' });
      if (states.includes(body.state)) return body;
      await new Promise((r) => { setTimeout(r, 200); });
    }
    return assert.fail(`the loop did not get to ${states}`);
  };
  assert.equal((await route(board, id)).body.ai, null);
  assert.equal((await post('/ai', {})).body.code, 'not_accepted');
  assert.equal((await post('/ai', { accept: true, hash: 'old' })).body.code, 'recipe_changed');
  assert.equal((await post('/ai', { accept: true })).status, 202);
  let ai = await wait('review', 'failed');
  assert.deepEqual([ai.state, ai.changed, ai.values], ['review', null, [{ name: 'APP_TOKEN', filled: false }]]);
  assert.equal((await route(board, id, write('node server.cjs {port}'), { path: '/try', accept: true })).body.code, 'ai_running');
  const missing = await post('/ai/accept', { hash: ai.hash });
  assert.deepEqual([missing.status, missing.body.code, missing.body.names], [409, 'values_missing', ['APP_TOKEN']]);
  const valued = await post('/values', { values: { APP_TOKEN: 'plaza-secret-7' } });
  assert.deepEqual([valued.status, valued.body.ai.values], [200, [{ name: 'APP_TOKEN', filled: true }]]);
  assert.equal((await post('/ai/accept', { hash: ai.hash })).status, 200);
  await wait('trying', 'writing', 'review');
  for (ai = await wait('review', 'failed'); ai.attempt === 1; ai = await wait('review', 'failed')) await new Promise((r) => { setTimeout(r, 100); });
  assert.deepEqual([ai.state, ai.attempt, ai.changed?.commands], ['review', 2, ['web']]);
  assert.equal((await post('', { hash: ai.hash })).body.code, 'recipe_changed', 'not saved before it was tried');
  await post('/ai/accept', { hash: ai.hash });
  ai = await wait('done', 'failed');
  assert.deepEqual([ai.state, ai.reason], ['done', null]);
  assert.ok(ai.trial.services[0].log.includes('got •••'), JSON.stringify(ai.trial.services));
  const kept = await post('', { hash: ai.hash, replace: true });
  assert.equal(kept.status, 200, kept.body.error);
  assert.equal(kept.body.source, 'board');
  assert.ok(kept.body.tried?.at, 'what the trial proved is what was saved');
  assert.equal(saved(board, id).overrides.stack.services.web.env.APP_TOKEN, '{value:APP_TOKEN}');

  const asked = readFileSync(`${answers}.asked`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(asked.length, 2);
  assert.match(asked[1].prompt, /no such flag/);
  assert.ok(asked.every(({ prompt }) => !prompt.includes('plaza-secret')), 'the value never reached the model');
  assert.deepEqual(asked.map(({ cwd }) => cwd).filter((cwd) => existsSync(cwd)), [], 'the copy it read is gone once the loop is over');
  assert.equal(git('worktree', 'list').trim().split('\n').length, 1);
  assert.equal(git('status', '--porcelain'), '');
  for (const f of readdirSync(board.dataDir, { recursive: true, withFileTypes: true })) if (f.isFile()) assert.ok(!readFileSync(path.join(f.parentPath, f.name)).includes('plaza-secret'), `no value in ${f.name}`);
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
