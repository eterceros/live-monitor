import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { WebSocket } from 'ws';

import { _throttled, setProcessCaps, getProcessCaps, _processSlots } from '../src/exec.js';
import { createRunner } from '../src/runner/app.js';
import { tempDir } from './teardown.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { setTimeout: later } = globalThis;   // the real one, also while a test mocks the timers
/** What `promise` gives; one that never settles is a failure, not a file that hangs. */
const settled = (what, promise) => {
  let timer;
  const never = new Promise((_, reject) => { timer = later(() => reject(new Error(`never happened: ${what}`)), 20_000); });
  return Promise.race([promise, never]).finally(() => clearTimeout(timer));
};
const TOKEN = 'tok-caps';

function counter(ms = 30) {
  const c = { now: 0, max: 0 };
  c.fn = async () => { c.now++; c.max = Math.max(c.max, c.now); await sleep(ms); c.now--; };
  return c;
}

test('caps of Infinity or 0 never queue or take a slot', async (t) => {
  for (const unlimited of [Infinity, 0]) {
    const prev = setProcessCaps({ gh: unlimited, ghPerRepo: unlimited, git: unlimited });
    t.after(() => setProcessCaps(prev));
    assert.equal(getProcessCaps().git, Infinity);
    const git = counter(); const gh = counter();
    const all = Promise.all([
      ...Array.from({ length: 9 }, () => _throttled('git', ['status'], '/x', git.fn)),
      ...Array.from({ length: 9 }, () => _throttled('gh', ['pr', 'list', '-R', 'o/r'], undefined, gh.fn)),
    ]);
    await sleep(10);
    assert.deepEqual(_processSlots(), { gh: 0, git: 0 });
    await all;
    assert.equal(git.max, 9);
    assert.equal(gh.max, 9);
    setProcessCaps(prev);
  }
});

test('the board default still caps at 8 and restoring works', async () => {
  const prev = setProcessCaps({ gh: Infinity, ghPerRepo: Infinity, git: Infinity });
  setProcessCaps(prev);
  assert.deepEqual(getProcessCaps(), prev);
  const caps = getProcessCaps();
  assert.equal(caps.git, 8);
  const git = counter();
  await Promise.all(Array.from({ length: 12 }, () => _throttled('git', ['status'], '/x', git.fn)));
  assert.equal(git.max, 8);
});

async function startRunner(opts = {}) {
  const root = tempDir('hfsmon-runner-caps-');
  const runner = createRunner({
    token: TOKEN, repoPath: path.join(root, 'repo'), worktreeRoot: path.join(root, 'wt'),
    attachmentsDir: path.join(root, 'att'), monitorDir: root, ...opts,
  });
  const addr = await runner.listen(0, '127.0.0.1');
  return { runner, port: addr.port };
}
const getInfo = async (port) => {
  const r = await fetch(`http://127.0.0.1:${port}/info`, { headers: { 'x-hfsmon-token': TOKEN } });
  return r.json();
};

test('/info answers within its bound while git is saturated, and keeps its shape', async (t) => {
  const { runner, port } = await startRunner({ infoBoundMs: 300 });
  try {
    const ok = await getInfo(port);
    for (const k of ['pid', 'commit', 'diskCommit', 'monitorDir', 'node', 'platform', 'claude', 'home', 'repoPath', 'worktreeRoot', 'uid']) {
      assert.ok(k in ok, `missing ${k}`);
    }
    assert.equal(ok.pid, process.pid);
    // git that never comes back
    const real = runner.machine.exec.bind(runner.machine);
    const asked = new Promise((resolve) => {
      runner.machine.exec = (file, ...rest) => (file === 'git' ? new Promise(resolve) : real(file, ...rest));
    });
    // The bound passes when the test says so: 300 ms are enough for the answer, and it needs them all.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let answered = false;
    const answer = getInfo(port).finally(() => { answered = true; });
    answer.catch(() => {});   // the test may fail before it looks
    await settled('/info asking git', asked);
    t.mock.timers.tick(299);
    await new Promise((r) => { later(r, 50); });
    assert.equal(answered, false, 'it still waits for git');
    t.mock.timers.tick(1);
    const slow = await settled('an answer without git', answer);
    assert.equal(slow.degraded, true);
    assert.equal(slow.diskCommit, null);
    assert.equal(slow.pid, process.pid);
    assert.equal(slow.node, process.version);
  } finally { await runner.close(); }
});

test('close() finishes with an open ws client and an idle keep-alive connection, without waiting for either', async () => {
  const { runner, port } = await startRunner();
  const agent = new http.Agent({ keepAlive: true });
  await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/info', agent, headers: { 'x-hfsmon-token': TOKEN } }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
  });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/daemon?token=${TOKEN}`);
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  const closed = new Promise((r) => ws.on('close', r));
  // Neither peer ever hangs up by itself: a close that waited for one would not end.
  try {
    await settled('the end of close()', runner.close());
    await settled('the close of the client', closed);
  } finally {
    ws.terminate();
    agent.destroy();
  }
});
