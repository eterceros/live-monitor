// What a before/after comparison leaves when the board dies halfway, and what
// the next start may take away. Real git on a temp repository and one real
// child process; docker is off in tests.
import { DATA_DIR } from './isolate.mjs';

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

const { cleanLeftSides, forgetSide, rememberProcesses, rememberSide, sideHooks } = await import('../src/qasides.js');
const { LocalMachine } = await import('../src/machine.js');

const saved = { ...sideHooks };
const spawned = [];
afterEach(() => { Object.assign(sideHooks, saved); for (const c of spawned.splice(0)) c.kill(); });

const git = (args, cwd) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' });
const written = () => JSON.parse(readFileSync(path.join(DATA_DIR, 'qa-sides.json'), 'utf8'));

async function comparison() {
  const root = realpathSync.native(tempDir('hfsmon-qa-sides-'));
  const repo = path.join(root, 'repo');
  const worktreeRoot = path.join(root, 'wt');
  mkdirSync(repo);
  mkdirSync(worktreeRoot);
  git(['init', '-q', '-b', 'main', '.'], repo);
  git(['commit', '-q', '--allow-empty', '-m', 'seed'], repo);
  const dir = path.join(worktreeRoot, 'qa-compare-5');
  git(['worktree', 'add', '--detach', dir], repo);
  const machine = new LocalMachine('local', { repoPath: repo, worktreeRoot });
  sideHooks.machine = () => machine;
  const remember = () => rememberSide('p#5', { project: 'p', worktreePath: dir, createdAt: new Date().toISOString() }, machine);
  await remember();
  const lines = [];
  return { repo, dir, machine, remember, lines, clean: () => cleanLeftSides((l) => lines.push(l)) };
}

test('its own servers and its worktree go; a second start finds nothing to do', async () => {
  const c = await comparison();
  const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: c.dir, stdio: 'ignore', windowsHide: true });
  spawned.push(server);
  const gone = new Promise((r) => { server.on('exit', r); });
  await rememberProcesses('p#5', [server.pid]);
  assert.equal(written()['p#5'].processes[0].pid, server.pid);
  await c.clean();
  await gone;
  assert.equal(existsSync(c.dir), false, c.lines.join('\n'));
  assert.doesNotMatch(git(['worktree', 'list'], c.repo), /qa-compare/);
  assert.deepEqual(written(), {});
  c.lines.length = 0;
  await c.clean();
  assert.deepEqual(c.lines, []);
});

test('a process it did not start is never ended, and keeps the worktree', async () => {
  const c = await comparison();
  const at = path.join(DATA_DIR, 'qa-sides.json');
  const all = written();
  all['p#5'].processes = [{ pid: 990001, start: 10 }];
  writeFileSync(at, JSON.stringify(all));
  const ended = [];
  sideHooks.endCaptured = async (list) => { ended.push(...list.map((p) => p.pid)); };
  // The pid it wrote down now names another process; and somebody else is inside.
  const procs = [{ pid: 990001, ppid: 1, start: 20, name: 'node', what: 'other', inside: true }, { pid: 990002, ppid: 1, start: 5, name: 'node', what: 'theirs', inside: true }];
  sideHooks.snapshot = async () => procs;
  await c.clean();
  assert.deepEqual(ended, []);
  assert.equal(existsSync(c.dir), true);
  assert.match(c.lines.join('\n'), /is left: in use by pid 990001 \(other\); pid 990002 \(theirs\)/);
  assert.ok(written()['p#5'], 'the next start tries again');

  // Its own, with a child born later, goes; the other one still holds the folder.
  procs[0].start = 10;
  procs.push({ pid: 990003, ppid: 990001, start: 30, name: 'esbuild', what: 'child', inside: false });
  await c.clean();
  assert.deepEqual(ended.sort(), [990001, 990003]);
  assert.equal(existsSync(c.dir), true);

  sideHooks.snapshot = async () => { throw new Error('no answer'); };
  await c.clean();
  assert.equal(existsSync(c.dir), true, 'what cannot be looked at is left');
  forgetSide('p#5');
});

test('a worktree of the same name without its mark is somebody else\'s', async () => {
  const c = await comparison();
  sideHooks.snapshot = async () => [];
  git(['worktree', 'remove', '--force', c.dir], c.repo);
  git(['worktree', 'add', '--detach', c.dir], c.repo);
  await c.clean();
  assert.equal(existsSync(c.dir), true);
  assert.match(c.lines.join('\n'), /left as it is/);
  assert.deepEqual(written(), {});
});

test('nothing is written down for a runner', async () => {
  await rememberSide('p#6', { project: 'p', worktreePath: 'x' }, { kind: 'runner' });
  assert.equal(existsSync(path.join(DATA_DIR, 'qa-sides.json')) && 'p#6' in written(), false);
});
