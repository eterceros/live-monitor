import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tempDir } from './teardown.mjs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createLeftovers, parseSize, composeName } from '../src/leftovers.js';
import { LocalMachine } from '../src/machine.js';
import { DOCKER_LABEL, worktreeId } from '../src/taskenv.js';

// Real git on a temp repo; docker and the process scan are faked.
const git = (args, cwd) => execFileSync(
  'git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' },
);

function fixture({ docker = {}, processes = {}, tasks = [], sides = [] } = {}) {
  const root = realpathSync.native(tempDir('hfsmon-left-'));
  const repo = path.join(root, 'repo');
  const wtRoot = path.join(root, 'wt');
  mkdirSync(repo);
  mkdirSync(wtRoot);
  git(['init', '-b', 'main', '.'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test'], repo);
  writeFileSync(path.join(repo, 'a.txt'), 'x\n');
  git(['add', '.'], repo);
  git(['commit', '-m', 'seed'], repo);

  const calls = [];
  const machine = new LocalMachine('local', { repoPath: repo, worktreeRoot: wtRoot });
  const real = machine.exec.bind(machine);
  machine.exec = async (file, args, opts) => {
    if (file !== 'docker') return real(file, args, opts);
    calls.push(args.join(' '));
    const ok = (stdout) => ({ ok: true, code: 0, stdout, stderr: '' });
    const { containers = [], volumes = [], images = [] } = docker;
    const line = args.join(' ');
    if (line.startsWith('ps ')) return ok(containers.map((c) => c.Id).join('\n'));
    if (line.startsWith('inspect ')) return ok(JSON.stringify(containers));
    if (line.startsWith('volume ls')) return ok(volumes.map((v) => v.Name).join('\n'));
    if (line.startsWith('volume inspect')) return ok(JSON.stringify(volumes));
    if (line.startsWith('image ls')) return ok(images.map((i) => i.Id).join('\n'));
    if (line.startsWith('image inspect')) return ok(JSON.stringify(images.filter((i) => args.includes(i.Id))));
    return ok('');
  };
  const killed = [];
  machine.daemon.kill = async (pid) => { killed.push(pid); };

  const placed = [];
  const api = createLeftovers({
    tasks: () => tasks,
    sides: () => sides,
    projects: () => [{ id: 'p' }],
    machineNames: () => ['local'],
    machine: async () => machine,
    holder: () => null,
    busy: () => null,
    lock: (_p, fn) => fn(),
    removePlace: async (task, name) => { placed.push([task.issue, name]); },
    findProcesses: async (_m, dir) => Object.entries(processes)
      .filter(([name]) => path.join(wtRoot, name).startsWith(dir))
      .map(([, p]) => p),
    boardRoot: path.join(root, 'board'),
  });
  return {
    api, repo, wtRoot, calls, killed, placed, tasks,
    add(name, dir = wtRoot) {
      const wt = path.join(dir, name);
      git(['worktree', 'add', '-b', name, wt], repo);
      return wt;
    },
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  };
}

const named = (items, kind) => items.filter((i) => i.kind === kind).map((i) => i.name).sort();

test('only unclaimed worktrees are listed, with the finished task apart', async (t) => {
  const tasks = [];
  const f = fixture({ tasks });
  t.after(f.cleanup);
  tasks.push(
    { project: 'p', issue: 1, state: 'fixing', branch: 'live', worktreePath: f.add('live') },
    { project: 'p', issue: 2, state: 'done', branch: 'old', worktreePath: f.add('old') },
  );
  f.add('stray');
  git(['worktree', 'add', '--detach', path.join(f.wtRoot, '_proyecto')], f.repo);
  f.add('agent', path.join(f.repo, '.claude', 'worktrees'));
  f.add('elsewhere', path.dirname(f.repo));

  const { items, errors } = await f.api.list();
  assert.deepEqual(errors, []);
  assert.deepEqual(named(items, 'worktree'), ['agent', 'stray']);
  assert.deepEqual(named(items, 'finished'), ['old']);
});

test('locked is refused, dirty needs force, a worktree claimed meanwhile is kept', async (t) => {
  const tasks = [];
  const f = fixture({ tasks });
  t.after(f.cleanup);
  const locked = f.add('locked');
  git(['worktree', 'lock', locked], f.repo);
  const dirty = f.add('dirty');
  writeFileSync(path.join(dirty, 'new.txt'), 'x');
  const taken = f.add('taken');
  const { items } = await f.api.list();
  const id = (name) => items.find((i) => i.name === name).id;

  await assert.rejects(f.api.remove(id('locked'), { force: true }), { code: 'locked' });
  await assert.rejects(f.api.remove(id('dirty')), { code: 'needs_force' });
  assert.equal(existsSync(dirty), true);
  await f.api.remove(id('dirty'), { force: true });
  assert.equal(existsSync(dirty), false);

  tasks.push({ project: 'p', issue: 3, state: 'assigned', worktreePath: taken });
  await assert.rejects(f.api.remove(id('taken')), { code: 'gone' });
  assert.equal(existsSync(taken), true);
  assert.equal(existsSync(locked), true);
});

test('the copy of a running before/after comparison is nobody\'s leftover, nor is its docker', async (t) => {
  const sides = [];
  const docker = { containers: [] };
  const f = fixture({ sides, docker, tasks: [{ project: 'p', issue: 5, state: 'done' }] });
  t.after(f.cleanup);
  const dir = path.join(f.wtRoot, 'qa-compare-5');
  git(['worktree', 'add', '--detach', dir], f.repo);
  const labels = { [DOCKER_LABEL]: worktreeId(new LocalMachine('local', { repoPath: f.repo, worktreeRoot: f.wtRoot }), dir) };
  docker.containers.push({ Id: 'c5', Name: '/c5', State: { Status: 'exited' }, Config: { Labels: labels } });
  const before = await f.api.list();
  assert.deepEqual([named(before.items, 'worktree'), named(before.items, 'container')], [['qa-compare-5'], ['c5']]);
  sides.push({ machine: undefined, worktreePath: dir });
  assert.deepEqual((await f.api.list()).items, []);
  await assert.rejects(f.api.remove(before.items[0].id, { force: true }), { code: 'gone' });
  assert.equal(existsSync(dir), true);
});

test('a finished task goes through removePlace', async (t) => {
  const tasks = [];
  const f = fixture({ tasks });
  t.after(f.cleanup);
  tasks.push({ project: 'p', issue: 4, state: 'done', branch: 'old', worktreePath: f.add('old') });
  const { items } = await f.api.list();
  await f.api.remove(items[0].id);
  assert.deepEqual(f.placed, [[4, 'local']]);
});

test('processes in a leftover worktree are listed and ended only if still there', async (t) => {
  const processes = { stray: { pid: 4242, what: 'node watch' } };
  const f = fixture({ processes });
  t.after(f.cleanup);
  f.add('stray');
  const { items } = await f.api.list();
  const proc = items.find((i) => i.kind === 'process');
  assert.equal(proc.pid, 4242);
  assert.ok(items.find((i) => i.kind === 'worktree').risks.includes('processes'));
  await f.api.remove(proc.id);
  assert.deepEqual(f.killed, [4242]);
  delete processes.stray;
  await assert.rejects(f.api.remove(proc.id), { code: 'gone' });
  assert.deepEqual(f.killed, [4242]);
});

test('docker: live ones hidden, unattributed need force, used images hidden', async (t) => {
  const tasks = [];
  const container = (Id, labels, Status = 'exited', Image = 'sha256:used') => (
    { Id, Name: `/${Id}`, Image, State: { Status }, Config: { Labels: labels, Image: 'img' } });
  const docker = { containers: [], volumes: [], images: [{ Id: 'sha256:used' }, { Id: 'sha256:free', Size: 5 }] };
  const f = fixture({ tasks, docker });
  t.after(f.cleanup);
  const live = path.join(f.wtRoot, 'fix-9');
  tasks.push({ project: 'p', issue: 9, state: 'fixing', worktreePath: live });
  const dirLabel = (dir) => ({ 'com.docker.compose.project.working_dir': dir });
  docker.containers.push(
    container('mine', dirLabel(live)),
    container('ofrepo', dirLabel(f.repo)),
    container('running', {}, 'running'),
  );
  docker.volumes.push(
    { Name: 'perf_pgdata', Labels: { 'com.docker.compose.project': 'perf' } },
    { Name: 'fix-9_db', Labels: { 'com.docker.compose.project': 'fix-9' } },
  );

  const { items } = await f.api.list();
  assert.deepEqual(named(items, 'container'), ['ofrepo']);
  assert.deepEqual(named(items, 'volume'), ['perf_pgdata']);
  assert.equal(items.filter((i) => i.kind === 'image').length, 1);
  const volume = items.find((i) => i.kind === 'volume');
  assert.equal(volume.project, null);
  assert.deepEqual(volume.risks, ['volume_data', 'unattributed']);

  await assert.rejects(f.api.remove(volume.id), { code: 'needs_force' });
  assert.ok(!f.calls.includes('volume rm perf_pgdata'));
  await f.api.remove(volume.id, { force: true });
  assert.ok(f.calls.includes('volume rm perf_pgdata'));
  await f.api.remove(items.find((i) => i.kind === 'container').id);
  assert.ok(f.calls.includes('rm ofrepo'));
});

test('helpers', () => {
  assert.equal(parseSize('1.5GB'), 1_500_000_000);
  assert.equal(parseSize('0B'), 0);
  assert.equal(parseSize('N/A'), null);
  assert.equal(composeName('_My.App-1'), 'myapp-1');
});
