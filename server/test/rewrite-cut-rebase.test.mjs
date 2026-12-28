// «Rebase + squash»: a rebase left half-done, or cut by a restart.
// Set-up and helpers: `rewrite-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wt, store, pipeline, bringMain, checkRewrite, M, world, refusedWith } from './rewrite-world.mjs';

test('a half-done rebase is seen: the sync is blocked, the card says it, the button refuses', async () => {
  const w = world({ branchFile: 'shared.txt', commits: ['feat: one'] });
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  assert.equal(await wt.rebaseInProgress(M, w.wt), false);
  try { w.git(['rebase', 'origin/main']); } catch { /* conflict */ }
  assert.equal(await wt.rebaseInProgress(M, w.wt), true);
  assert.match((await bringMain(w.task)).blocked, /half-finished rebase/);
  await pipeline.refreshBranchStatus(w.task);
  assert.equal(w.task.branchStatus.mergeStuck, true);
  await assert.rejects(checkRewrite(w.task), refusedWith('half_done'));
});

test('a restart in the middle of a rebase: the next check puts the branch back; one already on origin stays', async () => {
  const w = world({ branchFile: 'shared.txt', commits: ['feat: one'] });
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  const old = w.head();
  const backup = await wt.saveBackup(M, w.wt, w.branch, old);
  try { w.git(['rebase', 'origin/main']); } catch { /* conflict */ }
  w.task.conflictRun = { status: 'interrupted', from: 'pr_draft', restore: { head: old, backup } };
  await pipeline.refreshBranchStatus(w.task);
  assert.equal(w.head(), old);
  assert.equal(w.status(), '');
  assert.equal(w.task.branchStatus.mergeStuck, false);
  assert.equal(w.task.conflictRun.restore, null);

  const z = world();
  const was = z.head();
  const next = await wt.squashOnMain(M, z.wt, { mainSha: z.main(), message: 'feat: x' });
  await wt.moveBranchTo(M, z.wt, next);
  z.push();
  z.task.fixedAt = was;
  z.task.conflictRun = { status: 'interrupted', from: 'pr_draft', restore: { head: was, backup: 'b', pushing: next } };
  await pipeline.refreshBranchStatus(z.task);
  assert.equal(z.head(), next);
  assert.equal(z.task.fixedAt, next);
});

/** A conflicting branch whose rebase a restart cut at the conflict. */
async function cutRebase() {
  const w = world({ branchFile: 'shared.txt', commits: ['feat: one'] });
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  const old = w.head();
  const backup = await wt.saveBackup(M, w.wt, w.branch, old);
  try { w.git(['rebase', 'origin/main']); } catch { /* conflict */ }
  w.task.conflictRun = { status: 'interrupted', from: 'pr_draft', restore: { head: old, backup } };
  return { ...w, old, backup };
}

const said = (w, re) => w.task.log.some((l) => re.test(l.line));

test('a cut rebase with a chat or an agent in the worktree is left alone, and the log says where the backup is', async () => {
  const cases = {
    chat: (w) => { w.task.chats[0].busy = true; return () => { w.task.chats[0].busy = false; }; },
    demo: (w) => { w.task.demoBusy = true; return () => { w.task.demoBusy = false; }; },
    chatEnded: (w) => { w.task.conflictRun.restore.touched = true; return () => {}; },
  };
  for (const [name, busy] of Object.entries(cases)) {
    const w = await cutRebase();
    w.write('shared.txt', 'half resolved\n');
    const free = busy(w);
    await pipeline.refreshBranchStatus(w.task, { includeBusy: true });
    free();
    assert.equal(w.task.conflictRun.restore, null, name);
    assert.ok(said(w, new RegExp(w.backup)), name);
    await pipeline.refreshBranchStatus(w.task);
    assert.equal(await wt.rebaseInProgress(M, w.wt), true, name);
    assert.equal(w.read('shared.txt'), 'half resolved\n', name);
  }
});

test('a cut rebase somebody finished or committed on is never reset; one that did not move since is', async () => {
  const finished = await cutRebase();
  finished.write('shared.txt', 'one\nBOTH\nthree\n');
  finished.git(['add', 'shared.txt']);
  finished.git(['-c', 'core.editor=true', 'rebase', '--continue']);
  const midway = await cutRebase();
  midway.write('shared.txt', 'one\nBOTH\nthree\n');
  midway.git(['add', 'shared.txt']);
  midway.git(['commit', '-m', 'by hand']);
  for (const w of [finished, midway]) {
    const theirs = w.head();
    w.task.conflictRun.restore.cutAt = new Date(Date.now() - 60 * 60_000).toISOString();
    await pipeline.refreshBranchStatus(w.task);
    assert.equal(w.head(), theirs);
    assert.equal(w.task.conflictRun.restore, null);
    assert.ok(said(w, new RegExp(w.backup)));
  }
  // The run's own commits: nothing moved HEAD after its last sign of life.
  finished.task.conflictRun.restore = { head: finished.old, backup: finished.backup, cutAt: new Date(Date.now() + 5000).toISOString() };
  await pipeline.refreshBranchStatus(finished.task);
  assert.equal(finished.head(), finished.old);
});

test('boot: a resolution cut in any of its states keeps when it was last alive, and that time never grows', () => {
  const w = world();
  for (const state of ['resolving_conflicts', 'testing']) {
    Object.assign(w.task, { state, conflictRun: { status: 'resolving', from: 'pr_draft', restore: { head: 'a', backup: 'b' } }, updatedAt: '2026-12-01T00:00:00.000Z' });
    store.persist(w.task);
    store.flush();
    const boot = () => { const s = new store.constructor(); return Object.values(s.tasks).find((t) => t.issue === w.task.issue); };
    const t = boot();
    assert.deepEqual([t.conflictRun.status, t.conflictRun.restore.cutAt], ['interrupted', '2026-12-01T00:00:00.000Z'], state);
    assert.equal(boot().conflictRun.restore.cutAt, t.conflictRun.restore.cutAt);
  }
});
