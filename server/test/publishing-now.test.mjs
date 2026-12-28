// «Publicar PR» at work is told to every open board: from the click, through the
// checks before the run, to the PR. The state stays `local_ready` all along.
import './isolate.mjs';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.HFSMON_NO_AUTOSTART = '1';

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { saveProjects } = await import('../src/projects.js');
const { keyOf } = await import('../src/keys.js');
const { publishLocal, publishHooks, pipelineHooks, isPublishingNow, isRunning, registerChangeRequest, startChangeRequest, closeIssueWithoutPr, draftIssueClosing } = await import('../src/pipeline.js');

const HEAD = '5835cde9aa11bb22cc33';
const P = 'held';
const saved = { publish: { ...publishHooks }, run: pipelineHooks.run };
const seen = [];
const listen = (task) => seen.push([isPublishingNow(task), isRunning(keyOf(task))]);
let n = 41000;

before(() => {
  saveProjects([{
    id: P, name: P, repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot,
    repo: `eterceros/${P}`, assignee: config.github.assignee, reviewer: null, overrides: {},
  }]);
  Object.assign(publishHooks, {
    isProjectWorktree: async () => true,
    fetch: async () => null,
    measure: async (task) => { task.branchStatus = { behind: 0, conflictFiles: [], dirty: 0 }; },
    headCommit: async () => HEAD,
  });
  store.on('task', listen);
});
after(() => {
  store.off('task', listen);
  Object.assign(publishHooks, saved.publish);
  pipelineHooks.run = saved.run;
});

function rested(fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, P);
  Object.assign(task, {
    branch: `fix/${n}-x`, worktreePath: `C:/wt/${n}`, machine: 'local', mode: 'auto', state: 'local_ready',
    localReady: { at: '2026-12-01T00:00:00.000Z', publish: false }, e2ePassedAt: HEAD, ...fields,
  });
  seen.length = 0;
  return task;
}
const ended = async (task) => {
  for (let i = 0; i < 1000 && isRunning(keyOf(task)); i += 1) await new Promise((r) => { setTimeout(r, 5); });
  assert.equal(isRunning(keyOf(task)), false);
};

for (const [name, run, state] of [
  ['opens its PR', async (task) => { task.prNumber = 9; store.setState(task, 'pr_draft'); }, 'pr_draft'],
  ['fails', async () => { throw new Error('rejected by origin'); }, 'local_ready'],
]) {
  test(`a publication that ${name}: announced from the click, and its end too`, async () => {
    const task = rested();
    let during;
    pipelineHooks.run = async (t) => { during = [isPublishingNow(t), t.state]; await run(t); };
    const click = publishLocal(keyOf(task));
    assert.deepEqual(seen, [[true, false]], 'before the checks, not after them');
    await click;
    await ended(task);
    assert.deepEqual(during, [true, 'local_ready']);
    assert.equal(task.state, state);
    assert.deepEqual(seen.at(-1), [false, false], 'the last thing a board hears is that nothing runs');
  });
}

test('it is still being published after the PR has its number, until the state says so', async () => {
  const task = rested();
  let between;
  pipelineHooks.run = async (t) => {
    t.prNumber = 9;
    store.touch(t);
    between = [isPublishingNow(t), t.state];
    delete t.localReady;
    store.setState(t, 'pr_draft');
    assert.equal(isPublishingNow(t), false, 'nor a moment longer: the demo steps are not the publication');
  };
  await publishLocal(keyOf(task));
  await ended(task);
  assert.deepEqual(between, [true, 'local_ready']);
  assert.equal(task.state, 'pr_draft');
});

test('its issue cannot be closed, nor a closing drafted, from the click to the PR or while it waits for the quota', async () => {
  const task = rested();
  const closing = { comment: 'Already covered.', reason: 'completed', force: true };
  const refused = async (pattern) => {
    for (const ask of [() => closeIssueWithoutPr(keyOf(task), closing), () => draftIssueClosing(keyOf(task))]) {
      await assert.rejects(ask(), (e) => e.status === 409 && pattern.test(e.message));
    }
  };
  let arrived;
  let release;
  const inChecks = new Promise((r) => { arrived = r; });
  const { measure } = publishHooks;
  publishHooks.measure = async (t) => { arrived(); await new Promise((r) => { release = r; }); return measure(t); };
  pipelineHooks.run = async (t) => {
    await assert.rejects(closeIssueWithoutPr(keyOf(t), closing), (e) => e.status === 409);
    await assert.rejects(draftIssueClosing(keyOf(t)), (e) => e.status === 409);
    t.prNumber = 9;
    delete t.localReady;
    store.setState(t, 'pr_draft');
  };
  try {
    const click = publishLocal(keyOf(task));
    await inChecks;
    await refused(/its PR is being published/);
    release();
    await click;
  } finally { publishHooks.measure = measure; }
  await ended(task);
  assert.deepEqual([task.state, task.localReady?.error, task.closing ?? null], ['pr_draft', undefined, null]);

  Object.assign(task, { state: 'local_ready', prNumber: null, localReady: { at: 'x', publish: true }, quotaPark: { resumeFrom: 'pr' } });
  await refused(/waits for the account quota/);
});

test('a click the server turns down leaves nothing publishing', async () => {
  const task = rested({ e2ePassedAt: 'older' });
  await assert.rejects(publishLocal(keyOf(task)), (e) => e.code === 'TESTS_STALE');
  assert.deepEqual([seen[0], seen.at(-1)], [[true, false], [false, false]]);
});

for (const [name, run] of [
  ['ends', async (task) => { store.setState(task, 'pr_draft'); }],
  ['fails', async () => { throw new Error('no'); }],
]) {
  test(`a change request that ${name}: the last thing a board hears is that nothing runs`, async () => {
    const task = rested({ state: 'pr_draft', localReady: null, prNumber: 9 });
    registerChangeRequest(task, { reviewId: `r${task.issue}`, author: 'rev', comments: [] }, HEAD);
    const real = pipelineHooks.runChangeRequest;
    pipelineHooks.runChangeRequest = run;
    try {
      assert.equal(startChangeRequest(keyOf(task), { force: true }), true);
      await ended(task);
    } finally { pipelineHooks.runChangeRequest = real; }
    assert.ok(seen.some(([, on]) => on));
    assert.deepEqual(seen.at(-1), [false, false]);
  });
}
