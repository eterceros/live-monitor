// «Rebase + squash»: the sync that rebases, what is refused, and who signs and writes the message.
// Set-up and helpers: `rewrite-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './teardown.mjs';
import {
  wt, bringMain, isPublished, checkRewrite, draftRewriteMessage, runRewrite, rewriteHooks, M,
  world, refusedWith,
} from './rewrite-world.mjs';

// --- the sync ---------------------------------------------------------------------

test('sync of an unpublished branch rebases: commits, authors and dates kept, no merge commit, nothing pushed', async () => {
  const w = world();
  w.mainMoves('new.txt', 'from main\n');
  const old = w.head();
  Object.assign(w.task, { fixedAt: old, e2ePassedAt: old });
  const dates = w.git(['log', '--format=%an %at %s', 'origin/main..HEAD']);
  assert.equal((await bringMain(w.task)).merged, true);
  assert.equal(w.merges(), 0);
  assert.equal(w.git(['log', '--format=%an %at %s', 'origin/main..HEAD']), dates);
  assert.equal(w.git(['merge-base', 'HEAD', 'origin/main']), w.main());
  assert.equal(w.remote(), null);
  assert.equal(w.task.fixedAt, w.head());
  assert.equal(w.task.e2ePassedAt, null);
  assert.deepEqual(w.backups(), [old]);
  assert.equal((await bringMain(w.task)).behind, 0);
});

test('sync: commits that fight each other on the way become one, with the files the merge would have', async () => {
  // The first commit conflicts with main; the second undoes the clash.
  const w = world({ commits: [] });
  w.commit('feat: a', 'shared.txt', 'one\nMINE\nthree\n');
  w.commit('fix: b', 'shared.txt', 'one\nTHEIRS\nthree\n');
  w.commit('feat: c', 'mine.txt', 'c\n');
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  assert.equal((await bringMain(w.task)).merged, true);
  assert.equal(w.own(), 1);
  assert.equal(w.read('mine.txt'), 'c\n');
  assert.match(w.git(['log', '-1', '--format=%B']), /feat: a[\s\S]*fix: b[\s\S]*feat: c/);
});

test('sync of a published branch still merges, with a PR or with only the branch on origin', async () => {
  for (const pr of [true, false]) {
    const w = world();
    if (pr) w.publish(); else w.push();
    assert.equal(await isPublished(w.task), true);
    w.mainMoves('new.txt', 'from main\n');
    assert.equal((await bringMain(w.task)).merged, true);
    assert.equal(w.merges(), 1);
  }
});

test('sync with another branch checked out: refused, and neither branch moves', async () => {
  for (const other of ['branch', 'detached']) {
    const w = world();
    const old = w.head();
    if (other === 'branch') {
      w.git(['checkout', '-b', 'chat/other']);
      w.commit('chat: published', 'chat.txt', 'x\n');
      w.git(['push', 'origin', 'chat/other']);
    } else w.git(['checkout', '--detach']);
    const theirs = w.head();
    w.mainMoves('new.txt', 'from main\n');
    const r = await bringMain(w.task);
    assert.deepEqual([r.merged, r.blocked], [false, `the worktree is not on ${w.branch}`], other);
    assert.deepEqual([w.head(), w.git(['rev-parse', w.branch]), w.backups()], [theirs, old, []], other);
  }
});

test('published or not: git that cannot answer counts as published', async () => {
  assert.equal(await wt.branchOnOrigin(M, tempDir('hfsmon-norepo-'), 'x'), true);
  const w = world();
  assert.equal(await isPublished(w.task), false);
});

// --- refusals ------------------------------------------------------------------------

test('refused, touching nothing: origin ahead, others\' commits, stacked branches or PRs, unsaved work, busy, finished, moving', async () => {
  const check = async (w, code) => {
    const at = w.head();
    await assert.rejects(checkRewrite(w.task), refusedWith(code));
    await assert.rejects(runRewrite(w.task, { message: 'x', head: at, remoteSha: null, confirmPublished: true }), refusedWith(code));
    assert.equal(w.head(), at);
    assert.deepEqual(w.backups(), []);
  };
  const ahead = world(); ahead.publish(); ahead.outsiderPushes(); await check(ahead, 'origin_ahead');
  const foreign = world(); foreign.publish(); foreign.outsiderPushes(); foreign.git(['pull', '--ff-only', 'origin', foreign.branch]); await check(foreign, 'foreign_commits');
  const stacked = world(); stacked.git(['branch', 'feat/on-top']); await check(stacked, 'stacked');
  const pr = world(); pr.publish(); rewriteHooks.openPrsInto = async () => [12]; await check(pr, 'stacked');
  rewriteHooks.openPrsInto = async () => { throw new Error('offline'); }; await check(pr, 'github_down');
  rewriteHooks.openPrsInto = async () => [];
  const dirty = world(); dirty.write('mine.txt', 'unsaved\n'); await check(dirty, 'dirty'); assert.equal(dirty.read('mine.txt'), 'unsaved\n');
  const staged = world(); staged.write('fixture.txt', 'x\n'); staged.git(['add', 'fixture.txt']); await check(staged, 'dirty');
  const empty = world({ commits: [] }); await check(empty, 'nothing');
  const detached = world(); detached.git(['checkout', '--detach']); await check(detached, 'other_branch');
  const busy = world(); busy.task.demoBusy = true; await check(busy, 'busy');
  const chat = world(); chat.task.chats[0].busy = true; await check(chat, 'busy');
  const working = world(); working.task.state = 'fixing'; await check(working, 'busy');
  const done = world(); done.task.state = 'done'; await check(done, 'finished');
  const merged = world(); merged.publish(); merged.task.prs[0].state = 'MERGED'; await check(merged, 'finished');
  const moving = world(); moving.task.moving = { step: 'push' }; await check(moving, 'moving');
});

test('a branch that changed after the dialog opened is refused', async () => {
  const w = world();
  const c = await checkRewrite(w.task);
  w.commit('late', 'late.txt', 'x\n');
  await assert.rejects(runRewrite(w.task, { message: 'x', head: c.head, remoteSha: null }), refusedWith('moved'));
});

test('somebody else\'s commit on an unpublished branch: the person signs, they are a co-author', async () => {
  const w = world();
  w.write('ann.txt', 'x\n'); w.git(['add', '.']);
  w.git(['commit', '-m', 'ann: hers', '--author=Ann <ann@x.com>']);
  await w.run();
  assert.equal(w.git(['log', '-1', '--format=%an']), 'Me');
  assert.match(w.git(['log', '-1', '--format=%B']), /\nCo-Authored-By: Ann <ann@x\.com>$/);
});

// --- the agent's message ---------------------------------------------------------------

test('the agent writes the message without tools; when it fails the commits\' own are used', async () => {
  const w = world();
  let seen;
  rewriteHooks.runClaude = async (o) => { seen = o; return { resultText: '<commit>\nfeat: summary\n\nAll of it.\n</commit>' }; };
  const good = await draftRewriteMessage(w.task);
  assert.deepEqual(seen.tools, []);
  assert.match(seen.prompt, /fix: two/);
  assert.match(seen.prompt, /mine\.txt/);
  assert.deepEqual(good, { message: `feat: summary\n\nAll of it.\n\nRefs #${w.task.issue}`, written: true });
  rewriteHooks.runClaude = async () => { throw new Error('quota'); };
  const bad = await draftRewriteMessage(w.task);
  assert.equal(bad.written, false);
  assert.match(bad.message, /^feat: one/);
});
