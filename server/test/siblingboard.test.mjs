// The msi board driving a local board that shares a runner's checkout: its API
// reached with `curl` through the runner. No runner, no curl, no systemd here:
// `m.exec` is a script of answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { askBoardToUpdate, boardBusy, driveBoard, validBoard } from '../src/siblingboard.js';
import { hostedReport, restartIfIdle } from '../src/siblingrunner.js';
import { tempDir } from './teardown.mjs';

function fakeMachine(answers) {
  const calls = [];
  return {
    calls,
    async exec(file, args, opts) {
      const route = args.at(-1).replace(/^http:\/\/127\.0\.0\.1:\d+/, '');
      const method = args[args.indexOf('-X') + 1];
      calls.push({ file, method, route, cwd: opts.cwd });
      const next = answers(method, route);
      if (!next) return { ok: false, stdout: '' };
      return { ok: true, stdout: `${JSON.stringify(next[1])}\n${next[0]}` };
    },
  };
}
const opts = (over = {}) => ({ target: '0.3.9', force: false, pollMs: 1, waitMs: 20, jobMs: 2000, log: () => {}, ...over });
const job = (state, over = {}) => ({ id: 'u-1', state, ...over });

/** POST answers `first`; each later GET takes the next state. */
function scripted(first, gets = []) {
  return fakeMachine((method, route) => {
    if (method === 'POST' && route === '/api/upgrade') return first;
    if (method === 'POST') return [202, { job: job('running') }];
    const next = gets.length > 1 ? gets.shift() : gets[0];
    return next ? [200, { job: next }] : null;
  });
}

test('validBoard takes only a port and the folder that was asked for', () => {
  assert.equal(validBoard(null), null);
  assert.equal(validBoard({ port: '7420', root: '/a' }), null);
  assert.equal(validBoard({ port: 7420, root: '/a' }, '/b'), null);
  assert.deepEqual(validBoard({ port: 7420, root: '/a', unit: 'x; rm' }, '/a'), { port: 7420, unit: null, root: '/a' });
});

test('driveBoard: the job runs to done; while the board is stopped nothing answers', async () => {
  let looks = 0;
  const m = fakeMachine((method) => {
    if (method === 'POST') return [202, { job: job('running') }];
    looks += 1;
    return looks < 3 ? null : [200, { job: job('done', { runnerRestart: { status: 'scheduled' } }) }];
  });
  const r = await driveBoard(m, 7420, opts());
  assert.equal(r.outcome, 'done');
  assert.equal(r.job.runnerRestart.status, 'scheduled');
  assert.ok(m.calls.every((c) => c.file === 'curl' && c.cwd === '/'), 'never from inside the checkout');
});

test('driveBoard: a busy board is left queued, and «now» only for the work the person saw', async () => {
  const quiet = scripted([202, { job: job('waiting') }], [job('waiting')]);
  assert.equal((await driveBoard(quiet, 7420, opts())).outcome, 'queued');
  assert.equal(quiet.calls.some((c) => c.route === '/api/upgrade/now'), false);
  const busy = (texts) => {
    let now = 'waiting';
    const m = fakeMachine((method, route) => {
      if (route === '/api/upgrade/now') { now = 'done'; return [202, {}]; }
      if (method === 'POST') return [202, { job: job('waiting') }];
      return [200, { job: job(now), idle: { reasons: texts.map((text) => ({ text })) } }];
    });
    return { m, forced: () => m.calls.filter((c) => c.route === '/api/upgrade/now').length };
  };
  const same = busy(['a chat']);
  assert.equal((await driveBoard(same.m, 7420, opts({ seen: ['a chat'] }))).outcome, 'done');
  assert.equal(same.forced(), 1);
  const newer = busy(['a chat', 'a task started since']);
  assert.equal((await driveBoard(newer.m, 7420, opts({ seen: ['a chat'] }))).outcome, 'queued');
  assert.equal(newer.forced(), 0);
});

test('driveBoard: nothing to update, refusals, an unfinished job of its own, failure', async () => {
  const run = async (first, gets) => driveBoard(scripted(first, gets), 7420, opts());
  assert.equal((await run([400, { error: 'nothing to update' }])).outcome, 'current');
  const refused = await run([409, { error: 'tracked files are modified' }]);
  assert.deepEqual([refused.outcome, refused.detail], ['refused', 'tracked files are modified']);
  assert.equal((await run(null)).outcome, 'refused');
  assert.equal((await run([409, { error: 'unfinished', job: job('laptop') }], [job('done')])).outcome, 'done');
  const failed = await run([202, { job: job('running') }], [job('failed', { error: 'npm ci exited 1' })]);
  assert.deepEqual([failed.outcome, failed.detail], ['failed', 'npm ci exited 1']);
});

test('boardBusy lists the board\'s reasons, or null when it does not answer', async () => {
  const m = fakeMachine(() => [200, { idle: { reasons: [{ text: 'a chat' }] } }]);
  assert.deepEqual(await boardBusy(m, 7420), ['a chat']);
  assert.equal(await boardBusy(fakeMachine(() => null), 7420), null);
});

test('hostedReport believes the runner\'s own file only for its own pid', () => {
  const dir = tempDir('hfsmon-hosted-');
  const hosting = { claude: [{ pid: 5, cwd: '/w' }], daemons: [], exec: [] };
  writeFileSync(path.join(dir, 'runner-hosting.json'), JSON.stringify({ pid: 77, hosting }));
  assert.deepEqual(hostedReport({ pid: 77, unit: 'r.service' }, { dataDir: dir }), { items: [{ kind: 'claude', what: '/w' }] });
  assert.equal(hostedReport({ pid: 78, unit: 'r.service' }, { dataDir: dir, procRoot: dir }), null, 'no such process: unknown');
});

test('restartIfIdle: a session started since keeps the runner; a short command is waited for, a long one keeps it', async () => {
  const dir = tempDir('hfsmon-guard-');
  const calls = [];
  const run = async (file, args) => { calls.push(args.join(' ')); return { code: 0, stdout: '77' }; };
  const put = (hosting) => writeFileSync(path.join(dir, 'runner-hosting.json'), JSON.stringify({ pid: 77, hosting }));
  put({ claude: [{ pid: 5, cwd: '/w' }], daemons: [], exec: [] });
  assert.equal(await restartIfIdle({ unit: 'r.service', dataDir: dir, run }), 'busy');
  assert.ok(!calls.some((c) => c.includes('restart')));
  // A command that never ends within the wait keeps the runner.
  put({ claude: [], daemons: [], exec: [{ cwd: '/w' }] });
  assert.equal(await restartIfIdle({ unit: 'r.service', dataDir: dir, run, execWaitMs: 30, sleep: async () => { await new Promise((r) => { setTimeout(r, 10); }); } }), 'busy');
  assert.ok(!calls.some((c) => c.includes('restart')));
  // One that ends while it waits does not.
  let looks = 0;
  const sleep = async () => { looks += 1; if (looks === 2) put({ claude: [], daemons: [], exec: [] }); };
  assert.equal(await restartIfIdle({ unit: 'r.service', dataDir: dir, run, execWaitMs: 60_000, sleep }), 'restarted');
  assert.ok(looks >= 2);
  assert.ok(calls.includes('--user restart r.service'));
});

test('askBoardToUpdate: a board that does not answer, or is restarting, is asked again; a real refusal is not', async () => {
  const get = [200, { sdk: { current: '0.3.9', behind: false }, git: {} }];
  // Nothing answers at all.
  assert.equal((await askBoardToUpdate(fakeMachine(() => null), 7420)).outcome, 'unreachable');
  // It answers the state, then drops the POST.
  assert.equal((await askBoardToUpdate(fakeMachine((method) => (method === 'GET' ? get : null)), 7420)).outcome, 'unreachable');
  // Its restart is under way.
  const restarting = fakeMachine((method) => (method === 'GET' ? get : [409, { code: 'restart_active', error: 'A board restart is under way' }]));
  assert.equal((await askBoardToUpdate(restarting, 7420)).outcome, 'unreachable');
  // A refusal for a reason that will not go away stays one.
  const refuses = fakeMachine((method) => (method === 'GET' ? get : [409, { error: 'tracked files are modified' }]));
  assert.equal((await askBoardToUpdate(refuses, 7420)).outcome, 'refused');
});

test('restartIfIdle: the wait for a short command runs on an injected clock, not on real time', async () => {
  const dir = tempDir('hfsmon-guard-');
  writeFileSync(path.join(dir, 'runner-hosting.json'), JSON.stringify({ pid: 77, hosting: { claude: [], daemons: [], exec: [{ cwd: '/w' }] } }));
  const run = async () => ({ code: 0, stdout: '77' });
  let clock = 0;
  const t0 = Date.now();
  const out = await restartIfIdle({ unit: 'r.service', dataDir: dir, run, execWaitMs: 15_000, now: () => clock, sleep: async (ms) => { clock += ms; } });
  assert.equal(out, 'busy');
  assert.ok(Date.now() - t0 < 2000, 'no real waiting');
  assert.ok(clock >= 15_000);
});
