import './isolate.mjs';
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

/**
 * The whole path of issue #133 through the real poll cycle: a stack whose
 * services stop answering becomes `error`, is asked again on the next cycle,
 * and goes back to `running` once they answer. And the tasks that must not be
 * asked (finished, unassigned, stopped on purpose, a failed start) are not.
 * Only the steps that talk to GitHub or git are replaced; `listTasks`,
 * `settledDone` and `refreshStackHealth` are the real ones.
 */
let poller; let store;
before(async () => {
  poller = await import('../src/poller.js');
  ({ store } = await import('../src/store.js'));
});
afterEach(() => poller.setPollTestHooks());

const noop = async () => {};
const listen = (handler) => new Promise((resolve) => {
  const srv = createServer(handler);
  srv.listen(0, '127.0.0.1', () => resolve(srv));
});
const counter = () => {
  const c = { hits: 0 };
  c.srv = listen((_req, res) => { c.hits += 1; res.statusCode = 200; res.end('{}'); });
  return c;
};
const probed = counter();
const untouched = counter();
let deadPort;
before(async () => {
  probed.srv = await probed.srv;
  untouched.srv = await untouched.srv;
  const gone = await listen(() => {});
  deadPort = gone.address().port;
  await new Promise((r) => gone.close(r));
});
after(async () => {
  for (const c of [probed, untouched]) { c.srv.closeAllConnections?.(); await new Promise((r) => c.srv.close(r)); }
  store.flush();
});

const svc = (port) => ({ label: 'HFS', port, host: '127.0.0.1', url: `http://127.0.0.1:${port}`, localUrl: `http://127.0.0.1:${port}`, healthy: true });
const stack = (port, extra = {}) => ({ status: 'running', error: null, host: '127.0.0.1', services: { hfs: svc(port), hts: svc(port) }, ...extra });
let n = 900;
const taskWith = (stk, extra = {}) => {
  n += 1;
  const t = store.addTask({ number: n, title: `t${n}`, labels: [], url: 'x', closed: false }, 'hfs');
  t.stack = stk;
  Object.assign(t, extra);
  return t;
};
const point = (stk, port) => {
  for (const s of Object.values(stk.services)) Object.assign(s, svc(port));
};

const steps = {
  pollProject: noop,
  sweepClosedIssues: async () => ({ flipped: 0, settled: 0 }),
  listAllBranches: noop,
  refreshClassification: noop,
  refreshBranchStatus: noop,
  checkChangeRequests: async () => 0,
  prefetchChecks: async () => new Map(),
  applyChecksForTask: noop,
  refreshChecks: noop,
  tick: () => {},
  evaluateQuota: () => {},
};
const cycle = () => {
  poller.setPollTestHooks({ steps, runCycle: (_d, token) => poller.runCycle([{ id: 'hfs' }], token) });
  return poller.startPoll().promise;
};

test('a stack marked error by a failed check is asked on every cycle and returns to running on its own', async () => {
  const t = taskWith(stack(deadPort));
  await cycle();
  assert.equal(t.stack.status, 'error');
  assert.equal(t.stack.lost, true);
  await cycle();
  assert.equal(t.stack.status, 'error', 'still down: stays in error');
  point(t.stack, probed.srv.address().port);
  const before = probed.hits;
  await cycle();
  assert.ok(probed.hits > before, 'the cycle asked it');
  assert.equal(t.stack.status, 'running');
  assert.equal(t.stack.lost, undefined);
  assert.equal(t.stack.error, null);
  assert.ok(t.log.some((l) => /answer again: taken back as running/.test(l.line)));
});

test('tasks that must not be asked are not: finished, unassigned, stopped on purpose, a failed start, no stack', async () => {
  const port = untouched.srv.address().port;
  const lostError = () => stack(port, { status: 'error', error: 'the task servers stopped responding', lost: true });
  const kept = [
    taskWith(lostError(), { state: 'done', issueClosed: true, classified: true }), // finished for good
    taskWith(lostError(), { unassigned: true }), // expelled from the board
    taskWith(stack(port, { status: 'error', error: 'the build failed' })), // failed start: no mark
    taskWith(stack(port, { status: 'error', error: 'could not stop everything', stopFailed: true })), // stop that failed
    taskWith(stack(port, { status: 'stopping' })), // being stopped
    taskWith(stack(port, { status: 'starting' })), // being started
    taskWith(null), // stopped: no stack at all
  ];
  const snapshot = kept.map((t) => JSON.stringify(t.stack));
  await cycle();
  assert.equal(untouched.hits, 0, 'nothing was asked');
  assert.deepEqual(kept.map((t) => JSON.stringify(t.stack)), snapshot, 'and nothing changed');
});
