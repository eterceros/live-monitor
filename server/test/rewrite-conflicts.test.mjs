// «Rebase + squash»: conflicts the session resolves with a rebase.
// Set-up and helpers: `rewrite-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { wt, pipeline, conflictHooks, M, world, settled, resolver } from './rewrite-world.mjs';

// --- conflicts ----------------------------------------------------------------------

test('the button on a conflict: the session rebases one commit, and the result is the confirmed one, pushed with the lease', async () => {
  const w = world({ branchFile: 'shared.txt' });
  w.publish();
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  const old = w.head();
  w.task.fixedAt = old;
  conflictHooks.runClaude = resolver(w);
  assert.deepEqual(await w.run({ message: 'feat: confirmed' }), { resolving: true });
  assert.equal(w.task.state, 'resolving_conflicts');
  await settled(w.task);
  assert.equal(w.task.conflictRun.status, 'resolved', w.task.conflictRun.reason);
  assert.match(w.prompt, /git rebase origin\/main/);
  assert.equal(w.own(), 1);
  assert.equal(w.merges(), 0);
  assert.equal(w.read('shared.txt'), 'one\nBOTH\nthree\n');
  assert.match(w.git(['log', '-1', '--format=%B']), /^feat: confirmed/);
  assert.equal(w.remote(), w.head());
  assert.deepEqual([w.task.e2ePassedAt, w.task.fixedAt], [w.head(), w.head()]);
  assert.deepEqual(w.backups(), [old]);
  assert.deepEqual(w.task.conflictRun.notes, ['- `shared.txt`: kept both']);
  assert.equal(w.task.state, 'pr_draft');
});

test('unpublished conflict, resolved by itself: rebased, tested, not pushed', async () => {
  const w = world({ branchFile: 'shared.txt', commits: ['feat: one'] });
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  Object.assign(w.task, { resolveConflicts: 'on', mode: 'auto' });
  conflictHooks.runClaude = resolver(w);
  process.env.HFSMON_NO_AUTOSTART = '0';
  try {
    await pipeline.refreshBranchStatus(w.task);
    await new Promise((r) => setTimeout(r, 100));
    await settled(w.task);
  } finally { process.env.HFSMON_NO_AUTOSTART = '1'; }
  assert.equal(w.task.conflictRun?.status, 'resolved', w.task.conflictRun?.reason);
  assert.equal(w.merges(), 0);
  assert.equal(w.remote(), null);
  assert.equal(w.task.e2ePassedAt, w.head());
  assert.ok(w.task.chats[0].messages.some((m) => /Nothing was pushed/.test(m.text ?? m.content ?? '')));
});

test('unpublished conflict with another branch checked out: no session starts and neither branch moves', async () => {
  const w = world({ branchFile: 'shared.txt', commits: ['feat: one'] });
  const old = w.head();
  w.git(['checkout', '-b', 'chat/other']);
  const theirs = w.commit('chat: theirs', 'chat.txt', 'x\n');
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  Object.assign(w.task, { resolveConflicts: 'on', mode: 'auto' });
  let sessions = 0;
  // It gives up, so the attempt is undone.
  conflictHooks.runClaude = async () => { sessions += 1; return { ok: true, resultText: 'no', toolCounts: {} }; };
  process.env.HFSMON_NO_AUTOSTART = '0';
  try {
    await pipeline.refreshBranchStatus(w.task);
    await new Promise((r) => setTimeout(r, 100));
    await settled(w.task);
  } finally { process.env.HFSMON_NO_AUTOSTART = '1'; }
  assert.deepEqual([w.git(['rev-parse', w.branch]), w.git(['rev-parse', 'chat/other'])], [old, theirs]);
  assert.equal(w.git(['symbolic-ref', '--short', 'HEAD']), 'chat/other');
  assert.deepEqual([sessions, w.backups()], [0, []]);
  assert.equal(w.task.conflictRun.status, 'needs_attention');
  assert.match(w.task.conflictRun.reason, /the worktree is not on/);
});

test('a resolution left half-done, with markers, with tests in red or a refused push: exactly as before', async () => {
  const cases = {
    half: { session: (w) => resolver(w, { finish: false }) },
    markers: { session: (w) => resolver(w, { text: 'one\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\nthree\n' }) },
    gaveUp: { session: () => async () => ({ ok: true, resultText: 'no', toolCounts: {} }) },
    tests: { session: (w) => resolver(w), tests: true },
    push: { session: (w) => resolver(w), hook: true },
  };
  for (const [name, c] of Object.entries(cases)) {
    const w = world({ branchFile: 'shared.txt' });
    w.publish();
    w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
    const old = w.head();
    Object.assign(w.task, { fixedAt: old, e2ePassedAt: old });
    conflictHooks.runClaude = c.session(w);
    conflictHooks.testPhase = async () => { if (c.tests) throw new Error('red'); };
    if (c.hook) writeFileSync(path.join(w.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await w.run();
    await settled(w.task);
    assert.equal(w.task.conflictRun.status, 'needs_attention', name);
    assert.equal(w.head(), old, name);
    assert.equal(w.git(['symbolic-ref', '--short', 'HEAD']), w.branch, name);
    assert.equal(w.status(), '', name);
    assert.equal(await wt.rebaseInProgress(M, w.wt), false, name);
    assert.equal(w.remote(), old, name);
    assert.deepEqual([w.task.fixedAt, w.task.e2ePassedAt], [old, old], name);
    assert.equal(w.task.conflictRun.restore, null, name);
    assert.equal(w.task.state, 'pr_draft', name);
  }
});

test('verifyRebaseResolution: a merge, or work thrown away, does not pass', async () => {
  const w = world({ branchFile: 'shared.txt', commits: ['feat: one'] });
  w.commit('feat: extra', 'extra.txt', 'x\n');
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  const opts = { headBefore: w.head(), mainSha: w.main(), branch: w.branch, files: ['shared.txt'] };
  try { w.git(['merge', 'origin/main']); } catch { /* conflict */ }
  w.write('shared.txt', 'one\nBOTH\nthree\n');
  w.git(['commit', '-am', 'Merge']);
  assert.match((await wt.verifyRebaseResolution(M, w.wt, opts)).problems.join(), /merge commit/);
  w.git(['reset', '--hard', 'origin/main']);
  w.commit('feat: only part', 'shared.txt', 'one\nBOTH\nthree\n');
  assert.match((await wt.verifyRebaseResolution(M, w.wt, opts)).problems.join(), /lost its changes in: extra\.txt/);
});
