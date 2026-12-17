// Which package manager the board installs with, and that an install leaves the
// worktree as clean as it found it. Real folders and a real git repository; only
// the install command itself is faked.
import './isolate.mjs';
import { tempDir } from './teardown.mjs';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

process.env.HFSMON_NO_AUTOSTART = '1';

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { saveProjects } = await import('../src/projects.js');
const { prepareDependencies } = await import('../src/pipeline.js');
const { detectPackageManager, installCommand } = await import('../src/pkgmanager.js');

function repo(files) {
  const dir = tempDir('pkgm-');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const run = (bin, args, cwd) => new Promise((resolve) => {
  execFile(bin, args, { cwd }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }));
});

function machineOf(shell = () => {}) {
  const commands = [];
  return {
    commands,
    name: 'fake',
    platform: 'linux',
    path,
    fs: {
      exists: async (p) => existsSync(p),
      readFile: (p) => readFile(p, 'utf8'),
      writeFile: (p, c) => writeFile(p, c),
      mkdir: async (p) => mkdirSync(p, { recursive: true }),
    },
    exec: (bin, args, { cwd }) => run(bin, args, cwd),
    shell: async (command, { cwd }) => {
      commands.push(command);
      shell(cwd);
      return { ok: true, code: 0, stdout: '', stderr: '' };
    },
  };
}

const PNPM = JSON.stringify({ name: 'x', packageManager: 'pnpm@12.14.0' });

test('packageManager decides, then the lockfile; nothing falls back to npm over another manager', async () => {
  const cases = [
    [{ 'package.json': PNPM, 'package-lock.json': '{}' }, 'pnpm', null],
    [{ 'package.json': '{}', 'pnpm-lock.yaml': '' }, 'pnpm', 'pnpm-lock.yaml'],
    [{ 'package.json': '{}', 'package-lock.json': '{}', 'yarn.lock': '' }, 'npm', 'package-lock.json'],
    [{ 'package.json': '{}', 'yarn.lock': '' }, 'yarn', 'yarn.lock'],
    [{ 'package.json': '{}', 'bun.lock': '' }, 'bun', 'bun.lock'],
    [{ 'package.json': '{}' }, 'npm', null],
  ];
  for (const [files, name, lockfile] of cases) {
    const pm = await detectPackageManager(machineOf(), repo(files));
    assert.deepEqual([pm.name, pm.lockfile], [name, lockfile], JSON.stringify(files));
  }
});

test('the command of each manager: frozen with a lockfile, corepack only on POSIX', () => {
  const pm = (name, more = {}) => ({ name, lockfile: 'l', rootLockfile: null, berry: false, ...more });
  assert.match(installCommand(pm('pnpm'), 'linux'), /corepack.*; pnpm install --frozen-lockfile$/);
  assert.equal(installCommand(pm('pnpm'), 'win32'), 'pnpm install --frozen-lockfile');
  assert.equal(installCommand(pm('yarn'), 'win32'), 'yarn install --frozen-lockfile');
  assert.equal(installCommand(pm('yarn', { berry: true }), 'win32'), 'yarn install --immutable');
  assert.equal(installCommand(pm('bun'), 'linux'), 'bun install --frozen-lockfile');
  assert.equal(installCommand(pm('pnpm', { lockfile: null }), 'win32'), 'pnpm install');
  assert.equal(installCommand(pm('npm'), 'linux'), 'npm install');
  assert.equal(installCommand(pm('npm', { lockfile: null }), 'linux'), 'npm install --no-package-lock');
});

const OTHER = 'pkgm';
const entry = (id, more) => ({
  id, name: id, repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot,
  repo: `eterceros/${id}`, assignee: config.github.assignee, reviewer: null, overrides: {}, ...more,
});
const register = (e2e, kind) => saveProjects([
  entry('hfs', { repo: config.github.repo ?? null }),
  entry(OTHER, { kind, overrides: { e2e, stack: null } }),
]);
before(() => register(null, 'node-web'));
after(() => register(null, 'node-web'));

let n = 7800;
async function taskIn(files) {
  const dir = repo(files);
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i']]) {
    assert.ok((await run('git', args, dir)).ok);
  }
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, OTHER);
  task.worktreePath = dir;
  return task;
}
const status = async (dir) => (await run('git', ['status', '--porcelain'], dir)).stdout.trim();
const installsPnpm = (dir) => {
  mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  writeFileSync(path.join(dir, 'node_modules/.modules.yaml'), '');
};
const FILES = { 'package.json': PNPM, 'pnpm-lock.yaml': 'a\n', '.gitignore': 'node_modules/\n' };

test('a node-web project with the stamped `npm install` installs with pnpm on a pnpm repo', async () => {
  register({ installCommand: 'npm install' }, 'node-web');
  const task = await taskIn(FILES);
  const m = machineOf(installsPnpm);
  assert.deepEqual(await prepareDependencies(task, m), { ok: true });
  assert.equal(m.commands.length, 1);
  assert.match(m.commands[0], /pnpm install --frozen-lockfile$/);
});

test('a command a person wrote is left alone', async () => {
  register({ installCommand: 'npm install' }, 'cli-lib');
  const task = await taskIn(FILES);
  const m = machineOf();
  await prepareDependencies(task, m);
  assert.deepEqual(m.commands, ['npm install']);
});

test('a finished install is not repeated, and a changed lockfile installs again', async () => {
  for (const e2e of [{ installCommand: 'auto' }, null]) {
    register(e2e, 'node-web');
    const task = await taskIn(FILES);
    const m = machineOf(installsPnpm);
    await prepareDependencies(task, m);
    await prepareDependencies(task, m);
    assert.equal(m.commands.length, 1, JSON.stringify(e2e));
    writeFileSync(path.join(task.worktreePath, 'pnpm-lock.yaml'), 'b\n');
    await prepareDependencies(task, m);
    assert.equal(m.commands.length, 2, JSON.stringify(e2e));
  }
});

test('a lockfile the install creates is removed; a tracked one it changes is kept', async () => {
  register({ installCommand: 'npm ci --prefix .' }, 'node-web');
  const task = await taskIn(FILES);
  const dir = task.worktreePath;
  await prepareDependencies(task, machineOf(() => {
    writeFileSync(path.join(dir, 'package-lock.json'), '{}');
    writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'rewritten\n');
  }));
  assert.equal(await status(dir), 'M pnpm-lock.yaml');
  assert.equal(readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8'), 'rewritten\n');
});

test('a lockfile that already had changes is kept', async () => {
  register({ installCommand: 'auto' }, 'node-web');
  const task = await taskIn(FILES);
  const lock = path.join(task.worktreePath, 'pnpm-lock.yaml');
  writeFileSync(lock, 'by the fix\n');
  await prepareDependencies(task, machineOf(installsPnpm));
  assert.equal(readFileSync(lock, 'utf8'), 'by the fix\n');
});

test('a member of a pnpm workspace is covered by the root install', async () => {
  register(null, 'node-web');
  const task = await taskIn({ ...FILES, 'pnpm-workspace.yaml': 'packages: [web]\n', 'web/package.json': '{}' });
  const m = machineOf(installsPnpm);
  await prepareDependencies(task, m);
  assert.equal(m.commands.length, 1);
});

test('a workspace member is proven installed by what its install writes at the root', async () => {
  register({ installCommand: 'auto', relativeCwd: 'web' }, 'node-web');
  const task = await taskIn({ ...FILES, 'pnpm-workspace.yaml': 'packages: [web]\n', 'web/package.json': '{}' });
  const m = machineOf((cwd) => installsPnpm(path.dirname(cwd)));
  await prepareDependencies(task, m);
  await prepareDependencies(task, m);
  assert.equal(m.commands.length, 1);
});
