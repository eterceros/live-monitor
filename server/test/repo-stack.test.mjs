// `.board/stack.json`: a project's stack recipe, read from its main checkout.
import './isolate.mjs';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { saveProjects } = await import('../src/projects.js');
const { registerRunnerClient } = await import('../src/machine.js');
const { loadRepoStack, repoStackEvents } = await import('../src/repo-stack.js');
const { stackConfig, startStack, startStackFresh, stopStack, stackHooks } = await import('../src/stack.js');
const { keyOf } = await import('../src/keys.js');

const DIR = tempDir('hfsmon-repostack-');
const CHECKOUT = path.join(DIR, 'app');
const FILE = path.join(CHECKOUT, '.board', 'stack.json');
const OWN = { services: { own: { command: 'own-server' } } };
const REPO = { services: { web: { command: 'node srv.cjs {port}' } } };
const SLICE = 29300 + (process.pid % 8) * 10;
const RANGE = { from: SLICE, to: SLICE + 9 };
const globalStack = config.stack;

const write = (value, file = FILE) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};

before(() => {
  stackHooks.pollMs = 100;
  config.stack = { ...globalStack, portRange: RANGE };
  const project = (id, overrides) => ({
    id, name: id, repoPath: CHECKOUT, worktreeRoot: `${CHECKOUT}-wt`, repo: null, assignee: 'nobody', overrides,
  });
  saveProjects([project('hfs', {}), project('none', { stack: null }), project('own', { stack: OWN })]);
});

after(() => {
  config.stack = globalStack;
  delete config.machines;
  registerRunnerClient();
  store.flush();
});

test('without the file a project has what the board says', () => {
  rmSync(FILE, { force: true });
  assert.equal(stackConfig('none'), null);
  assert.deepEqual(Object.keys(stackConfig('hfs').services), Object.keys(globalStack.services));
  assert.deepEqual(stackConfig('own'), OWN);
});

test('the file applies over a null override and over the global stack, not over the board\'s own', () => {
  write(REPO);
  assert.deepEqual(stackConfig('none'), { ...REPO, portRange: RANGE });
  assert.deepEqual(stackConfig('hfs'), { ...REPO, portRange: RANGE });
  assert.deepEqual(stackConfig('own'), OWN);
});

test('portRange: the file\'s, else the board\'s, else none (the default)', (t) => {
  write({ ...REPO, portRange: { from: 1000, to: 1001 } });
  assert.deepEqual(stackConfig('none').portRange, { from: 1000, to: 1001 });
  write(REPO);
  const kept = config.stack;
  t.after(() => { config.stack = kept; });
  config.stack = undefined;
  assert.equal(stackConfig('none').portRange, undefined);
});

test('an unusable file is an error naming it, and only for who reads it', () => {
  for (const bad of ['{ nope', '[]', 'null', { services: {} }]) {
    write(bad);
    assert.throws(() => stackConfig('none'), (e) => e.code === 'repo_stack' && e.status === 409 && e.message.includes(FILE));
    assert.deepEqual(stackConfig('own'), OWN);
  }
});

let n = 6000;
function taskIn(project) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: 'x', closed: false }, project);
  task.worktreePath = path.join(DIR, `wt-${n}`);
  mkdirSync(task.worktreePath, { recursive: true });
  return task;
}

test('a file in the task\'s worktree is never read', () => {
  rmSync(FILE, { force: true });
  const task = taskIn('none');
  write(REPO, path.join(task.worktreePath, '.board', 'stack.json'));
  assert.equal(stackConfig('none'), null);
  assert.throws(() => startStack(keyOf(task)), /live-monitor\/stacks\/none\.json/);
});

test('a broken file refuses the start without touching the task', async () => {
  write('{ nope');
  const task = taskIn('none');
  await assert.rejects(startStackFresh(keyOf(task)), /invalid .*stack\.json/);
  assert.equal(task.stack ?? null, null);
});

test('the file\'s services start and stop', async () => {
  write(REPO);
  const task = taskIn('none');
  execFileSync('git', ['init', '-q'], { cwd: task.worktreePath });
  writeFileSync(path.join(task.worktreePath, 'srv.cjs'),
    "require('http').createServer((q, r) => r.end('ok')).listen(Number(process.argv[2]), '127.0.0.1');\n");
  await startStackFresh(keyOf(task));
  try {
    const end = Date.now() + 30_000;
    while (task.stack.status === 'starting' && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    assert.equal(task.stack.status, 'running', task.stack.error);
    const { port } = task.stack.services.web;
    assert.ok(port >= RANGE.from && port <= RANGE.to);
  } finally {
    await stopStack(keyOf(task));
  }
  assert.equal(task.stack, null);
});

test('on a runner the file comes from the runner\'s checkout, and is read again', async () => {
  rmSync(FILE, { force: true });
  let text = JSON.stringify(REPO);
  let own = null;
  let down = false;
  const asked = [];
  const box = {
    name: 'devbox', kind: 'runner', path: path.posix, home: null,
    async info() { this.home = '/home/runner'; return {}; },
    fs: {
      async exists(p) { if (down) throw new Error('unreachable'); asked.push(p); return (p.includes('/.config/') ? own : text) !== null; },
      async readFile(p) { return p.includes('/.config/') ? own : text; },
    },
  };
  config.machines = { devbox: { kind: 'runner', url: 'http://127.0.0.1:9', token: 't' } };
  registerRunnerClient(() => box);

  const changed = new Promise((r) => repoStackEvents.once('change', r));
  // Nothing is known yet: today's answer, and a read in the background.
  assert.equal(stackConfig('none', 'devbox'), null);
  assert.deepEqual(await changed, { project: 'none' });
  assert.ok(asked.includes('/home/runner/.config/live-monitor/stacks/none.json'));
  assert.ok(asked.includes('/home/runner/src/app/.board/stack.json'));
  assert.deepEqual(stackConfig('none', 'devbox'), { ...REPO, portRange: RANGE });

  down = true;
  await assert.rejects(loadRepoStack('none', 'devbox'), /unreachable/);
  assert.ok(stackConfig('none', 'devbox'), 'the last copy stays');

  down = false;
  text = '{ nope';
  await loadRepoStack('none', 'devbox');
  assert.throws(() => stackConfig('none', 'devbox'), /stack\.json on devbox/);

  text = null;
  await loadRepoStack('none', 'devbox');
  assert.equal(stackConfig('none', 'devbox'), null);

  own = JSON.stringify(REPO);
  await loadRepoStack('none', 'devbox');
  assert.deepEqual(stackConfig('none', 'devbox'), { ...REPO, portRange: RANGE });
});

test('the machine\'s own file wins over the repository\'s, not over the board\'s own', () => {
  const dir = path.join(DIR, 'stacks');
  const before = process.env.HFSMON_STACKS_DIR;
  process.env.HFSMON_STACKS_DIR = dir;
  try {
    write(REPO);
    const mine = { services: { mine: { command: 'mine-server {port}' } } };
    write(mine, path.join(dir, 'none.json'));
    write(mine, path.join(dir, 'own.json'));
    assert.deepEqual(stackConfig('none'), { ...mine, portRange: RANGE });
    assert.deepEqual(stackConfig('own'), OWN);
    write('{', path.join(dir, 'none.json'));
    assert.throws(() => stackConfig('none'), (e) => e.code === 'repo_stack' && e.message.includes('none.json'));
  } finally {
    if (before === undefined) delete process.env.HFSMON_STACKS_DIR;
    else process.env.HFSMON_STACKS_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
