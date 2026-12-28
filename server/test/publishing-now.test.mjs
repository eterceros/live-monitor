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
const { publishLocal, publishHooks, pipelineHooks, isPublishingNow, isRunning, registerChangeRequest, startChangeRequest } = await import('../src/pipeline.js');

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
