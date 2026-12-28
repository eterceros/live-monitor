// «Rebase + squash»: a branch that is on origin, and tasks that must not be pushed.
// Set-up and helpers: `rewrite-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  wt, pipeline, conflictHooks, pushGate, checkRewrite, runRewrite, M, world, realHeld, settled,
  refusedWith,
} from './rewrite-world.mjs';

// --- published ---------------------------------------------------------------------

test('published: only with the confirmation, and origin ends with the one commit', async () => {
  const w = world();
  w.publish();
  const old = w.head();
  await assert.rejects(w.run({ confirmPublished: undefined }), refusedWith('confirm'));
  assert.equal(w.head(), old);
  assert.deepEqual(w.backups(), []);
  const r = await w.run();
  assert.equal(w.remote(), r.head);
  assert.equal(w.own(), 1);
  assert.equal(w.git(['ls-remote', 'origin']).includes('board-backup'), false);
  assert.equal(w.task.branchStatus.unpushed, 0);
});

test('origin moves between the check and the push: the lease refuses, the branch is back and nothing is merged', async () => {
  const w = world();
  w.publish();
  const old = w.head();
  w.write('fixture.txt', 'regenerated\n');
  // Pushed by somebody during our own push: the hook runs after git compared nothing yet.
  const seen = w.remote();
  const theirs = w.outsiderPushes();
  await assert.rejects(wt.forcePushBranch(M, w.wt, w.branch, { head: old, expected: seen }), /git push failed/);
  assert.equal(w.remote(), theirs);
  await assert.rejects(wt.forcePushBranch(M, w.wt, w.branch, { head: old, expected: null }), /needs the commit/);

  const z = world();
  z.publish();
  const was = z.head();
  Object.assign(z.task, { fixedAt: was, e2ePassedAt: was });
  z.write('fixture.txt', 'regenerated\n');
  writeFileSync(path.join(z.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(z.run(), refusedWith('push_failed'));
  assert.equal(z.head(), was);
  assert.equal(z.remote(), was);
  assert.equal(z.merges(), 0);
  assert.equal(z.read('fixture.txt'), 'regenerated\n');
  assert.deepEqual([z.task.fixedAt, z.task.e2ePassedAt], [was, was]);
});

test('an ordinary push after a rewrite never merges the old history back', async () => {
  const w = world();
  w.push();
  const old = w.head();
  await wt.saveBackup(M, w.wt, w.branch, old);
  const next = await wt.squashOnMain(M, w.wt, { mainSha: w.main(), message: 'feat: one' });
  await wt.moveBranchTo(M, w.wt, next);
  await assert.rejects(wt.pushBranch({ kind: 'runner', exec: M.exec.bind(M), fs: M.fs }, w.wt, w.branch), (e) => e.code === 'PUSH_DIVERGED' && /before it was rewritten/.test(e.message));
  assert.equal(w.head(), next);
  assert.equal(w.remote(), old);
});

test('publishing over the history from before a rewrite: replaced when it is all ours, explained when somebody added to it', async () => {
  const rewrite = async (w) => {
    await wt.saveBackup(M, w.wt, w.branch, w.head());
    await wt.moveBranchTo(M, w.wt, await wt.squashOnMain(M, w.wt, { mainSha: w.main(), message: 'feat: one' }));
  };
  const ours = world(); ours.push(); await rewrite(ours);
  await wt.pushBranch(M, ours.wt, ours.branch, { replaceOwn: true });
  assert.equal(ours.remote(), ours.head());
  assert.equal(ours.own(), 1);

  const added = world(); added.push(); await rewrite(added);
  const [head, theirs] = [added.head(), added.outsiderPushes()];
  await assert.rejects(wt.pushBranch(M, added.wt, added.branch, { replaceOwn: true }), (e) => e.code === 'PUSH_DIVERGED'
    && e.message.includes(`cherry-pick ${theirs.slice(0, 10)}»`) && e.message.includes(`--force-with-lease=${added.branch}:${theirs}`));
  assert.deepEqual([added.head(), added.remote()], [head, theirs]);
});

test('held: a task not to be published is never pushed, even with its branch on origin', async () => {
  const w = world({ branchFile: 'shared.txt', commits: ['feat: one'] });
  w.push();
  const old = w.remote();
  pushGate.held = (t) => t === w.task;
  try {
    await assert.rejects(checkRewrite(w.task), refusedWith('held'));
    await assert.rejects(conflictHooks.forcePush(w.task, M, w.wt, { head: old, expected: old }), refusedWith('held'));
    // Its conflicts are still resolved (a merge: origin has the branch), and stay here.
    w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
    Object.assign(w.task, { resolveConflicts: 'on', mode: 'auto' });
    conflictHooks.runClaude = async () => {
      try { w.git(['merge', 'origin/main']); } catch { /* conflict */ }
      w.write('shared.txt', 'one\nBOTH\nthree\n');
      w.git(['commit', '-am', 'Merge']);
      return { ok: true, resultText: '', toolCounts: {} };
    };
    process.env.HFSMON_NO_AUTOSTART = '0';
    await pipeline.refreshBranchStatus(w.task);
    await new Promise((r) => setTimeout(r, 100));
    await settled(w.task);
    assert.equal(w.task.conflictRun?.status, 'resolved', w.task.conflictRun?.reason);
    assert.equal(w.merges(), 1);
    assert.equal(w.remote(), old);
  } finally { process.env.HFSMON_NO_AUTOSTART = '1'; pushGate.held = realHeld; }
});

test('an unpublished task whose branch is on origin: neither its conflict resolution nor «Rebase + squash» pushes it', async () => {
  // The real gate, not a stub: the mark of `localready.js` is what holds it.
  const w = world({ branchFile: 'shared.txt', commits: ['feat: one'] });
  w.push();
  const old = w.remote();
  Object.assign(w.task, { state: 'local_ready', localReady: { at: 'x', publish: false }, resolveConflicts: 'on', mode: 'auto' });
  const refused = () => assert.rejects(runRewrite(w.task, { message: 'x', head: w.head(), remoteSha: old, confirmPublished: true }), refusedWith('held'));
  await refused();
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  await refused();
  conflictHooks.runClaude = async () => {
    try { w.git(['merge', 'origin/main']); } catch { /* conflict */ }
    w.write('shared.txt', 'one\nBOTH\nthree\n');
    w.git(['commit', '-am', 'Merge']);
    return { ok: true, resultText: '', toolCounts: {} };
  };
  process.env.HFSMON_NO_AUTOSTART = '0';
  try {
    await pipeline.refreshBranchStatus(w.task);
    await new Promise((r) => setTimeout(r, 100));
    await settled(w.task);
  } finally { process.env.HFSMON_NO_AUTOSTART = '1'; }
  assert.equal(w.task.conflictRun?.status, 'resolved', w.task.conflictRun?.reason);
  assert.equal(w.task.state, 'local_ready');
  await refused();
  assert.equal(w.remote(), old);
});
