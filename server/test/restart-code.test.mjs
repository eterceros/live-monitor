// «Reiniciar tablero» bringing the latest code: the check before anything is
// closed, the runner's pending restart and the forced one. git, the runners and
// systemd are all fakes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

const dataDir = tempDir('hfsmon-restart-code-');
process.env.HFSMON_DATA_DIR = dataDir;
process.env.HFSMON_NO_AUTOSTART = '1';

const { checkLatest, codeHooks, spawnCodeRestart } = await import('../src/restartcode.js');
const { createRunnerRestart, readPending, writePending, cutOf, runnerHooks } = await import('../src/restartrunner.js');

const original = { ...codeHooks };
after(() => Object.assign(codeHooks, original));

const HEAD = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);
const ok = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' });
const bad = (stderr = 'no') => ({ ok: false, code: 1, stdout: '', stderr });

function fakeGit({ branch = 'main', dirty = '', fetch = ok(), ahead = '0', busy = [] } = {}) {
  codeHooks.inUse = () => busy;
  codeHooks.git = async (args) => {
    if (args[0] === 'rev-parse') return ok(args[1] === '--abbrev-ref' ? branch : args[1] === 'HEAD' ? HEAD : TARGET);
    if (args[0] === 'status') return ok(dirty);
    if (args[0] === 'fetch') return fetch;
    if (args[0] === 'rev-list') return ok(ahead);
    if (args[0] === 'merge-base') return bad();
    throw new Error(args.join(' '));
  };
}

test('the check says why the code cannot be brought', async () => {
  const code = async (opts) => { fakeGit(opts); return (await checkLatest({ root: dataDir })).code; };
  assert.equal(await code({ branch: 'other' }), 'wrong_branch');
  assert.equal(await code({ dirty: ' M server/src/x.js' }), 'dirty');
  assert.equal(await code({ fetch: bad('could not resolve host') }), 'offline');
  assert.equal(await code({ ahead: '2' }), 'unpushed');
  assert.equal(await code({ busy: ['a session'] }), 'in_use');
  writeFileSync(path.join(dataDir, '.hfs-monitor.upgrading'), JSON.stringify({ pid: process.pid }));
  assert.equal(await code({}), 'locked');
  writeFileSync(path.join(dataDir, '.hfs-monitor.upgrading'), '{}');
  fakeGit();
  assert.deepEqual(await checkLatest({ root: dataDir }), { ok: true, head: HEAD, target: TARGET });
});

const linuxOnly = { skip: process.platform === 'win32' && 'the hand-over is Linux only; Windows uses restart.ps1' };

test('the Linux hand-over starts upgrade-local --restart with its safety net', linuxOnly, async () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const calls = [];
  await spawnCodeRestart({ root, unit: 'b.service', port: 7420, dataDir: '/d', jobId: 'u-abc', start: async (...a) => calls.push(a) });
  assert.equal(calls[0][0], 'hfsmon-restart-code-u-abc');
  assert.match(calls[0][1], /ExecStopPost='.*--ensure-started --unit b\.service/);
  assert.match(calls[0][1], /upgrade-local\.mjs --restart --job u-abc --unit b\.service --port 7420/);
});

const info = (commit, hosting = { claude: [], daemons: [], exec: [] }) => ({ commit, hosting, unit: 'r.service' });
const session = { claude: [{ pid: 1, cwd: '/wt/issue-1' }], daemons: [], exec: [] };

function world(first, extra = {}) {
  const w = { info: first, shell: [], now: 0 };
  const m = {
    name: 'box', path: path.posix,
    info: async () => w.info,
    exec: async (_f, [, script]) => {
      w.shell.push(script);
      if (script.startsWith('git rev-parse')) return ok(HEAD);
      if (script.startsWith('git merge-base')) return bad();
      return ok();
    },
  };
  Object.assign(codeHooks, { git: async () => bad() });
  w.restart = createRunnerRestart({
    ...runnerHooks,
    runners: async () => [{ m, shared: false }],
    locate: async () => '/srv/monitor',
    reasons: () => [],
    upgrading: () => false,
    loginBusy: () => false,
    now: () => w.now,
    ...extra,
  });
  writePending({ target: TARGET, from: HEAD });
  return w;
}
const restarts = (w) => w.shell.filter((s) => /systemctl --user restart r\.service|restart-if-idle\.mjs' --unit r\.service/.test(s)).length;

test('an idle runner is pulled and restarted; done once it runs the target', async () => {
  const w = world(info(HEAD));
  await w.restart.check();
  assert.ok(w.shell.some((s) => s.includes(`git merge --quiet --ff-only ${TARGET}`)));
  assert.equal(restarts(w), 1);
  assert.equal(w.restart.list()[0].status, 'restarting');
  w.info = info(TARGET);
  await w.restart.check();
  assert.deepEqual(w.restart.list(), []);
  assert.equal(readPending(), null);
});

test('a busy runner is left alone and lists the cut; forcing needs what was seen', async () => {
  const w = world(info(HEAD, session));
  await w.restart.check();
  const [s] = w.restart.list();
  assert.equal(s.status, 'busy');
  assert.deepEqual(s.cut, [{ kind: 'session', what: 'issue-1' }]);
  assert.deepEqual(w.shell, [], 'nothing touched while busy');
  assert.equal((await w.restart.force('box', 'c99')).changed, true);
  assert.equal(restarts(w), 0);
  assert.equal((await w.restart.force('box', s.signature)).status, 'restarting');
  assert.equal(restarts(w), 1);
});

test('a runner that hosts nothing is not idle while the board has a task on it', () => {
  const info = { hosting: { claude: [], daemons: [], exec: [] } };
  assert.equal(cutOf(info, []).idle, true);
  assert.equal(cutOf(info, [{ issue: 7, text: 'a pipeline between calls' }]).idle, false);
});

test('a runner that does not say what it hosts is never idle', () => {
  assert.deepEqual(cutOf({}), { idle: false, cut: null, signature: 'unknown' });
});

test('a runner checkout with a local board is never pulled from here: that board is asked once, and waited for', async () => {
  const board = { port: 7420, unit: 'live-monitor-board.service', root: '/srv/monitor' };
  const asked = [];
  const w = world({ ...info(HEAD), board }, {
    askBoard: async (_m, port) => { asked.push(port); return { outcome: 'asked', detail: 'u-1' }; },
    boardWaitMs: 60_000,
  });
  await w.restart.check();
  await w.restart.check();
  assert.ok(!w.shell.some((s) => s.includes('git merge --quiet') || s.includes('npm ci')), w.shell.join('\n'));
  assert.equal(restarts(w), 0);
  assert.deepEqual(asked, [7420], 'asked once, not on every sweep');
  assert.equal(w.restart.list()[0].status, 'error');
  assert.equal(w.restart.list()[0].retry, true);
  assert.match(w.restart.list()[0].error, /waiting for the dev-worker1 board/);
  // It never does: after the wait it is said, and the sweeps stop asking.
  w.now = 61_000;
  await w.restart.check();
  assert.equal(w.restart.list()[0].retry, undefined);
  assert.match(w.restart.list()[0].error, /did not update in 1 min: update it by hand/);
  assert.deepEqual(asked, [7420]);
  await w.restart.dismiss();
});

test('a local board that did not answer is asked again on the next sweep, within the same wait', async () => {
  const board = { port: 7420, unit: 'live-monitor-board.service', root: '/srv/monitor' };
  const tries = [];
  const w = world({ ...info(HEAD), board }, {
    askBoard: async () => { tries.push(w.now); return tries.length < 3 ? { outcome: 'unreachable', detail: 'no answer' } : { outcome: 'asked', detail: 'u-1' }; },
    boardWaitMs: 60_000,
  });
  await w.restart.check();
  assert.equal(w.restart.list()[0].retry, true, 'a board that is restarting is waited for');
  w.now = 5_000;
  await w.restart.check();
  w.now = 10_000;
  await w.restart.check();
  assert.equal(tries.length, 3, 'asked again until it answered');
  w.now = 12_000;
  await w.restart.check();
  assert.equal(tries.length, 3, 'once asked, not asked again');
  // The wait counts from the first try, not from the one that was taken.
  w.now = 61_000;
  await w.restart.check();
  assert.equal(w.restart.list()[0].retry, undefined);
  assert.match(w.restart.list()[0].error, /did not update in 1 min/);
  await w.restart.dismiss();
});

test('a local board that refuses, or cannot be asked, is reported by hand without retrying', async () => {
  const board = { port: 7420, unit: 'live-monitor-board.service', root: '/srv/monitor' };
  const w = world({ ...info(HEAD), board }, { askBoard: async () => ({ outcome: 'refused', detail: 'tracked files are modified' }) });
  await w.restart.check();
  const [s] = w.restart.list();
  assert.equal(s.status, 'error');
  assert.equal(s.retry, undefined);
  assert.match(s.error, /tracked files are modified.*by hand/);
  await w.restart.dismiss();
});

test('a restart the updater scheduled is given time before the board acts', async () => {
  const w = world(info(HEAD));
  writePending({ target: TARGET, holdUntil: 1000 });
  await w.restart.check();
  assert.equal(w.restart.list()[0].status, 'restarting');
  assert.deepEqual(w.shell, []);
  // It did not happen (the runner was found busy): the record is still there.
  w.now = 2000;
  w.info = info(HEAD, session);
  await w.restart.check();
  assert.equal(w.restart.list()[0].status, 'busy');
  await w.restart.dismiss();
});

test('a runner is not touched while the restart is not judged', async () => {
  const w = world(info(HEAD));
  writePending({ target: TARGET, awaits: true });
  await w.restart.check();
  assert.equal(await w.restart.force('box', 'x'), null);
  assert.deepEqual(w.shell, []);
  assert.equal(readPending().awaits, true);
  await w.restart.dismiss();
});
