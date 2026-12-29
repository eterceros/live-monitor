import './isolate.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTreeReported, tempDir } from './teardown.mjs';
import { lifeline } from './lifeline.mjs';
import { freePortRange } from './free-port.mjs';

/**
 * Trying a start recipe once, for real: a small git repository, node servers and
 * a worktree each time. After every trial nothing may be left of it. Run with
 * `--child <project> <recipe>`, this file is the board that dies halfway.
 */
const { startTrial, trialOf, cancelTrial, recoverTrials, triedMark, trialHooks } = await import('../src/startrial.js');
const { stackHooks } = await import('../src/stack.js');
const { saveProjects, removeProject, listProjects } = await import('../src/projects.js');
const { DATA_DIR } = await import('../src/config.js');
const { localMachine } = await import('../src/machine.js');
const { taskTmpDir } = await import('../src/taskenv.js');
const { dockerHooks } = await import('../src/taskdocker.js');
const { trashHooks } = await import('../src/trash.js');
Object.assign(stackHooks, { pollMs: 50, trialPollMs: 50, trialRestMs: 6000, stopGraceMs: 500 });

if (process.argv[2] === '--child') {
  await startTrial(process.argv[3], JSON.parse(process.argv[4]));
  setInterval(() => {}, 1000);
} else {
  const DIR = realpathSync.native(tempDir('trial-'));
  // Of this file alone: another program on one of them would look like a server left behind.
  const PORTS = await freePortRange(12);
  // Every process of a trial tells it is there, and is known to be gone when it is.
  const life = await lifeline();
  const HERE = life.code("require('fs').appendFileSync(process.env.STARTED, 'one\\n');");
  const SERVER = `
const mode = process.argv[3];
console.log('hello from ' + mode);
if (mode === 'die') { console.error('boom'); process.exit(3); }
${HERE}
if (mode !== 'mute') setTimeout(() => require('http').createServer((q, r) => r.end('ok')).listen(Number(process.argv[2]), '127.0.0.1'), mode === 'late' ? 600 : 0);
`;
  // An install that hangs in a grandchild, as npm does below its shell.
  const HANG = HERE;
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.safecrlf=false', ...args], { cwd, encoding: 'utf8' });
  const until = async (fn, what, ms = 30_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) if (await fn()) return;
    assert.fail(`waited too long for ${typeof what === 'function' ? what() : what}`);
  };

  /** A registered project with its checkout, and what it takes to prove that nothing is left. */
  function project(id, { commit = true } = {}) {
    const repo = path.join(DIR, id);
    const root = path.join(DIR, `${id}-wt`);
    const startedFile = path.join(DIR, `${id}.started`);
    mkdirSync(repo);
    git(repo, 'init', '-q');
    writeFileSync(path.join(repo, 'srv.cjs'), SERVER);
    writeFileSync(path.join(repo, 'hang.cjs'), HANG);
    if (commit) { git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'one'); }
    saveProjects([...listProjects().filter((p) => p.id !== id), { id, name: id, repoPath: repo, worktreeRoot: root, github: { owner: 'o', repo: id }, assignee: 'someone' }]);
    /** How many of its processes have started so far. */
    const started = () => (existsSync(startedFile) ? readFileSync(startedFile, 'utf8').trim().split('\n').length : 0);
    const svc = (mode, more = {}) => ({ command: `node srv.cjs {port} ${mode}`, env: { STARTED: startedFile, SECRET: 's3cret' }, ...more });
    return {
      id, repo, root, wt: path.join(root, '_prueba'), started, svc, startedFile,
      recipe: (services, more = {}) => ({ portRange: PORTS, healthTimeoutMinutes: 1, services, ...more }),
      async finished() { await until(() => trialOf(id)?.state === 'done', () => `the trial to end: ${JSON.stringify(trialOf(id), null, 1)}`, 90_000); return trialOf(id); },
      async nothingLeft() {
        assert.equal(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1, 'only the checkout is registered');
        assert.equal(git(repo, 'branch', '--list').trim().split('\n').length, 1, 'no branch was made');
        assert.equal(existsSync(path.join(root, '_prueba')), false, 'the folder is gone');
        const trash = path.join(root, '.trash');
        await until(() => !existsSync(trash) || !readdirSync(trash).length, 'the folder moved aside to be deleted');
        const machine = Object.assign(Object.create(localMachine()), { worktreeRoot: root });
        assert.equal(existsSync(taskTmpDir(machine, path.join(root, '_prueba'))), false, 'its temp folder is gone');
        await life.gone();   // one left behind would never end by itself
        const file = path.join(DATA_DIR, 'start-trials.json');
        const text = existsSync(file) ? readFileSync(file, 'utf8') : '{"pending":{}}';
        assert.equal(JSON.parse(text).pending[id], undefined, 'nothing is noted as left to undo');
        assert.ok(!text.includes('s3cret'), 'no value of the recipe stays on disk');
        for (let port = PORTS.from; port < PORTS.from + 6; port++) {
          assert.equal(await new Promise((resolve) => {
            const s = net.connect({ port, host: '127.0.0.1' });
            s.once('connect', () => { s.destroy(); resolve(true); });
            s.once('error', () => resolve(false));
          }), false, `port ${port} is free`);
        }
      },
    };
  }

  // Looking for the processes in a folder takes PowerShell seconds, and every deletion
  // looks: only the tests that leave some behind do it for real. `trash.js` has its own tests.
  const lookInside = trashHooks.endHolders;
  const quick = () => { trashHooks.endHolders = async () => []; };
  const thorough = () => { trashHooks.endHolders = lookInside; };
  trashHooks.deleteTree = (dir) => fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  after(async () => {
    await life.close();   // ends whatever a failed test left running
    await removeTreeReported('startrial', DIR, { tolerate: true, timeoutMs: 3000 });
  });

  test('all answer: seconds per service, the checkout untouched, the mark kept until the recipe changes', async () => {
    quick();
    const p = project('good');
    // Neither a hook of the repository nor the work nobody committed is part of it.
    writeFileSync(path.join(p.repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\necho ran > "${p.repo.replaceAll('\\', '/')}/hooked"\n`, { mode: 0o755 });
    writeFileSync(path.join(p.repo, 'srv.cjs'), `${SERVER}\n// mine`);
    writeFileSync(path.join(p.repo, 'new.txt'), 'mine');
    const look = () => [git(p.repo, 'status', '--porcelain', '-uall'), readFileSync(path.join(p.repo, 'srv.cjs'), 'utf8'), readdirSync(p.repo).sort().join(), readFileSync(path.join(p.repo, '.git', 'config'), 'utf8'), readFileSync(path.join(p.repo, '.git', 'index')).toString('hex')];
    const before = look();
    const recipe = p.recipe({ web: p.svc('web', { label: 'Web' }), api: p.svc('late') }, { installCommand: 'echo installing-it' });
    assert.equal(trialOf('good'), null);
    assert.equal(triedMark('good', recipe), null);

    const first = await startTrial('good', recipe);
    assert.equal(first.state, 'preparing');
    assert.equal(first.dirty, 2);
    assert.equal(first.commit, git(p.repo, 'rev-parse', '--short', 'HEAD').trim());
    assert.deepEqual(first.services.map((s) => [s.name, s.label, s.ok]), [['web', 'Web', null], ['api', 'api', null]]);
    await assert.rejects(startTrial('good', recipe), { status: 409, code: 'trial_running' });

    const t = await p.finished();
    assert.deepEqual([t.ok, t.error, t.cleanupError, t.cancelled], [true, null, null, false]);
    assert.deepEqual(t.services.map((s) => s.ok), [true, true]);
    assert.ok(t.services[1].seconds >= 0.6 && t.services[1].seconds < 60, `${t.services[1].seconds} s`);
    assert.ok(t.services[0].log.includes('hello from web'));
    assert.ok(t.log.includes('installing-it'));
    assert.ok(!t.log.some((l) => l.includes('hello from')), 'each service has its own log');
    assert.deepEqual(look(), before, 'the checkout is as it was');
    await p.nothingLeft();

    const mark = triedMark('good', recipe);
    assert.deepEqual(mark.seconds, { web: t.services[0].seconds, api: t.services[1].seconds });
    const { web, api } = recipe.services;
    assert.ok(triedMark('good', { services: { web: { env: web.env, label: 'Web', command: web.command }, api }, installCommand: 'echo installing-it', healthTimeoutMinutes: 1 }), 'key order and ports do not count');
    assert.equal(triedMark('good', { ...recipe, services: { api, web } }), null, 'the order the services start in does');
    assert.equal(triedMark('good', { ...recipe, installCommand: 'echo other' }), null);
    assert.equal(triedMark('good', null), null);
    const reloaded = await import('../src/startrial.js?again');
    assert.deepEqual(reloaded.triedMark('good', recipe), mark, 'it survives a restart');
  });

  test('one dies, another is silent: each has its own verdict and the last lines of its log', async () => {
    quick();
    const p = project('mixed');
    await startTrial('mixed', p.recipe({ web: p.svc('late'), api: p.svc('die'), worker: p.svc('mute') }));
    const t = await p.finished();
    assert.equal(t.ok, false);
    assert.match(t.error, /api exited \(code 3\)/);
    assert.deepEqual(t.services.map((s) => s.ok), [true, false, false]);
    assert.deepEqual(t.services.map((s) => s.log.at(-1)), ['hello from late', 'process exited (code 3)', 'hello from mute']);
    assert.ok(t.services[1].log.includes('boom'));
    assert.equal(t.services[2].seconds, null);
    await p.nothingLeft();

    await startTrial('mixed', p.recipe({ web: p.svc('web'), worker: p.svc('mute') }, { healthTimeoutMinutes: 0.3 }));
    const silent = await p.finished();
    assert.match(silent.error, /no good answer from worker/);
    assert.deepEqual(silent.services.map((s) => s.ok), [true, false]);
    await p.nothingLeft();
  });

  test('an install that fails is told with its output, and no service was asked', async () => {
    quick();
    const p = project('noinstall');
    await startTrial('noinstall', p.recipe({ web: p.svc('web') }, { installCommand: `node -e "console.error('no-such-package');process.exit(1)"` }));
    const t = await p.finished();
    assert.match(t.error, /dependency install failed: [\s\S]*no-such-package/);
    assert.deepEqual(t.services.map((s) => s.ok), [null]);
    assert.equal(p.started(), 0);
    await p.nothingLeft();
  });

  test('cancel while installing and while starting ends the whole tree', async () => {
    thorough();
    const p = project('cancel');
    process.env.STARTED = p.startedFile;   // the install gets no environment of its own
    try {
      const recipe = p.recipe({ web: p.svc('mute') }, { healthTimeoutMinutes: 5 });
      for (const [state, more] of [['installing', { installCommand: 'node hang.cjs', passEnv: ['STARTED'] }], ['starting', {}]]) {
        const had = p.started();
        await startTrial('cancel', { ...recipe, ...more });
        await until(() => p.started() > had, state);
        assert.equal(trialOf('cancel').state, state);
        const t = await cancelTrial('cancel');
        assert.deepEqual([t.state, t.cancelled, t.ok, t.error, t.cleanupError], ['done', true, null, null, null]);
        await p.nothingLeft();
      }
      // Before anything exists.
      const starting = startTrial('cancel', recipe);
      assert.equal((await cancelTrial('cancel')).state, 'done');
      await starting;
      await p.nothingLeft();
    } finally { delete process.env.STARTED; }
    assert.equal(await cancelTrial('unknown'), null);
  });

  test('a project taken off the board halfway still ends clean', async () => {
    thorough();
    const p = project('removed');
    await startTrial('removed', p.recipe({ web: p.svc('mute') }, { healthTimeoutMinutes: 5 }));
    await until(() => p.started(), 'the service');
    removeProject('removed');
    // Its five minutes pass now, not while a slow machine still starts the service.
    const { now } = Date;
    Date.now = () => now() + 5 * 60_000;
    let t;
    try { t = await p.finished(); } finally { Date.now = now; }
    assert.equal(t.cleanupError, null);
    await p.nothingLeft();
  });

  test('nothing to try, or a place that is taken: refused, and nothing is deleted', async () => {
    quick();
    const empty = project('empty', { commit: false });
    await assert.rejects(startTrial('empty', empty.recipe({ web: empty.svc('web') })), { status: 409, code: 'trial_no_commit' });
    assert.equal(trialOf('empty'), null);
    await assert.rejects(startTrial('empty', { services: {} }), { status: 400 });

    const p = project('taken');
    mkdirSync(p.wt, { recursive: true });
    writeFileSync(path.join(p.wt, 'mine.txt'), 'x');
    await startTrial('taken', p.recipe({ web: p.svc('web') }));
    assert.match((await p.finished()).error, /already exists and no trial made it/);
    assert.equal(readFileSync(path.join(p.wt, 'mine.txt'), 'utf8'), 'x');
  });

  test('a stop command that fails keeps the folder and says so; the next trial cleans it first', async () => {
    quick();
    const p = project('stuck');
    await startTrial('stuck', p.recipe({ web: p.svc('web', { stopCommand: 'node -e "process.exit(4)"' }) }));
    const t = await p.finished();
    assert.equal(t.ok, true);
    assert.match(t.cleanupError, /exit code 4.*_prueba/s);
    assert.ok(existsSync(p.wt));
    await startTrial('stuck', p.recipe({ web: p.svc('web') }));
    const next = await p.finished();
    assert.deepEqual([next.ok, next.error, next.cleanupError], [true, null, null]);
    await p.nothingLeft();
  });

  test('a trial over its time is cut with a code; a folder that cannot be deleted does not spare its containers', async () => {
    const p = project('slow');
    const slack = trialHooks.slackMs;
    const { exec } = dockerHooks;
    const asked = [];
    dockerHooks.exec = async (_m, args) => { asked.push(args[0]); return { ok: true, stdout: '', stderr: '' }; };
    trialHooks.slackMs = 1;
    // The timer that cuts the trial fires when the test says: after the service is up.
    const { setTimeout: realTimeout } = globalThis;
    let cut = null;
    globalThis.setTimeout = (fn, ms, ...rest) => {
      if (ms !== 5 * 60_000 + 1) return realTimeout(fn, ms, ...rest);
      cut = fn;
      return realTimeout(() => {}, 0);
    };
    try {
      const stack = p.recipe({ web: p.svc('mute') }, { healthTimeoutMinutes: 5 });
      await startTrial('slow', stack);
      // A repository of its own in there is not ours to delete: `removeWorktree` refuses.
      await until(() => p.started(), 'the service');
      rmSync(path.join(p.wt, '.git'));
      git(p.wt, 'init', '-q');
      cut();
      const t = await p.finished();
      assert.deepEqual([t.ok, t.errorCode, t.errorInfo], [false, 'trial_too_long', { n: 5 }]);
      assert.match(t.cleanupError, /belongs to another repository/);
      assert.ok(asked.includes('ps'), 'docker was asked all the same');
    } finally {
      globalThis.setTimeout = realTimeout;
      trialHooks.slackMs = slack;
      dockerHooks.exec = exec;
    }
  });

  test('a board that dies during a trial: the next one stops and deletes what is left', async () => {
    thorough();
    for (const [id, more] of [['crash-start', {}], ['crash-install', { installCommand: 'node hang.cjs', passEnv: ['STARTED'] }]]) {
      const p = project(id);
      const recipe = p.recipe({ web: p.svc('web'), worker: p.svc('mute') }, { healthTimeoutMinutes: 5, ...more });
      const board = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child', id, JSON.stringify(recipe)], { stdio: 'inherit', env: { ...process.env, STARTED: p.startedFile, NODE_TEST_CONTEXT: '' } });
      await until(() => p.started() === (more.installCommand ? 1 : 2), 'the trial of the other board');
      board.kill('SIGKILL');
      await new Promise((r) => { board.once('exit', r); });
      assert.ok(life.running, 'it left something running');
      assert.ok(existsSync(p.wt));
      await recoverTrials();
      const t = trialOf(id);
      assert.deepEqual([t.state, t.ok, t.cleanupError], ['done', false, null]);
      assert.match(t.error, /board stopped/);
      assert.equal(t.errorCode, 'trial_board_stopped');
      await p.nothingLeft();
      rmSync(p.startedFile);
    }
  });
}
