import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

import { createWorktree, ensureDetachedWorktree, fetchBranch, fetchOrigin, pushBranch } from '../src/worktree.js';
import { UNTRANSLATED, lockPathsIn, mayHoldLock, staleLockHooks, withStaleLockRecovery } from '../src/stalelock.js';
import { LocalMachine } from '../src/machine.js';
import { RunnerMachine } from '../src/runner-client.js';
import { createRunner } from '../src/runner/app.js';
import { autoApplyHooks } from '../src/pipeline.js';
import { settings } from '../src/settings.js';

/**
 * A board killed as a `git push` ended leaves `refs/remotes/origin/<b>.lock`,
 * and every later fetch of that clone fails on it. Real git, real lock files.
 */
const git = (args, cwd) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
// Older than any git this computer may have running: those count as holders.
const LONG_AGO = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);

function world(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'hfsmon-stale-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'clone');
  git(['init', '--bare', '-b', 'main', origin], root);
  git(['clone', origin, repo], root);
  git(['config', 'user.email', 'a@example.com'], repo);
  git(['config', 'user.name', 'A'], repo);
  git(['commit', '--allow-empty', '-m', 'one'], repo);
  git(['push', 'origin', 'HEAD:main', 'HEAD:feat/1-x'], repo);
  // Origin moves on without the clone knowing, so a fetch has to write the refs.
  const other = path.join(root, 'other');
  git(['clone', origin, other], root);
  git(['-c', 'user.email=b@example.com', '-c', 'user.name=B', 'commit', '--allow-empty', '-m', 'two'], other);
  git(['push', 'origin', 'HEAD:main', 'HEAD:feat/1-x'], other);
  const machine = new LocalMachine('local', { repoPath: repo, worktreeRoot: path.join(root, 'wt') });
  const lock = (ref, when = LONG_AGO) => {
    const file = path.join(repo, '.git', ...`${ref}.lock`.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '');
    if (when) utimesSync(file, when, when);
    return file;
  };
  const upToDate = (branch) => git(['rev-parse', `refs/remotes/origin/${branch}`], repo) === git(['rev-parse', branch], origin);
  return { repo, other, machine, lock, upToDate };
}

function warnings(t) {
  const seen = [];
  t.mock.method(console, 'warn', (line) => { seen.push(String(line)); });
  return seen;
}

test('an abandoned remote-tracking lock is removed, the fetch works, and it is logged', async (t) => {
  const w = world(t);
  const seen = warnings(t);
  const files = [w.lock('refs/remotes/origin/feat/1-x'), w.lock('refs/remotes/origin/main')];
  assert.equal(await fetchOrigin(w.machine, w.repo), null);
  for (const f of files) assert.equal(existsSync(f), false, f);
  assert.ok(w.upToDate('feat/1-x') && w.upToDate('main'));
  assert.ok(seen.some((l) => /removed/.test(l) && l.includes('1-x.lock')), seen.join('\n'));
});

test('new worktrees and single-branch fetches recover too, also from inside a worktree', async (t) => {
  const w = world(t);
  warnings(t);
  w.lock('refs/remotes/origin/main');
  const lines = [];
  const wt = await createWorktree(w.machine, 'feat/2-y', { onLine: (l) => lines.push(l) });
  assert.ok(lines.some((l) => /removed/.test(l)), lines.join('\n'));
  const file = w.lock('refs/remotes/origin/feat/1-x');
  git(['push', '--force', 'origin', 'HEAD~1:feat/1-x'], w.other);
  assert.deepEqual(await fetchBranch(w.machine, wt, 'feat/1-x'), { ok: true, missing: false });
  assert.equal(existsSync(file), false);
  git(['push', '--force', 'origin', 'HEAD~1:main'], w.other);
  w.lock('refs/remotes/origin/main');
  await ensureDetachedWorktree(w.machine, 'main', '_proyecto');
});

test('a recent lock is left alone', async (t) => {
  const w = world(t);
  const file = w.lock('refs/remotes/origin/main', null);
  assert.match(await fetchOrigin(w.machine, w.repo), /cannot lock ref/);
  assert.equal(existsSync(file), true);
});

test('a lock made while a git that still runs was alive is left alone', async (t) => {
  const w = world(t);
  t.mock.property(staleLockHooks, 'minAgeMs', 0);
  const holder = spawn('git', ['cat-file', '--batch'], { cwd: w.repo, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise((r) => { holder.once('close', r); });
  try {
    holder.stdin.write('HEAD\n');
    await new Promise((r) => { holder.stdout.once('data', r); });
    const file = w.lock('refs/remotes/origin/main', null);
    assert.match(await fetchOrigin(w.machine, w.repo), /cannot lock ref/);
    assert.equal(existsSync(file), true);
  } finally {
    holder.stdin.end();
    await closed;
  }
});

test('other locks are never touched, however old', async (t) => {
  const w = world(t);
  const others = [w.lock('index'), w.lock('HEAD'), w.lock('refs/heads/main'), w.lock('config'), w.lock('packed-refs'), w.lock('refs/remotes/origin/unrelated')];
  w.lock('refs/remotes/origin/main');
  warnings(t);
  assert.equal(await fetchOrigin(w.machine, w.repo), null);
  for (const f of others) assert.equal(existsSync(f), true, f);

  // Even when git itself blames one of them.
  const file = w.lock('refs/heads/feat/1-x');
  let runs = 0;
  await withStaleLockRecovery(w.machine, w.repo, async () => {
    runs += 1;
    return { ok: false, stderr: [file, others[0]].map((f) => `fatal: Unable to create '${f}': File exists.`).join('\n') };
  });
  assert.equal(runs, 1);
  assert.equal(existsSync(file), true);
  assert.equal(existsSync(others[0]), true);
});

test('only "File exists" on a lock the board may remove counts', () => {
  const at = (p, why) => `error: cannot lock ref 'x': Unable to create '${p}': ${why}.`;
  assert.deepEqual(lockPathsIn(at('/r/.git/refs/remotes/origin/a.lock', 'File exists')), ['/r/.git/refs/remotes/origin/a.lock']);
  assert.deepEqual(lockPathsIn(at('/r/.git/packed-refs.lock', 'File exists')), ['/r/.git/packed-refs.lock']);
  assert.deepEqual(lockPathsIn('error: could not lock config file .git/config: File exists'), ['.git/config.lock']);
  for (const s of [
    'error: could not lock config file .git/config: Permission denied', 'error: could not lock config file /r/.git/config.worktree: File exists',
    at('/r/.git/refs/remotes/origin/a.lock', 'Permission denied'), at('/r/.git/index.lock', 'File exists'),
    at('/r/.git/refs/heads/a.lock', 'File exists'), at('/r/.git/HEAD.lock', 'File exists'), 'fatal: could not resolve host', undefined,
  ]) assert.deepEqual(lockPathsIn(s), [], String(s));
});

test('config.lock: a push gets its upstream, and new worktrees work again', async (t) => {
  const w = world(t);
  warnings(t);
  const wt = await createWorktree(w.machine, 'feat/3-z');
  const file = w.lock('config');
  await pushBranch(w.machine, wt, 'feat/3-z');
  assert.equal(existsSync(file), false);
  assert.equal(git(['rev-parse', '--abbrev-ref', '@{u}'], wt), 'origin/feat/3-z');

  w.lock('config');
  const fresh = await createWorktree(w.machine, 'feat/4-w');
  assert.equal(git(['symbolic-ref', '--short', 'HEAD'], fresh), 'feat/4-w');
  w.lock('config');
  const adopted = await createWorktree(w.machine, 'feat/1-x', { adopt: true });
  assert.equal(git(['rev-parse', 'HEAD'], adopted), git(['rev-parse', 'origin/feat/1-x'], w.repo));
  assert.equal(existsSync(file), false);
});

test('packed-refs.lock of a killed prune is removed, with the half-written file next to it', async (t) => {
  const w = world(t);
  warnings(t);
  git(['fetch', 'origin'], w.repo);
  git(['pack-refs', '--all'], w.repo);
  git(['push', 'origin', '--delete', 'feat/1-x'], w.other);
  const file = w.lock('packed-refs');
  const half = file.replace(/lock$/, 'new');
  writeFileSync(half, '');
  utimesSync(half, LONG_AGO, LONG_AGO);
  assert.equal(await fetchOrigin(w.machine, w.repo), null);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(half), false);
  assert.throws(() => git(['rev-parse', '--verify', 'refs/remotes/origin/feat/1-x'], w.repo));
});

test('recent config and packed-refs locks are left alone', async (t) => {
  const w = world(t);
  warnings(t);
  const files = [w.lock('config', null), w.lock('packed-refs', null)];
  let runs = 0;
  await withStaleLockRecovery(w.machine, w.repo, async () => {
    runs += 1;
    return { ok: false, stderr: `error: could not lock config file .git/config: File exists\nfatal: Unable to create '${files[1]}': File exists.` };
  });
  assert.equal(runs, 1);
  for (const f of files) assert.equal(existsSync(f), true, f);
});

test('the lock stays when the running processes cannot be listed', async (t) => {
  const w = world(t);
  const seen = warnings(t);
  // A PATH with git and nothing else: neither `ps` nor PowerShell is found.
  let bin;
  if (process.platform === 'win32') bin = path.join(git(['--exec-path'], w.repo), '..', '..', 'bin');
  else {
    bin = path.join(w.repo, '..', 'bin');
    mkdirSync(bin);
    symlinkSync(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), path.join(bin, 'git'));
  }
  const key = Object.keys(process.env).find((k) => /^path$/i.test(k));
  const exec = w.machine.exec.bind(w.machine);
  w.machine.exec = (file, args, opts) => exec(file, args, file === 'git' ? opts : { ...opts, env: { [key]: bin } });
  const file = w.lock('refs/remotes/origin/main');
  assert.match(await fetchOrigin(w.machine, w.repo), /cannot lock ref/);
  assert.equal(existsSync(file), true);
  assert.ok(seen.some((l) => /could not be checked \(spawnSync (ps|powershell)/.test(l)), seen.join('\n'));
});

test('a path that leaves refs/remotes through a link is not followed', async (t) => {
  const w = world(t);
  const seen = warnings(t);
  const file = w.lock('refs/heads/main');
  const link = path.join(w.repo, '.git', 'refs', 'remotes', 'evil');
  symlinkSync(path.dirname(file), link, 'junction');
  let runs = 0;
  await withStaleLockRecovery(w.machine, w.repo, async () => {
    runs += 1;
    return { ok: false, stderr: `fatal: Unable to create '${path.join(link, 'main.lock')}': File exists.` };
  });
  assert.equal(runs, 1);
  assert.equal(existsSync(file), true);
  assert.ok(seen.some((l) => /not one the board may remove/.test(l)), seen.join('\n'));
});

test('review points applied on their own: the fetch before them recovers', async (t) => {
  const w = world(t);
  warnings(t);
  t.mock.method(settings, 'applyClearPointsFor', () => true);
  const file = w.lock('refs/remotes/origin/feat/1-x');
  const task = { issue: 1, project: 'hfs', branch: 'feat/1-x', worktreePath: w.repo };
  // Origin moved on, so past the fetch it says the two differ.
  assert.equal(await autoApplyHooks.blocked(task, { risk: { level: 'safe' } }), 'the worktree and the PR branch differ');
  assert.equal(existsSync(file), false);
});

test('on a runner, over its real HTTP interface', async (t) => {
  const w = world(t);
  const seen = warnings(t);
  const paths = { repoPath: w.repo, worktreeRoot: w.machine.worktreeRoot };
  const runner = createRunner({ token: 't', ...paths, attachmentsDir: path.join(w.repo, '..', 'attachments') });
  t.after(() => runner.close());
  const { port } = await runner.listen(0, '127.0.0.1');
  const m = new RunnerMachine('devbox', { url: `http://127.0.0.1:${port}`, token: 't', ...paths });
  const file = w.lock('refs/remotes/origin/main');
  assert.equal(await fetchOrigin(m, w.repo), null);
  assert.equal(existsSync(file), false);
  assert.ok(seen.some((l) => /devbox: removed/.test(l)), seen.join('\n'));
  const young = w.lock('refs/remotes/origin/feat/1-x', null);
  git(['push', '--force', 'origin', 'HEAD~1:feat/1-x'], w.other);
  assert.match(await fetchOrigin(m, w.repo), /cannot lock ref/);
  assert.equal(existsSync(young), true);
});

test('only git itself counts as a possible holder, not programs that start with the same letters', () => {
  for (const [name, line] of [
    ['git.exe', '"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" fetch origin --prune'],
    ['git.exe', ''],   // another user's process: its command line cannot be read
    ['git', 'git fetch origin'], ['/usr/bin/git', '/usr/bin/git gc'], ['git-remote-https.exe', 'git-remote-https origin'],
    ['git.exe', 'git.exe -c credential.helper=manager push origin fsmonitor--daemon'],
  ]) assert.equal(mayHoldLock(name, line), true, `${name} ${line}`);
  for (const [name, line] of [
    ['GitHubDesktop.exe', '"C:\\x\\GitHubDesktop.exe"'], ['GitKraken.exe', 'GitKraken.exe'], ['gitlab-runner.exe', 'gitlab-runner.exe run'],
    ['gitlab-runner', 'gitlab-runner run'], ['git-credential-manager.exe', 'git-credential-manager get'], ['git-credential-', 'git-credential-cache--daemon /x'],
    ['git.exe', '"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" fsmonitor--daemon run --detach'], ['git', 'git fsmonitor--daemon run'],
    ['node.exe', 'node git'],
  ]) assert.equal(mayHoldLock(name, line), false, `${name} ${line}`);
});

test('every git call whose lock errors are read runs with untranslated messages', async (t) => {
  const w = world(t);
  const exec = w.machine.exec.bind(w.machine);
  const seen = new Set();
  w.machine.exec = (file, args, opts) => {
    const what = args.find((a) => ['fetch', 'push', 'worktree'].includes(a));
    if (file === 'git' && what && !args.includes('prune') && !args.includes('--detach') && !args.includes('list')) {
      seen.add(what);
      for (const [k, v] of Object.entries(UNTRANSLATED)) assert.equal(opts?.env?.[k], v, `${args.join(' ')}: ${k}`);
      // What the caller already asked for is still there.
      if (what === 'push') assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0');
      assert.equal(opts.env.LC_ALL, undefined, 'hooks keep their encoding');
    }
    return exec(file, args, opts);
  };
  const wt = await createWorktree(w.machine, 'feat/5-v');
  await createWorktree(w.machine, 'feat/1-x', { adopt: true });
  await pushBranch(w.machine, wt, 'feat/5-v');
  await fetchBranch(w.machine, wt, 'feat/1-x');
  await fetchOrigin(w.machine, wt);
  await ensureDetachedWorktree(w.machine, 'main', '_proyecto');
  assert.deepEqual([...seen].sort(), ['fetch', 'push', 'worktree']);
});
