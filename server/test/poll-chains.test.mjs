import './isolate.mjs';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';

let poller;
before(async () => { poller = await import('../src/poller.js'); });
afterEach(() => poller.setPollTestHooks());

const projects = (...ids) => ids.map((id) => ({ id }));
const noop = async () => {};
const T = (project, issue) => ({ project, issue });
const turn = () => new Promise((r) => { setImmediate(r); });

/** Only a product that never does what a test waits for gets here; it is not part of any ordering. */
const NEVER_MS = 20_000;
/** For `hold`: until nothing else moves, i.e. everything able to start without this step has. */
const QUIET = Symbol('quiet');

/**
 * A timeline: every step logs `start:`/`end:` entries in the order they happen.
 *
 * No step lasts a time. It takes one turn of the event loop unless `hold` names it
 * (`'classify:a#1'`, or `'*'` for all): then it ends after the listed log entries
 * have appeared, in turn, `QUIET` being the end of all other activity. So «A does
 * not wait for B» is B held until A happens, and «A waits for B» is B held until
 * `QUIET`, by when a product that does not wait has started A.
 */
function harness({ taskList, hold = {} }) {
  const log = [];
  const missing = [];
  const waiters = new Set();
  const mark = (entry) => {
    log.push(entry);
    for (const w of waiters) if (w.entry === entry) w.done();
  };
  /** Position of an entry; one that never happened is a failure, not a -1 that sorts first. */
  const at = (name) => {
    const i = log.indexOf(name);
    assert.ok(i >= 0, `«${name}» never happened; log: ${log.join(' ')}`);
    return i;
  };
  const reached = (entry, who = 'the test') => new Promise((resolve, reject) => {
    if (log.includes(entry)) { resolve(); return; }
    const w = { entry };
    const timer = setTimeout(() => {
      waiters.delete(w);
      const e = new Error(`${who} waited for «${entry}», which never happened; log: ${log.join(' ')}`);
      missing.push(e);
      reject(e);
    }, NEVER_MS);
    w.done = () => { clearTimeout(timer); waiters.delete(w); resolve(); };
    waiters.add(w);
  });
  /** Unheld steps end in one turn, so a few turns without a new entry mean that nothing is moving. */
  const quiet = async () => {
    for (let seen = log.length, still = 0; still < 5; still++) {
      await turn();
      if (log.length !== seen) { seen = log.length; still = -1; }
    }
  };
  const step = async (name, result) => {
    mark(`start:${name}`);
    await turn();
    for (const until of [hold[name] ?? hold['*'] ?? []].flat()) {
      // A wait that fails is kept in `missing` and lets go, so the cycle ends and `run` reports it.
      if (missing.length) break;
      if (until === QUIET) await quiet(); else await reached(until, `«${name}» was held and`).catch(noop);
    }
    mark(`end:${name}`);
    return result;
  };
  const wrap = (name, result) => (task) => step(`${name}:${task.project}#${task.issue}`, result);
  const steps = {
    pollProject: (p) => step(`listing:${p.id}`),
    sweepClosedIssues: (p) => step(`sweep:${p.id}`, { flipped: 0, settled: 0 }),
    listAllBranches: ({ project }) => step(`fetch:${project}`),
    refreshClassification: wrap('classify'),
    refreshBranchStatus: wrap('branches'),
    refreshStackHealth: noop,
    checkChangeRequests: wrap('crs', 0),
    prefetchChecks: (id) => step(`prefetch:${id}`, new Map()),
    applyChecksForTask: wrap('apply'),
    refreshChecks: noop,
    tick: () => { mark('tick'); },
    evaluateQuota: () => { mark('quota'); },
    listTasks: (set) => taskList.filter((t) => set.has(t.project)),
  };
  return { log, steps, at, mark, reached, missing };
}

function run(due, h, hooks = {}) {
  poller.setPollTestHooks({ steps: h.steps, runCycle: (_d, token) => poller.runCycle(due, token), ...hooks });
  const promise = poller.startPoll().promise.then((res) => {
    if (h.missing.length) throw h.missing[0];
    return res;
  });
  promise.catch(noop);   // a test may fail before it awaits this
  return promise;
}

test('classify never starts before its own project sweep ends; fetch starts at t=0 before any listing ends', async () => {
  const h = harness({
    taskList: [T('a', 1), T('b', 2)],
    hold: {
      'listing:a': ['start:fetch:a', 'start:fetch:b', 'start:prefetch:a'],
      // Project b's fetch is long done when its sweep ends, project a's outlasts its sweep.
      'sweep:a': QUIET,
      'sweep:b': ['end:fetch:b', QUIET],
      'fetch:a': ['end:sweep:a', QUIET],
    },
  });
  await run(projects('a', 'b'), h);
  assert.ok(h.at('start:fetch:a') < h.at('end:listing:a'));
  assert.ok(h.at('start:fetch:b') < h.at('end:listing:a'));
  assert.ok(h.at('start:prefetch:a') < h.at('end:listing:a'));
  assert.ok(h.at('end:sweep:a') < h.at('start:classify:a#1'));
  assert.ok(h.at('end:sweep:b') < h.at('start:classify:b#2'));
  assert.ok(h.at('end:fetch:a') < h.at('start:classify:a#1'));
  assert.ok(h.at('end:sweep:a') < h.at('start:branches:a#1'));
});

test('two projects overlap in time: a slow project does not hold the other', async () => {
  const h = harness({
    taskList: [T('slow', 1), T('fast', 2)],
    hold: { 'listing:slow': ['end:crs:fast#2', 'end:apply:fast#2'] },
  });
  await run(projects('slow', 'fast'), h);
  assert.ok(h.at('end:crs:fast#2') < h.at('end:listing:slow'), 'fast project finished everything before slow listing ended');
});

test('classify and branches of one task run concurrently', async () => {
  const h = harness({
    taskList: [T('a', 1)],
    hold: { 'classify:a#1': 'start:branches:a#1', 'branches:a#1': 'start:classify:a#1' },
  });
  await run(projects('a'), h);
  assert.ok(h.at('start:branches:a#1') < h.at('end:classify:a#1'));
  assert.ok(h.at('start:classify:a#1') < h.at('end:branches:a#1'));
});

test('applyChecks waits for classify AND branches of the same task; crs waits only for classify', async () => {
  for (const [slow, hold] of [
    ['classify', { 'classify:a#1': ['end:branches:a#1', QUIET] }],
    ['branches', { 'branches:a#1': ['start:crs:a#1', QUIET] }],
  ]) {
    const h = harness({ taskList: [T('a', 1)], hold });
    await run(projects('a'), h);
    assert.ok(h.at('start:apply:a#1') > h.at('end:classify:a#1'));
    assert.ok(h.at('start:apply:a#1') > h.at('end:branches:a#1'));
    assert.ok(h.at('start:crs:a#1') > h.at('end:classify:a#1'));
    if (slow === 'branches') assert.ok(h.at('start:crs:a#1') < h.at('end:branches:a#1'), 'crs does not wait for branches');
  }
});

test('early tick after all classify of all projects; final tick after everything; then quota', async () => {
  const h = harness({
    taskList: [T('a', 1), T('b', 2)],
    hold: { 'classify:b#2': QUIET, 'crs:a#1': ['tick', QUIET], 'apply:b#2': ['tick', 'end:crs:a#1', QUIET] },
  });
  await run(projects('a', 'b'), h);
  const ticks = h.log.map((e, i) => (e === 'tick' ? i : -1)).filter((i) => i >= 0);
  assert.equal(ticks.length, 2);
  const lastClassify = Math.max(h.at('end:classify:a#1'), h.at('end:classify:b#2'));
  assert.ok(ticks[0] > lastClassify);
  assert.ok(ticks[0] < h.at('end:crs:a#1'), 'early tick does not wait for crs');
  assert.ok(ticks[1] > h.at('end:crs:a#1') && ticks[1] > h.at('end:apply:b#2'));
  assert.equal(h.log.at(-1), 'quota');
});

test('a failing project listing does not hold the early tick', async () => {
  const h = harness({ taskList: [T('a', 1), T('b', 2)] });
  h.steps.pollProject = async (p) => { if (p.id === 'b') throw new Error('gh down'); };
  const res = await run(projects('a', 'b'), h);
  assert.match(res.error, /gh down/);
  assert.equal(h.log.filter((e) => e === 'tick').length, 2);
});

test('cancel mid-chain stops further phases and tasks; ends cancelled with only the final tick', async () => {
  const taskList = Array.from({ length: 30 }, (_, i) => T('a', i + 1));
  // Some tasks are through and the sixth is being classified when the cancel arrives.
  const h = harness({ taskList, hold: { 'classify:a#6': ['cancel', QUIET] } });
  const promise = run(projects('a'), h);
  await h.reached('start:classify:a#6');
  poller.cancelPoll();
  h.mark('cancel');
  const res = await promise;
  assert.equal(res.error, 'cancelled');
  const starts = h.log.filter((e) => e.startsWith('start:classify')).length;
  assert.ok(starts >= 1 && starts < 30, `started ${starts}`);
  assert.equal(starts, h.log.filter((e) => e.startsWith('end:classify')).length);
  assert.deepEqual(h.log.slice(h.at('cancel')).filter((e) => e.startsWith('start:')), [], 'nothing starts after the cancel');
  assert.equal(h.log.filter((e) => e === 'tick').length, 1);
  const st = poller.pollStatus();
  assert.deepEqual([st.running, st.cancelling, st.last.error], [false, false, 'cancelled']);
});

test('cancel during listing: sweep and tasks never start', async () => {
  const h = harness({ taskList: [T('a', 1)], hold: { 'listing:a': 'cancel' } });
  const promise = run(projects('a'), h);
  await h.reached('start:listing:a');
  poller.cancelPoll();
  h.mark('cancel');
  await promise;
  assert.ok(!h.log.some((e) => e.startsWith('start:sweep') || e.startsWith('start:classify')));
});

test('phase counters: totals grow as work is discovered, step is the lowest unfinished started phase', async () => {
  const h = harness({ taskList: [T('a', 1), T('a', 2), T('a', 3)], hold: { 'listing:a': 'start:fetch:b', 'listing:b': 'start:fetch:b' } });
  const seen = [];
  const on = (s) => seen.push(JSON.parse(JSON.stringify(s)));
  poller.pollEvents.on('poll', on);
  await run(projects('a', 'b'), h, { throttleMs: 0 });
  poller.pollEvents.off('poll', on);
  const early = seen.find((s) => s.running && s.phases.fetch.total === 2);
  assert.ok(early, 'fetch totals are known at t=0');
  assert.equal(early.phases.classify.total, 0, 'classify total not known before listing');
  assert.equal(early.step, 'listing');
  const last = seen.filter((s) => s.running).at(-1);
  assert.equal(last.phases.classify.total, 3);
  for (const k of ['listing', 'sweep', 'fetch', 'checks']) assert.deepEqual(last.phases[k], { done: 2, total: 2 });
  assert.equal(last.done, last.total);
  let prev = 0;
  for (const s of seen.filter((x) => x.running)) {
    assert.equal(s.total, Object.values(s.phases).reduce((a, p) => a + p.total, 0));
    assert.ok(s.total >= prev);
    prev = s.total;
  }
});

test('caps: 6 task steps overall, 4 tasks per project, 3 fetches', async () => {
  const taskList = ['a', 'b', 'c', 'd'].flatMap((p) => Array.from({ length: 12 }, (_, i) => T(p, i + 1)));
  // Every step ends only when no other can start, so each cap is filled before a slot is given back.
  const h = harness({ taskList, hold: { '*': QUIET } });
  await run(projects('a', 'b', 'c', 'd'), h);

  const TASK_STEPS = ['classify', 'branches', 'crs', 'apply'];
  const inFlight = { steps: 0, fetch: 0 };
  const max = { steps: 0, fetch: 0, tasksOfProject: 0 };
  // Tasks of one project in flight = tasks whose classify started and whose apply has not ended.
  const inTask = {};
  for (const entry of h.log) {
    const [edge, name, label] = entry.split(':');
    const by = edge === 'start' ? 1 : -1;
    const kind = TASK_STEPS.includes(name) ? 'steps' : name;
    if (kind in inFlight) max[kind] = Math.max(max[kind], inFlight[kind] += by);
    if (entry.startsWith('start:classify') || entry.startsWith('end:apply')) {
      const project = label.split('#')[0];
      inTask[project] = (inTask[project] ?? 0) + by;
      max.tasksOfProject = Math.max(max.tasksOfProject, inTask[project]);
    }
  }
  assert.equal(h.log.filter((e) => e.startsWith('end:apply')).length, taskList.length);
  assert.deepEqual(max, { steps: 6, fetch: 3, tasksOfProject: 4 });
});
