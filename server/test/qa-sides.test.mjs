// What a before/after comparison leaves when the board dies halfway, and what
// the next start, or the next comparison, may take away. Real git on a temp
// repository and a real child process; the scan of the machine's processes is
// faked, since a real one takes up to 15 s on a busy Windows.
import { DATA_DIR } from './isolate.mjs';

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

const { cleanLeftSides, forgetSide, freeFolder, rememberProcesses, rememberSide, sideHooks } = await import('../src/qasides.js');
const { LocalMachine } = await import('../src/machine.js');
const { trashHooks } = await import('../src/trash.js');

const KEY = 'p#5';
const FILE = path.join(DATA_DIR, 'qa-sides.json');
const LIMIT = { timeout: 60_000 };
const saved = { ...sideHooks };
const savedTrash = { ...trashHooks };
const spawned = [];
afterEach(() => {
  Object.assign(sideHooks, saved);
  Object.assign(trashHooks, savedTrash);
  for (const c of spawned.splice(0)) c.kill('SIGKILL');
  forgetSide(KEY);
});

const git = (args, cwd) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' });
const written = () => JSON.parse(readFileSync(FILE, 'utf8'));
const rewrite = (over) => { const all = written(); Object.assign(all[KEY], over); writeFileSync(FILE, JSON.stringify(all)); };
const row = (pid, start, over = {}) => ({ pid, ppid: 1, start, name: 'node', what: `w${pid}`, inside: true, ...over });

/** A comparison on disk, written down by a board that is gone. */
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
  const c = { repo, dir, machine, lines: [], procs: [], ended: [], alive: false };
  Object.assign(sideHooks, {
    machine: () => machine, snapshot: async () => c.procs, pidAlive: () => c.alive,
    endCaptured: async (list) => { c.ended.push(...list.map((p) => p.pid)); },
  });
  trashHooks.endHolders = async () => [];
  await rememberSide(KEY, { project: 'p', worktreePath: dir, createdAt: new Date().toISOString() }, machine);
  assert.deepEqual(written()[KEY].owner, { host: os.hostname(), pid: process.pid, start: null });
  rewrite({ owner: { host: os.hostname(), pid: 990000, start: 1 } });
  c.clean = async () => { c.lines.length = 0; await cleanLeftSides((l) => c.lines.push(l)); return c.lines.join('\n'); };
  c.free = () => freeFolder(KEY, machine, dir, (l) => c.lines.push(l));
  return c;
}

test('its own servers and its worktree go; a second start finds nothing to do', LIMIT, async () => {
  const c = await comparison();
  const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: c.dir, stdio: 'ignore', windowsHide: true });
  spawned.push(server);
  const gone = new Promise((r) => { server.on('exit', r); });
  c.procs = [row(process.pid, 7, { inside: false }), row(server.pid, 8, { ppid: process.pid })];
  await rememberProcesses(KEY, [server.pid]);
  assert.deepEqual(written()[KEY].processes, [{ pid: server.pid, start: 8 }]);
  assert.equal(written()[KEY].owner.start, 7);
  sideHooks.endCaptured = async (list) => {
    assert.deepEqual(list.map((p) => p.pid), [server.pid]);
    server.kill('SIGKILL');
    await gone;
    c.procs = [];
  };
  // The board that wrote it is gone: its server hangs from nobody.
  rewrite({ owner: { host: os.hostname(), pid: 990000, start: 1 } });
  c.procs = [row(server.pid, 8)];
  assert.match(await c.clean(), /removed what an earlier comparison left/);
  assert.equal(existsSync(c.dir), false);
  assert.doesNotMatch(git(['worktree', 'list'], c.repo), /qa-compare/);
  assert.deepEqual(written(), {});
  assert.equal(await c.clean(), '');
});

test('the comparison of a board that is still alive is not touched, at the start nor by the next one', LIMIT, async () => {
  const c = await comparison();
  rewrite({ processes: [{ pid: 990001, start: 10 }] });
  c.alive = true;
  c.procs = [row(990000, 1, { inside: false }), row(990001, 10)];
  assert.match(await c.clean(), /left as it is: another board \(pid 990000/);
  await assert.rejects(c.free(), /another board \(pid 990000/);
  for (const owner of [{ host: os.hostname(), pid: 990000, start: null }, { host: 'elsewhere', pid: 1, start: 1 }, undefined]) {
    rewrite({ owner });
    assert.match(await c.clean(), /another board/, JSON.stringify(owner));
  }
  assert.deepEqual(c.ended, []);
  assert.ok(existsSync(c.dir) && written()[KEY]);
  // Its pid belongs to another program now.
  rewrite({ owner: { host: os.hostname(), pid: 990000, start: 2 } });
  sideHooks.endCaptured = async () => { c.procs = []; };
  await c.free();
  assert.equal(existsSync(c.dir), false);
});

test('a process it did not start is never ended, and keeps the worktree', LIMIT, async () => {
  const c = await comparison();
  rewrite({ processes: [{ pid: 990001, start: 10 }] });
  // The pid it wrote down now names another process; and somebody else is inside.
  c.procs = [row(990001, 20), row(990002, 5)];
  assert.match(await c.clean(), /in use by pid 990001 \(w990001\); pid 990002 \(w990002\)/);
  assert.deepEqual(c.ended, []);
  assert.ok(existsSync(c.dir) && written()[KEY], 'the next start tries again');

  // Its own, with a child born later, goes; the other one still holds the folder.
  c.procs = [row(990001, 10), row(990002, 5), row(990003, 30, { ppid: 990001, inside: false })];
  await c.clean();
  assert.deepEqual(c.ended.sort(), [990001, 990003]);
  assert.equal(existsSync(c.dir), true);

  sideHooks.snapshot = async () => { throw new Error('no answer'); };
  assert.match(await c.clean(), /could not clean .*no answer/);
  assert.equal(existsSync(c.dir), true, 'what cannot be looked at is left');
});

test('a worktree with changes, or with commits of its own, is left and said', LIMIT, async () => {
  const c = await comparison();
  writeFileSync(path.join(c.dir, 'work.txt'), 'x');
  assert.match(await c.clean(), /left as it is: it has changes that are not in git/);
  await assert.rejects(c.free(), /already there: it has changes/);
  git(['add', '.'], c.dir);
  git(['commit', '-q', '-m', 'work'], c.dir);
  assert.match(await c.clean(), /it has changes/);
  assert.ok(existsSync(path.join(c.dir, 'work.txt')));
});

test('a worktree of the same name without its mark is somebody else\'s', LIMIT, async () => {
  const c = await comparison();
  git(['worktree', 'remove', '--force', c.dir], c.repo);
  git(['worktree', 'add', '--detach', c.dir], c.repo);
  await assert.rejects(c.free(), /nothing proves that this board made it/);
  await assert.rejects(c.free(), /nothing proves/, 'nor with no record at all');
  assert.equal(existsSync(c.dir), true);
});

test('the board does not wait for a slow scan, and a new comparison does', LIMIT, async () => {
  const c = await comparison();
  let answer;
  sideHooks.snapshot = () => new Promise((r) => { answer = () => r([]); });
  const cleaning = c.clean();
  let freed = false;
  const free = c.free().then(() => { freed = true; });
  while (!answer) await new Promise((r) => { setTimeout(r, 20); });
  assert.equal(freed, false);
  answer();
  await Promise.all([cleaning, free]);
  assert.equal(existsSync(c.dir), false);
});
