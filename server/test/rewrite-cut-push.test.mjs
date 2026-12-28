// «Rebase + squash»: a rewrite cut before its push, a branch that cannot be put back, and when the task is free.
// Set-up and helpers: `rewrite-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  wt, store, keyOf, pipeline, conflictHooks, carryMarks, checkRewrite, runRewrite, M, world,
  settled, refusedWith, resolver,
} from './rewrite-world.mjs';

/** A published branch as a crash between moving it and the forced push leaves it: what the board had on disk is put back. */
async function cutRewrite() {
  const w = world();
  w.publish();
  const old = w.head();
  let saved;
  writeFileSync(path.join(w.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const flush = store.flush;
  store.flush = function (...a) { saved ??= structuredClone(w.task.conflictRun); return flush.apply(this, a); };
  try { await assert.rejects(w.run(), refusedWith('push_failed')); } finally { store.flush = flush; }
  assert.equal(w.task.conflictRun, null, 'a branch put back leaves nothing pending');
  writeFileSync(path.join(w.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const next = saved.restore.pushing;
  await wt.moveBranchTo(M, w.wt, next);
  w.task.conflictRun = saved;
  w.task.fixedAt = old;
  return { ...w, old, next };
}

test('a restart between the rewrite and its push: the next check or button finishes it with the same lease', async () => {
  const actions = {
    poll: (w) => pipeline.refreshBranchStatus(w.task),
    dialog: (w) => checkRewrite(w.task),
    push: (w) => pipeline.pushNow(w.task.id ?? `${w.task.project}#${w.task.issue}`),
  };
  for (const [name, act] of Object.entries(actions)) {
    const w = await cutRewrite();
    w.task.chats[0].busy = true;
    await pipeline.refreshBranchStatus(w.task, { includeBusy: true });
    assert.deepEqual([w.remote(), w.head()], [w.old, w.next], `${name}: it waits for the chat`);
    w.task.chats[0].busy = false;
    await act(w);
    assert.deepEqual([w.remote(), w.head()], [w.next, w.next], name);
    assert.equal(w.task.conflictRun.restore, null, name);
    assert.equal(w.task.fixedAt, w.next, name);
  }
});

test('a cut rewrite is never forced on an origin that moved, refuses it, or that the task may not reach: the branch goes back', async () => {
  const moved = await cutRewrite();
  const theirs = moved.outsiderPushes();
  await pipeline.refreshBranchStatus(moved.task);
  assert.deepEqual([moved.remote(), moved.head(), moved.task.conflictRun.restore], [theirs, moved.old, null]);

  const refused = await cutRewrite();
  writeFileSync(path.join(refused.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await pipeline.refreshBranchStatus(refused.task);
  assert.deepEqual([refused.remote(), refused.head(), refused.task.conflictRun.restore], [refused.old, refused.old, null]);

  const held = await cutRewrite();
  Object.assign(held.task, { prNumber: null, prs: [], state: 'local_ready', localReady: { at: 'x', publish: false } });
  await pipeline.refreshBranchStatus(held.task);
  assert.deepEqual([held.remote(), held.head(), held.task.conflictRun.restore], [held.old, held.old, null]);

  const later = await cutRewrite();
  const mine = later.commit('later', 'later.txt', 'x\n');
  await pipeline.refreshBranchStatus(later.task);
  assert.deepEqual([later.remote(), later.head(), later.task.conflictRun.restore], [later.old, mine, null]);
});

test('carryMarks: only what was recorded on the replaced commit moves, and what a reviewer saw never does', () => {
  const task = { fixedAt: 'a', e2ePassedAt: 'z', demoAt: 'a', qa: { passedAt: 'a', ranAtHead: 'y' }, changeRequests: [{ reviewedAt: 'a' }], chats: [{ lastSeenSha: 'a' }] };
  carryMarks(task, 'a', 'b', { same: true });
  assert.deepEqual([task.fixedAt, task.e2ePassedAt, task.demoAt, task.qa.passedAt, task.qa.ranAtHead, task.changeRequests[0].reviewedAt, task.chats[0].lastSeenSha], ['b', 'z', 'b', 'b', 'y', 'a', 'b']);
  carryMarks(task, 'b', 'c', { same: false });
  assert.deepEqual([task.fixedAt, task.e2ePassedAt, task.demoAt, task.qa.passedAt], ['c', null, 'b', 'b']);
});

test('while the rewrite runs the task is busy for everybody else, and free afterwards', async () => {
  const w = world();
  w.publish();
  const c = await checkRewrite(w.task);
  const doing = runRewrite(w.task, { message: 'feat: x', head: c.head, remoteSha: c.remoteSha, confirmPublished: true });
  assert.equal(pipeline.gitBusyReason(w.task), 'the task is working');
  await assert.rejects(pipeline.pushNow(w.task.id ?? `${w.task.project}#${w.task.issue}`), /the task is working/);
  await assert.rejects(runRewrite(w.task, { message: 'y', head: c.head }), refusedWith('busy'));
  await doing;
  assert.equal(pipeline.gitBusyReason(w.task), null);
  assert.equal(w.remote(), w.head());
});

test('a branch that could not be put back claims nothing', async () => {
  const w = world({ branchFile: 'shared.txt' });
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  const old = w.head();
  Object.assign(w.task, { fixedAt: old, e2ePassedAt: old });
  conflictHooks.runClaude = async () => ({ ok: true, resultText: '', toolCounts: {} });
  conflictHooks.rollbackRebase = async () => false;
  await w.run();
  const until = Date.now() + 5 * 60_000;
  while (w.task.conflictRun.status === 'resolving' && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual([w.task.fixedAt, w.task.e2ePassedAt], [null, null]);
  assert.ok(w.task.conflictRun.restore.backup, 'the next check tries again');
  await settled(w.task);
});

test('a push that failed and a branch that could not be put back: the next check puts it back and never pushes', async () => {
  const deny = (w, line = '') => writeFileSync(path.join(w.origin, 'hooks', 'pre-receive'), `#!/bin/sh\n${line}\nexit 1\n`, { mode: 0o755 });
  const allow = (w) => writeFileSync(path.join(w.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const w = world();
  w.publish();
  const old = w.head();
  // The refused push leaves the index locked, so `git reset` cannot go back.
  const lock = w.git(['rev-parse', '--path-format=absolute', '--git-path', 'index.lock']);
  deny(w, `: > "${lock.replaceAll('\\', '/')}"`);
  await assert.rejects(w.run(), refusedWith('not_restored'));
  assert.notEqual(w.head(), old);
  rmSync(lock);
  allow(w);
  await pipeline.refreshBranchStatus(w.task);
  assert.deepEqual([w.remote(), w.head(), w.task.conflictRun.restore], [old, old, null]);

  // The same after a conflict, where the push is the resolution's.
  const z = world({ branchFile: 'shared.txt' });
  z.publish();
  z.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  const was = z.head();
  conflictHooks.runClaude = resolver(z);
  conflictHooks.rollbackRebase = async () => { allow(z); return false; };
  deny(z);
  await z.run();
  await settled(z.task);
  // The end of the resolution measures the branch by itself, and may be the one that puts it back.
  const until = Date.now() + 5 * 60_000;
  while (z.task.conflictRun.restore && Date.now() < until) {
    await pipeline.refreshBranchStatus(z.task);
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual([z.remote(), z.head(), z.task.conflictRun.restore], [was, was, null]);
});

test('every way out of a rewrite or a restore tells the boards the task is free', async () => {
  const w = world();
  const heard = [];
  const listen = (t) => { if (t === w.task) heard.push(pipeline.isRunning(keyOf(t))); };
  store.on('task', listen);
  try {
    await assert.rejects(w.run({ head: 'other' }), refusedWith('moved'));
    assert.equal(heard.at(-1), false, 'refused');
    heard.length = 0;
    const head = w.head();
    w.task.conflictRun = { status: 'interrupted', from: 'pr_draft', restore: { head, backup: 'b' } };
    await pipeline.restoreInterruptedRebase(w.task);
    assert.deepEqual([heard.includes(true), heard.at(-1)], [true, false], 'restored');
    heard.length = 0;
    await w.run();
    assert.deepEqual([heard.includes(true), heard.at(-1)], [true, false], 'rewritten');
  } finally { store.off('task', listen); }
});
