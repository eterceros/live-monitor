// «Lista en local» (setting `localReady`): a finished task rests before its PR
// and only «Publicar PR» pushes it. The body of the run is the real one with
// fake steps; the pushes are recorded, or made against a local bare origin.
import './isolate.mjs';

import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';

const { config } = await import('../src/config.js');
const { store, STATES } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
const { saveProjects } = await import('../src/projects.js');
const { keyOf } = await import('../src/keys.js');
const { LocalMachine } = await import('../src/machine.js');
const { pushBranch } = await import('../src/worktree.js');
const { chatStopHooks } = await import('../src/pushguard.js');
const { decide } = await import('../src/conflicts.js');
const local = await import('../src/localready.js');
const pipeline = await import('../src/pipeline.js');
const {
  runPipeline, publishLocal, publishPr, turnLocalReadyOff, publishHooks, pipelineHooks, conflictHooks, conflictTick, fixHooks,
} = pipeline;

const HEAD = '5835cde9aa11bb22cc33';
const saved = { publish: { ...publishHooks }, conflict: { ...conflictHooks }, run: pipelineHooks.run, backoff: pipeline.retryHooks.backoff, claude: fixHooks.runClaude };
const P = 'held';
const Q = 'free';
const entry = (id, overrides = {}) => ({
  id, name: id, repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot,
  repo: `eterceros/${id}`, assignee: config.github.assignee, reviewer: null, overrides: { identity: { prSignature: 'Verified by the whole suite.' }, ...overrides },
});

before(() => {
  saveProjects([entry(P), entry(Q)]);
  pipeline.retryHooks.backoff = [0];
  settings.update({ autoStart: true, maxActiveTasks: settings.ceiling, browserQa: false, demo: false });
});
after(() => {
  Object.assign(publishHooks, saved.publish);
  Object.assign(conflictHooks, saved.conflict);
  pipelineHooks.run = saved.run;
  pipeline.retryHooks.backoff = saved.backoff;
  fixHooks.runClaude = saved.claude;
});

let n = 31000;
let measured;
let brought;
beforeEach(() => {
  for (const t of store.all()) if (t.state === 'local_ready') Object.assign(t, { state: 'done', localReady: undefined });
  settings.updateProject(P, { localReady: true });
  measured = { behind: 0, conflictFiles: [], dirty: 0 };
  brought = [];
  Object.assign(publishHooks, {
    isProjectWorktree: async () => true,
    ensureWorktree: async () => { throw new Error('not expected'); },
    fetch: async () => null,
    measure: async (task) => { task.branchStatus = { ...measured }; },
    headCommit: async () => HEAD,
    bringMain: async (task, options) => { brought.push(options.reason); return { merged: true, behind: 1, conflicts: [], blocked: null }; },
  });
});

function taskOf(fields = {}, project = P) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, project);
  return Object.assign(task, { branch: `fix/${n}-x`, worktreePath: `C:/wt/${n}`, complexity: 'simple', machine: 'local', mode: 'auto', ...fields });
}
const rested = (fields = {}) => taskOf({
  state: 'local_ready', localReady: { at: '2026-12-01T00:00:00.000Z', publish: false }, e2ePassedAt: HEAD, fixedAt: HEAD, ...fields,
});

/** The run's steps as fakes that leave their name in `calls`. */
function steps(calls, over = {}) {
  const step = (name, fn) => async (...args) => { calls.push(name); return fn?.(...args); };
  return {
    getIssue: async () => ({ number: 1, title: 'Something is broken', labels: [], body: '' }),
    classifyIssue: async () => ({ state: 'assigned', branches: [], prs: [], reasons: [] }),
    isProjectWorktree: async () => true,
    ensureWorktree: step('worktree'),
    bringMain: async () => ({ merged: false, behind: 0, conflicts: [], blocked: null }),
    headCommit: async () => HEAD,
    hasCommits: async () => false,
    continuationContext: async () => '',
    triagePhase: step('triage'),
    prepareDependencies: async () => ({ ok: true }),
    fixPhase: step('fix'),
    testPhase: step('test'),
    browserQaPhase: step('qa'),
    gapsPhase: step('gaps'),
    composePrBody: step('body'),
    draftPrPhase: step('pr', (task) => { task.prNumber = 99; task.prUrl = 'https://github.com/x/pull/99'; }),
    generateDemoSteps: step('demo'),
    ...over,
  };
}
/** Runs started by the board go through the real body with these steps. */
function runsWith(calls, over) {
  pipelineHooks.run = (task, from) => { calls.push(`from:${from}`); return runPipeline(task, from, steps(calls, over)); };
}
const settled = async (task) => {
  for (let i = 0; i < 4000 && pipeline.isRunning(keyOf(task)); i += 1) await new Promise((r) => { setTimeout(r, 5); });
  assert.equal(pipeline.isRunning(keyOf(task)), false, 'the run ended');
};
const logged = (task, pattern) => task.log.some((l) => pattern.test(l.line));

// --- The setting ---------------------------------------------------------------

test('off by default and per project; with it off a run opens its PR and leaves no new field', async () => {
  assert.ok(STATES.includes('local_ready'));
  assert.equal(settings.localReadyFor(Q), false);
  assert.equal(settings.localReadyFor(P), true);
  const calls = [];
  const task = taskOf({}, Q);
  await runPipeline(task, 'assigned', steps(calls));
  assert.equal(task.state, 'pr_draft');
  assert.ok(calls.includes('pr'));
  assert.equal('localReady' in task, false);
});

test('on: fix and tests run, then the task rests with nothing written for the PR', async () => {
  const calls = [];
  const task = taskOf();
  await runPipeline(task, 'assigned', steps(calls));
  assert.equal(task.state, 'local_ready');
  assert.deepEqual(calls.filter((c) => ['fix', 'test', 'body', 'pr'].includes(c)), ['fix', 'test']);
  assert.equal(task.prNumber ?? null, null);
  assert.equal(task.localReady.publish, false);
  assert.equal(task.phase, null);
});

test('the setting is read when the run reaches the PR step, both ways', async () => {
  const on = taskOf({}, Q);
  await runPipeline(on, 'assigned', steps([], { testPhase: async () => { settings.updateProject(Q, { localReady: true }); } }));
  settings.updateProject(Q, { localReady: null });
  assert.equal(on.state, 'local_ready');

  const off = taskOf();
  await runPipeline(off, 'assigned', steps([], { testPhase: async () => { settings.updateProject(P, { localReady: false }); } }));
  assert.equal(off.state, 'pr_draft');
});

test('a task that already has a PR goes on as today', async () => {
  const calls = [];
  const task = taskOf({ prNumber: 5, prUrl: 'u', fixedAt: HEAD, e2ePassedAt: HEAD });
  await runPipeline(task, 'pr', steps(calls));
  assert.equal(task.state, 'pr_draft');
  assert.ok(calls.includes('pr'));
});

test('the demo steps are written while it rests, and not again when it is published', async () => {
  const calls = [];
  const task = taskOf({ demo: 'on' });
  await runPipeline(task, 'assigned', steps(calls));
  assert.equal(task.state, 'local_ready');
  assert.equal(calls.filter((c) => c === 'demo').length, 1);
  runsWith(calls);
  await publishLocal(keyOf(task));
  await settled(task);
  assert.equal(task.state, 'pr_draft');
  assert.equal(calls.filter((c) => c === 'demo').length, 1);
});

test('a manual task that got here rests too', async () => {
  const task = taskOf({ fixedAt: HEAD });
  await runPipeline(task, 'testing', steps([], { testPhase: async () => { task.mode = 'manual'; } }));
  assert.equal(task.state, 'local_ready');
});

// --- Publishing ------------------------------------------------------------------

test('«Publicar PR» runs only the PR step and forgets the mark', async () => {
  const calls = [];
  const task = rested();
  runsWith(calls);
  assert.deepEqual(await publishLocal(keyOf(task)), { started: true });
  await settled(task);
  assert.deepEqual(calls, ['from:pr', 'body', 'pr']);
  assert.equal(task.state, 'pr_draft');
  assert.equal('localReady' in task, false);
  assert.deepEqual(brought, []);
});

test('a manual task publishes on the click and stays manual', async () => {
  const task = rested({ mode: 'manual' });
  runsWith([]);
  await publishLocal(keyOf(task));
  await settled(task);
  assert.equal(task.state, 'pr_draft');
  assert.equal(task.mode, 'manual');
});

test('two clicks at once make one publication', async () => {
  const calls = [];
  const task = rested();
  runsWith(calls);
  const both = await Promise.allSettled([publishLocal(keyOf(task)), publishLocal(keyOf(task))]);
  await settled(task);
  assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(calls.filter((c) => c === 'pr').length, 1);
});

test('stale tests are asked about and nothing moves until the person answers', async () => {
  for (const [name, setup] of [
    ['the base moved', () => { measured.behind = 2; }],
    ['the branch moved', (task) => { task.e2ePassedAt = 'older'; }],
  ]) {
    const calls = [];
    const task = rested();
    setup(task);
    runsWith(calls);
    await assert.rejects(publishLocal(keyOf(task)), (e) => e.status === 409 && e.code === 'TESTS_STALE', name);
    assert.deepEqual([calls, brought, task.state, task.localReady.publish], [[], [], 'local_ready', false], name);
    measured.behind = 0;
  }
});

test('stale tests, publish now: the base comes in and the PR opens without a test run', async () => {
  const calls = [];
  const task = rested();
  measured.behind = 2;
  publishHooks.bringMain = async (t, o) => { brought.push(o.reason); t.e2ePassedAt = null; return { merged: true, behind: 2, conflicts: [], blocked: null }; };
  runsWith(calls);
  await publishLocal(keyOf(task), { tests: 'now' });
  await settled(task);
  assert.deepEqual(brought, ['before publishing']);
  assert.deepEqual(calls, ['from:pr', 'body', 'pr']);
  assert.equal(task.e2ePassedAt, null);
  assert.equal(logged(task, /already passed/), false, 'no line claims a pass that is not there');
  assert.ok(logged(task, /the e2e tests are not repeated; there is no pass recorded for the current commit/));

  const fresh = rested();
  measured.behind = 0;
  runsWith([]);
  await publishLocal(keyOf(fresh));
  await settled(fresh);
  assert.ok(logged(fresh, /the e2e tests are not repeated; they already passed on this commit/));
});

test('stale tests, tests first: they run, and the PR opens only when they pass', async () => {
  const good = rested({ e2ePassedAt: 'older' });
  let calls = [];
  runsWith(calls);
  await publishLocal(keyOf(good), { tests: 'first' });
  await settled(good);
  assert.deepEqual(calls, ['from:testing', 'test', 'body', 'pr']);
  assert.equal(good.state, 'pr_draft');

  const bad = rested({ e2ePassedAt: 'older' });
  calls = [];
  runsWith(calls, { testPhase: async () => { throw new Error('two tests are red'); } });
  await publishLocal(keyOf(bad), { tests: 'first' });
  await settled(bad);
  assert.equal(calls.includes('pr'), false);
  assert.equal(bad.state, 'local_ready');
  assert.deepEqual([bad.localReady.publish, bad.localReady.error], [false, 'two tests are red']);
});

test('a publication is refused, with nothing started, on conflicts, a busy task, a bad answer or another state', async () => {
  const calls = [];
  runsWith(calls);
  const task = rested();
  measured.conflictFiles = ['a.js'];
  await assert.rejects(publishLocal(keyOf(task)), (e) => e.code === 'MERGE_CONFLICT' && e.conflicts[0] === 'a.js');
  measured.conflictFiles = [];
  await assert.rejects(publishLocal(keyOf(task), { tests: 'maybe' }), (e) => e.status === 400);
  publishHooks.bringMain = async () => ({ merged: false, behind: 1, conflicts: ['b.js'], blocked: null });
  measured.behind = 1;
  await assert.rejects(publishLocal(keyOf(task), { tests: 'now' }), (e) => e.code === 'MERGE_CONFLICT');
  measured.behind = 0;
  task.unassigned = { at: 'x', to: [] };
  await assert.rejects(publishLocal(keyOf(task)), (e) => e.status === 409);
  task.unassigned = null;
  task.moving = { from: 'local', to: 'b', step: 'push' };
  await assert.rejects(publishLocal(keyOf(task)), (e) => e.status === 409);
  task.moving = null;
  for (const state of ['started', 'error', 'pr_draft']) {
    task.state = state;
    await assert.rejects(publishLocal(keyOf(task)), (e) => e.status === 409, state);
  }
  await assert.rejects(publishLocal(`${P}#999999`), (e) => e.status === 404);
  assert.deepEqual(calls, []);
});

test('a push that fails leaves it resting with its error and its button, and the next click works', async () => {
  const task = rested();
  runsWith([], { draftPrPhase: async () => { throw new Error('rejected by origin'); } });
  await publishLocal(keyOf(task));
  await settled(task);
  assert.equal(task.state, 'local_ready');
  assert.equal(task.error ?? null, null);
  assert.equal(task.localReady.error, 'rejected by origin');
  runsWith([]);
  await publishLocal(keyOf(task));
  await settled(task);
  assert.equal(task.state, 'pr_draft');
});

test('stopping a publication takes the say-so back', async () => {
  const task = rested();
  let release;
  pipelineHooks.run = () => new Promise((r) => { release = r; });
  await publishLocal(keyOf(task));
  pipeline.stopTask(keyOf(task));
  release();
  await settled(task);
  assert.equal(task.state, 'local_ready');
  assert.equal(task.localReady.publish, false);
  assert.equal(task.localReady.error, undefined);
});

test('turned manual while its tests run, a publication takes the say-so back and can be ordered again', async () => {
  for (const [name, mode] of [['auto', 'auto'], ['manual, on the run of the click', 'manual']]) {
    const task = rested({ e2ePassedAt: 'older', mode });
    const calls = [];
    runsWith(calls, { testPhase: async () => { pipeline.setMode(keyOf(task), 'manual'); } });
    await publishLocal(keyOf(task), { tests: 'first' });
    await settled(task);
    assert.equal(calls.includes('pr'), false, name);
    assert.deepEqual([task.state, task.localReady.publish, local.isHeldLocal(task)], ['local_ready', false, true], name);
    await assert.rejects(pipeline.pushNow(keyOf(task)), (e) => e.status === 409 && e.code === 'LOCAL_READY', name);
    runsWith([]);
    await publishLocal(keyOf(task), { tests: 'now' });
    await settled(task);
    assert.equal(task.state, 'pr_draft', name);
  }
});

test('turned manual between two repair rounds: the same', async () => {
  const task = rested({ e2ePassedAt: 'older' });
  runsWith([], {
    testPhase: async () => {
      pipeline.setMode(keyOf(task), 'manual');
      store.setState(task, 'testing');
      throw pipeline.pausedForModeError();
    },
  });
  await publishLocal(keyOf(task), { tests: 'first' });
  await settled(task);
  assert.deepEqual([task.state, task.localReady.publish, task.error ?? null], ['local_ready', false, null]);
});

test('a publication run that ends without a PR, however it does, never keeps the say-so', async () => {
  const task = rested();
  pipelineHooks.run = async (t) => { store.setState(t, 'testing'); };
  await publishLocal(keyOf(task));
  await settled(task);
  assert.deepEqual([task.state, task.localReady.publish], ['local_ready', false]);
});

test('a run that fails before resting goes to error, and its retry ends resting', async () => {
  const task = taskOf({ fixedAt: HEAD });
  pipelineHooks.run = async (t) => { t.phase = 'testing'; throw new Error('red'); };
  pipeline.startPipelineOf(task, 'testing');
  await settled(task);
  assert.equal(task.state, 'error');
  const calls = [];
  runsWith(calls);
  pipeline.retry(keyOf(task));
  await settled(task);
  assert.equal(task.state, 'local_ready');
  assert.equal(calls.includes('pr'), false);
});

test('the title window of a resting task publishes through the same door', async () => {
  const task = rested({ prPark: { proposal: 'x', problems: ['bad'], at: 'x', what: 'title' }, e2ePassedAt: 'older' });
  const calls = [];
  runsWith(calls);
  await assert.rejects(publishPr(keyOf(task), 'fix: let the admission role log in'), (e) => e.code === 'TESTS_STALE');
  assert.ok(task.prPark, 'the window can be used again');
  await publishPr(keyOf(task), 'fix: let the admission role log in', undefined, { tests: 'now' });
  await settled(task);
  assert.equal(task.prTitle, 'fix: let the admission role log in');
  assert.equal(task.state, 'pr_draft');
});

test('out of quota the order is kept and starts by itself at the PR; the restart keeps it too', async () => {
  const quota = await import('../src/quota.js');
  quota.resetQuotaForTests();
  quota.noteQuotaHit({ status: 'rejected', via: 'sdk', resetsAt: Date.now() + 60 * 60_000 });
  try {
    const calls = [];
    const task = rested();
    runsWith(calls);
    assert.deepEqual(await publishLocal(keyOf(task)), { parked: true });
    assert.deepEqual([calls, task.state, task.localReady.publish, task.quotaPark.resumeFrom], [[], 'local_ready', true, 'pr']);
    local.settleLocalReadyOnBoot(task);
    assert.equal(task.localReady.publish, true);
    await assert.rejects(publishLocal(keyOf(task)), (e) => e.status === 409);
    // Its issue closed meanwhile: the clock has nothing left to publish.
    task.issueClosed = true;
    assert.equal(pipeline.completeOnIssueClosed(task), 'done');
    assert.deepEqual([task.state, task.localReady.publish, task.quotaPark], ['done', false, null]);
  } finally {
    quota.resetQuotaForTests();
  }
});

// --- The PR step itself ------------------------------------------------------------

const prSteps = (calls, over = {}) => ({
  pushBranch: async () => { calls.push('push'); },
  findPrForBranch: async () => null,
  prView: async () => null,
  localBranchSha: async () => HEAD,
  remoteBranchSha: async () => HEAD,
  originPushUrl: async () => 'https://github.com/x/y.git',
  commitSubject: async () => 'fix: let the admission role log in',
  createDraftPr: async (o) => { calls.push(o); return { number: 91, url: 'https://github.com/x/y/pull/91' }; },
  ...over,
});
const issueOf = (task) => ({ number: task.issue, title: `Issue ${task.issue}`, body: '' });

test('the PR step refuses a task nobody published', async () => {
  const calls = [];
  const task = rested();
  await assert.rejects(pipeline.draftPrPhase(task, issueOf(task), prSteps(calls)), (e) => e.code === 'LOCAL_READY');
  assert.deepEqual(calls, []);
});

test('an unusable title is refused before the push, and its window opens from the resting task', async () => {
  const calls = [];
  const task = rested({ prTitle: null });
  runsWith([], {
    draftPrPhase: (t) => pipeline.draftPrPhase(t, { number: t.issue, title: 'Corrección del título de la página', body: '' },
      prSteps(calls, { commitSubject: async () => 'fix: corrección del título de la página' })),
  });
  await publishLocal(keyOf(task));
  await settled(task);
  assert.deepEqual(calls, []);
  assert.equal(task.state, 'local_ready');
  assert.ok(task.prPark);
  assert.equal(task.localReady.publish, false);
});

test('the PR body claims the tests only when they are from the published commit', async () => {
  const signature = 'Verified by the whole suite.';
  for (const [e2ePassedAt, claims] of [[HEAD, true], ['older', false]]) {
    const calls = [];
    const task = rested({ localReady: { at: 'x', publish: true }, e2ePassedAt });
    await pipeline.draftPrPhase(task, issueOf(task), prSteps(calls));
    const { body } = calls.find((c) => typeof c === 'object');
    assert.equal(body.includes(signature), claims, e2ePassedAt);
  }
});

// --- Turning it off ------------------------------------------------------------------

test('turning it off with tasks waiting asks first and changes nothing', async () => {
  const [a, b] = [rested(), rested({ e2ePassedAt: null })];
  let applied = 0;
  await assert.rejects(turnLocalReadyOff([P], undefined, () => { applied += 1; }), (e) => {
    assert.equal(e.code, 'LOCAL_READY_WAITING');
    assert.deepEqual(e.tasks.map((t) => [t.issue, t.stale]).sort(), [[a.issue, false], [b.issue, true]]);
    return true;
  });
  assert.equal(applied, 0);
});

test('only the ticked ones are published; the rest keep their button after it is off', async () => {
  const calls = [];
  const [a, b] = [rested(), rested()];
  runsWith(calls);
  const { failed } = await turnLocalReadyOff([P], [{ project: P, issue: a.issue }], () => settings.updateProject(P, { localReady: false }));
  await settled(a);
  assert.deepEqual(failed, []);
  assert.equal(a.state, 'pr_draft');
  assert.deepEqual([b.state, b.localReady.publish], ['local_ready', false]);
  assert.equal(settings.localReadyFor(P), false);
  await assert.rejects(pipeline.pushNow(keyOf(b)), (e) => e.code === 'LOCAL_READY', 'off does not open the other doors');
  // A new run of that task still stops: it was never published.
  await runPipeline(b, 'testing', steps(calls));
  assert.equal(b.state, 'local_ready');
  await publishLocal(keyOf(b));
  await settled(b);
  assert.equal(b.state, 'pr_draft');
});

test('an empty list publishes nothing; a list naming anything else is refused whole', async () => {
  const a = rested();
  const other = taskOf({ state: 'started' });
  let applied = 0;
  const apply = () => { applied += 1; };
  for (const ref of [{ project: P, issue: other.issue }, { project: Q, issue: a.issue }, { project: P, issue: 1 }, null]) {
    await assert.rejects(turnLocalReadyOff([P], [{ project: P, issue: a.issue }, ref], apply), (e) => e.code === 'LOCAL_READY_CHANGED' && e.tasks.length === 1);
  }
  assert.equal(applied, 0);
  assert.equal(a.localReady.publish, false);
  await turnLocalReadyOff([P], [], apply);
  assert.equal(applied, 1);
  assert.equal(a.state, 'local_ready');
});

test('one that cannot be published keeps its error; the others go and the setting is off', async () => {
  const [a, b] = [rested(), rested()];
  runsWith([]);
  publishHooks.measure = async (t) => { t.branchStatus = { behind: 0, dirty: 0, conflictFiles: t === a ? ['x.js'] : [] }; };
  let applied = 0;
  const { failed } = await turnLocalReadyOff([P], [a, b].map((t) => ({ project: P, issue: t.issue })), () => { applied += 1; });
  await settled(b);
  assert.equal(applied, 1);
  assert.deepEqual(failed.map((f) => f.issue), [a.issue]);
  assert.equal(a.state, 'local_ready');
  assert.match(a.localReady.error, /conflicts/);
  assert.equal(b.state, 'pr_draft');
});

// --- Every other door --------------------------------------------------------------------

test('the Push button and the machine change are refused, saying so', async () => {
  const task = rested();
  await assert.rejects(pipeline.pushNow(keyOf(task)), (e) => e.code === 'LOCAL_READY' && e.status === 409);
  await assert.rejects(async () => pipeline.setTaskMachine(keyOf(task), 'other'), /not published/);
});

test('no new place that pushes or opens a PR goes unnoticed', () => {
  // A new one must ask `localready.js` first, then be added here.
  // Two in worktree.js: the plain push and the forced one, whose callers ask `assertMayPush`.
  const known = { 'pipeline.js': 1, 'worktree.js': 2 };
  const dir = path.resolve(import.meta.dirname, '..', 'src');
  const found = {};
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const hits = readFileSync(path.join(dir, name), 'utf8').match(/\[\s*'push'|'send-pack'/g);
    if (hits) found[name] = hits.length;
  }
  assert.deepEqual(found, known);
  const src = readFileSync(path.join(dir, 'pipeline.js'), 'utf8');
  assert.equal(src.match(/\.createDraftPr\(/g).length, 1);
});

test('the push guard of a chat never asks to push it, even tracking origin/main', async () => {
  let asked = 0;
  const exec = async (_c, args) => { asked += 1; return args[0] === 'rev-parse' ? { ok: true, stdout: 'fix/1\norigin/main\n' } : { ok: true, stdout: '3\n' }; };
  const run = (keepLocal) => chatStopHooks({ worktreePath: '/wt' }, {}, { exec, baseBranch: 'main', keepLocal }).Stop[0].hooks[0]({});
  assert.deepEqual(await run(() => true), {});
  assert.equal(asked, 0);
  assert.equal((await run(() => false)).decision, 'block');
});

test('sessions cannot push it or open its PR; other commands and other projects pass', async () => {
  const ask = async (task, phase, command) => {
    const out = await pipeline.ghGateHooks(task, phase).PreToolUse[0].hooks[0]({ tool_name: 'Bash', tool_input: { command } });
    return out.hookSpecificOutput?.permissionDecision ?? null;
  };
  const task = rested();
  for (const command of ['git push', 'git -C /wt push -u origin x', 'cd x && git push --force', 'gh pr create --draft']) {
    assert.equal(await ask(task, 'chat', command), 'deny', command);
    assert.equal(await ask(task, 'fix', command), 'deny', command);
  }
  assert.equal(await ask(task, 'chat', 'git status'), null);
  // On its way there, held already; a chat only while origin has no such branch.
  const going = taskOf({ state: 'fixing' });
  assert.equal(await ask(going, 'fix', 'git push'), 'deny');
  assert.equal(await ask(going, 'chat', 'git push'), 'deny');
  assert.equal(await ask(going, 'chat', 'gh pr create --draft'), 'deny');
  going.branchStatus = { unpushed: 1 };
  assert.equal(await ask(going, 'chat', 'git push'), null);
  for (const stage of ['fix', 'chat']) assert.equal(await ask(taskOf({ state: 'fixing' }, Q), stage, 'git push'), null);
});

// --- Conflicts ------------------------------------------------------------------------------

test('a conflict is resolved from here as from a PR draft', () => {
  const act = decide({
    state: 'local_ready', issue: 1, project: P, base: 'main', conflictRun: null,
    branchStatus: { conflicts: 1, dirty: 0, mainSha: 'm1', conflictFiles: ['a.js'] },
  }, { wanted: true, canAuto: true, held: false, busy: false, dirty: false, mainSha: 'm1', files: ['a.js'], limits: {} });
  assert.equal(act.act, 'resolve');
});

test('resolved and tested, it goes back to resting and nothing is pushed', async () => {
  const calls = [];
  let head = 'h0';
  Object.assign(conflictHooks, {
    isPublished: async () => true,   // origin has the branch: merged, and held all the same
    isProjectWorktree: async () => true, resolveRef: async () => 'm1', mergeBlockers: async () => ({ blocked: false }),
    analyzeMerge: async () => ({ mainSha: 'm1', behind: 1, clean: false, conflicts: ['a.js'] }),
    getIssue: async (issue) => ({ number: issue, title: 'Issue', body: 'x' }),
    headCommit: async () => head, verify: async () => ({ ok: true, problems: [] }), sameTree: async () => false,
    testPhase: async () => { calls.push('test'); }, push: async () => { calls.push('push'); },
    rollback: async () => true, mergeMessage: async () => 'Merge',
  });
  fixHooks.runClaude = async () => { head = 'h1'; return { ok: true, resultText: 'ok', sessionId: 's', toolCounts: {} }; };
  const task = rested({
    resolveConflicts: 'on',
    branchStatus: { behind: 1, unpushed: null, dirty: 0, conflicts: 1, mainSha: 'm1', conflictFiles: ['a.js'] },
  });
  task.chats[0].sessionId = 's';
  process.env.HFSMON_NO_AUTOSTART = '0';
  try {
    conflictTick();
    assert.equal(task.state, 'resolving_conflicts');
    for (let i = 0; i < 200 && task.state === 'resolving_conflicts'; i += 1) await new Promise((r) => { setTimeout(r, 5); });
  } finally { process.env.HFSMON_NO_AUTOSTART = '1'; }
  assert.deepEqual(calls, ['test']);
  assert.equal(task.state, 'local_ready');
  assert.equal(task.localReady.publish, false);
  assert.ok(logged(task, /nothing was pushed/));
});

// --- Restart ----------------------------------------------------------------------------------

test('boot: it rests as it was; a cut publication goes back to waiting; one with a PR is a PR draft', () => {
  const boot = (t) => { local.settleLocalReadyOnBoot(t); return t; };
  const mark = (publish) => ({ at: 'x', publish });
  const still = boot({ state: 'local_ready', localReady: mark(false) });
  assert.deepEqual([still.state, still.localReady], ['local_ready', mark(false)]);
  const cut = boot({ state: 'error', phase: 'pr', error: 'restarted', localReady: mark(true) });
  assert.deepEqual([cut.state, cut.localReady.publish, cut.error], ['local_ready', false, null]);
  assert.match(cut.localReady.error, /restarted/);
  const parked = boot({ state: 'local_ready', localReady: mark(true), quotaPark: { resumeFrom: 'pr' } });
  assert.equal(parked.localReady.publish, true, 'the quota gives the order back by itself');
  const open = boot({ state: 'local_ready', prNumber: 4, localReady: mark(true) });
  assert.deepEqual([open.state, 'localReady' in open], ['pr_draft', false]);
  const plain = boot({ state: 'pr_draft', prNumber: 4 });
  assert.deepEqual(plain, { state: 'pr_draft', prNumber: 4 });
});

// --- With git --------------------------------------------------------------------------------

test('with a real origin: resting leaves no branch there, publishing leaves exactly the local commit', async () => {
  const root = tempDir('hfsmon-local-ready-');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const [origin, work] = [path.join(root, 'origin.git'), path.join(root, 'work')];
  mkdirSync(work);
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(work, 'init', '-b', 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) git(work, 'config', k, v);
  writeFileSync(path.join(work, 'a.txt'), 'one\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'base');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', 'origin', 'main');
  const task = taskOf({ worktreePath: work });
  git(work, 'checkout', '-b', task.branch, 'origin/main');
  const M = new LocalMachine('local', {});
  const headOf = async () => git(work, 'rev-parse', 'HEAD');
  const onOrigin = () => git(work, 'ls-remote', 'origin', `refs/heads/${task.branch}`);
  const over = {
    headCommit: headOf,
    fixPhase: async () => { writeFileSync(path.join(work, 'a.txt'), 'two\n'); git(work, 'commit', '-am', 'fix: two'); },
    draftPrPhase: async (t, issue) => pipeline.draftPrPhase(t, issue, prSteps([], {
      pushBranch: (m, cwd, branch, options) => pushBranch(M, work, branch, options),
      localBranchSha: headOf,
      remoteBranchSha: async () => onOrigin().split(/\s/)[0],
      commitSubject: async () => git(work, 'log', '-1', '--format=%s'),
    })),
  };
  await runPipeline(task, 'assigned', steps([], over));
  assert.equal(task.state, 'local_ready');
  assert.equal(onOrigin(), '');
  await assert.rejects(pipeline.pushNow(keyOf(task)));
  assert.equal(onOrigin(), '');

  publishHooks.headCommit = headOf;
  runsWith([], over);
  await publishLocal(keyOf(task));
  await settled(task);
  assert.equal(task.localReady?.error, undefined);
  assert.equal(task.state, 'pr_draft');
  assert.equal(onOrigin().split(/\s/)[0], await headOf());

  // Origin has the branch from before the board rewrote it: only the click replaces it.
  const old = await headOf();
  Object.assign(task, { state: 'local_ready', localReady: { at: 'x', publish: false }, prNumber: null, prUrl: null, prs: [] });
  git(work, 'update-ref', `refs/board-backup/${task.branch}/20260101000000000`, old);
  git(work, 'commit', '--amend', '-m', 'fix: two, rewritten');
  task.e2ePassedAt = await headOf();
  await assert.rejects(pipeline.pushNow(keyOf(task)));
  assert.equal(onOrigin().split(/\s/)[0], old);
  await publishLocal(keyOf(task));
  await settled(task);
  assert.equal(task.localReady?.error, undefined);
  assert.equal(onOrigin().split(/\s/)[0], await headOf());
  assert.notEqual(await headOf(), old);
});
