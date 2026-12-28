import './isolate.mjs';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, cpSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';

const wt = await import('../src/worktree.js');
const { LocalMachine } = await import('../src/machine.js');
const { store } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
const { saveProjects } = await import('../src/projects.js');
const { keyOf } = await import('../src/keys.js');
const pipeline = await import('../src/pipeline.js');
const { conflictHooks, pushGate, bringMain, isPublished, carryMarks } = pipeline;
const { checkRewrite, draftRewriteMessage, runRewrite, rewriteHooks } = await import('../src/rewrite.js');
const msg = await import('../src/squashmessage.js');

// Real git throughout: a local bare origin, the project's checkout, a worktree
// of it per task, and a second clone that plays everybody else.
const M = new LocalMachine('test');
let n = 9900;

// Git's own configuration for every process here, the board's included: no signing, no CRLF.
const home = tempDir('hfsmon-rewrite-seed-');
process.env.GIT_CONFIG_GLOBAL = path.join(home, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Me\n\temail = me@example.com\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n');
const run = (args, cwd) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

// Built once and copied: spawning git is what this file spends its time on.
{
  const at = (d) => path.join(home, d);
  mkdirSync(at('origin.git'));
  run(['init', '--bare', '.'], at('origin.git'));
  run(['clone', '../origin.git', 'repo'].map((a) => (a === '../origin.git' ? at('origin.git') : a)), home);
  writeFileSync(path.join(at('repo'), 'shared.txt'), 'one\ntwo\nthree\n');
  writeFileSync(path.join(at('repo'), 'fixture.txt'), 'generated\n');
  run(['add', '.'], at('repo'));
  run(['commit', '-m', 'seed'], at('repo'));
  run(['push', '-u', 'origin', 'main'], at('repo'));
  run(['clone', at('origin.git'), 'other'], home);
  for (const d of ['repo', 'other']) run(['remote', 'set-url', 'origin', '../origin.git'], at(d));
  run(['config', 'user.name', 'Other'], at('other'));
  run(['config', 'user.email', 'other@example.com'], at('other'));
}

/** The projects of the running test: a test can have more than one world. */
let projects = [];
function world({ branchFile = 'mine.txt', commits = ['feat: one', 'fix: two\n\nWhy two.', 'fix: three'] } = {}) {
  n += 1;
  const root = tempDir('hfsmon-rewrite-');
  const at = (d) => path.join(root, d);
  const git = (args, cwd = at('wt')) => run(args, cwd);
  for (const d of ['origin.git', 'repo', 'other']) cpSync(path.join(home, d), at(d), { recursive: true });
  const write = (dir, f, text) => { mkdirSync(path.dirname(path.join(at(dir), f)), { recursive: true }); writeFileSync(path.join(at(dir), f), text); };
  const branch = `fix/${n}-thing`;
  git(['worktree', 'add', '-b', branch, at('wt'), 'origin/main'], at('repo'));
  const w = {
    root, branch, git, wt: at('wt'), origin: at('origin.git'),
    write: (f, text) => write('wt', f, text),
    read: (f) => readFileSync(path.join(at('wt'), f), 'utf8'),
    commit: (m, f, text) => { write('wt', f, text); git(['add', f]); git(['commit', '-m', m]); return git(['rev-parse', 'HEAD']); },
    mainMoves: (f, text) => { git(['checkout', 'main'], at('other')); write('other', f, text); git(['add', '.'], at('other')); git(['commit', '-m', `main: ${f}`], at('other')); git(['push', 'origin', 'main'], at('other')); git(['fetch', 'origin']); },
    outsiderPushes: () => { git(['fetch', 'origin'], at('other')); git(['checkout', '-B', branch, `origin/${branch}`], at('other')); write('other', 'theirs.txt', 'x\n'); git(['add', '.'], at('other')); git(['commit', '-m', 'their work'], at('other')); git(['push', 'origin', branch], at('other')); return git(['rev-parse', 'HEAD'], at('other')); },
    push: () => git(['push', '-u', 'origin', branch]),
    head: () => git(['rev-parse', 'HEAD']),
    remote: () => git(['ls-remote', 'origin', `refs/heads/${branch}`]).split(/\s/)[0] || null,
    own: () => Number(git(['rev-list', '--count', 'origin/main..HEAD'])),
    merges: () => Number(git(['rev-list', '--merges', '--count', 'HEAD'])),
    main: () => git(['rev-parse', 'origin/main']),
    status: () => git(['status', '--porcelain']),
    backups: () => git(['for-each-ref', '--format=%(objectname)', `refs/board-backup/${branch}/`]).split('\n').filter(Boolean),
  };
  commits.forEach((m, i) => w.commit(m, branchFile, `${branchFile === 'shared.txt' ? 'one\nMINE' : 'mine'} ${i}\nthree\n`));
  const project = `p${n}`;
  projects.push({ id: project, name: project, repo: `o/${project}`, repoPath: at('repo'), worktreeRoot: root, baseBranch: 'main', assignee: 'me', reviewer: null, overrides: { e2e: null, stack: null } });
  saveProjects(projects);
  w.task = store.addTask({ number: n, title: 'The thing', labels: [], url: `https://x/${n}`, closed: false }, project);
  Object.assign(w.task, { state: 'pr_draft', branch, worktreePath: at('wt') });
  w.task.chats[0].sessionId = 's';
  w.publish = () => { w.push(); w.task.prNumber = 5; w.task.prs = [{ number: 5, state: 'DRAFT', url: 'u' }]; };
  w.run = async (body = {}) => { const c = await checkRewrite(w.task); return runRewrite(w.task, { message: c.message, head: c.head, remoteSha: c.remoteSha, confirmPublished: true, ...body }); };
  return w;
}

const real = { ...rewriteHooks };
const realConflict = { ...conflictHooks };
const realHeld = pushGate.held;
before(() => settings.update({ autoStart: false }));
beforeEach(() => {
  projects = [];
  // A conflict left by an earlier test, whose project is gone, would stop the tick before it reaches this one's.
  for (const t of store.all()) t.branchStatus = null;
  Object.assign(rewriteHooks, real, { openPrsInto: async () => [], currentLogin: async () => 'me' });
  Object.assign(conflictHooks, realConflict, {
    getIssue: async (issue) => ({ number: issue, title: 'Issue', body: 'x' }), testPhase: async () => {},
  });
});
after(() => { pushGate.held = realHeld; Object.assign(rewriteHooks, real); Object.assign(conflictHooks, realConflict); saveProjects([]); });
const settled = async (task) => {
  // Dozens of git processes: on a busy Windows machine that is minutes, not seconds.
  const until = Date.now() + 10 * 60_000;
  while (Date.now() < until && task.state === 'resolving_conflicts') await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 50));
};
const refusedWith = (code) => (e) => { assert.equal(e.code, code, e.message); assert.equal(e.status, 409); return true; };
/** A session that resolves `shared.txt` with a rebase, as the prompt asks. */
const resolver = (w, { finish = true, text = 'one\nBOTH\nthree\n' } = {}) => async (o) => {
  w.prompt = o.prompt;
  try { w.git(['rebase', 'origin/main']); } catch { /* it stops at the conflict */ }
  w.write('shared.txt', text);
  if (finish) { w.git(['add', 'shared.txt']); w.git(['-c', 'core.editor=true', 'rebase', '--continue']); }
  return { ok: true, resultText: 'Done.\n- `shared.txt`: kept both', sessionId: 's', toolCounts: {} };
};

// --- the message ----------------------------------------------------------------

test('message: the issue reference stays and every co-author appears once, in one block at the end', () => {
  const messages = ['feat: a\n\nCloses #7\n\nCo-Authored-By: Ann <ANN@x.com>', 'fix: b\n\nCo-authored-by: ann <ann@x.com>\nCo-Authored-By: Bob <b@x.com>'];
  const m = msg.completeMessage('feat: all\n\nThe work.\n\nCo-Authored-By: Bob <b@x.com>', { messages, issue: 7, coAuthors: [{ name: 'Eve', email: 'e@x.com' }] });
  assert.equal(m, 'feat: all\n\nThe work.\n\nCloses #7\n\nCo-Authored-By: Bob <b@x.com>\nCo-Authored-By: Ann <ANN@x.com>\nCo-Authored-By: Eve <e@x.com>');
  assert.equal(msg.completeMessage(m, { messages, issue: 7 }), m, 'a second pass changes nothing');
  assert.match(msg.completeMessage('feat: x', { messages: ['feat: x #70'], issue: 7 }), /\n\nRefs #7$/, '#70 is not #7');
  assert.match(msg.combineMessages(['feat: a\n\nWhy.', 'fix: b\n\nMore.'], { issue: 7 }), /^feat: a\n\nWhy\.\n\n- fix: b\n {2}More\.\n\nRefs #7$/);
  assert.equal(msg.parseMessage('Here:\n<commit>\nfix: a\n\nbody\n</commit>'), 'fix: a\n\nbody');
  assert.equal(msg.parseMessage('no tags'), null);
});

// --- unpublished ----------------------------------------------------------------

test('unpublished, base not moved: one commit with the same files, both dates now, author the person, nothing pushed', async () => {
  const w = world();
  const before_ = w.head();
  w.git(['commit', '--amend', '--no-edit', '--date=2020-01-01T00:00:00Z']);
  const old = w.head();
  Object.assign(w.task, { fixedAt: old, e2ePassedAt: old, demoAt: old, qa: { passedAt: old, ranAtHead: old } });
  const tree = w.git(['rev-parse', 'HEAD^{tree}']);
  const r = await w.run();
  assert.notEqual(old, before_);
  assert.equal(r.head, w.head());
  assert.equal(w.own(), 1);
  assert.equal(w.git(['rev-parse', 'HEAD^']), w.main());
  assert.equal(w.git(['rev-parse', 'HEAD^{tree}']), tree);
  const [author, email, a, c] = w.git(['log', '-1', '--format=%an|%ae|%at|%ct']).split('|');
  assert.deepEqual([author, email], ['Me', 'me@example.com']);
  assert.equal(a, c);
  assert.ok(Math.abs(Date.now() / 1000 - Number(a)) < 60);
  assert.match(w.git(['log', '-1', '--format=%B']), new RegExp(`Refs #${w.task.issue}`));
  assert.deepEqual(w.backups(), [old]);
  assert.equal(w.remote(), null, 'nothing reached origin');
  for (const v of [w.task.fixedAt, w.task.e2ePassedAt, w.task.demoAt, w.task.qa.passedAt, w.task.qa.ranAtHead]) assert.equal(v, r.head);
  assert.equal(w.task.state, 'pr_draft');
  assert.equal(w.git(['rev-parse', '--abbrev-ref', 'HEAD']), w.branch);
});

const rewriteLine = (w) => w.task.log.findLast((l) => /rebase \+ squash/.test(l.line)).line;
test('base not moved: the log claims the tests only when they passed on the last commit', async () => {
  const w = world();
  w.task.e2ePassedAt = w.head();
  await w.run();
  assert.match(rewriteLine(w), /the files are the same; the branch/, 'a project with no tests claims none');

  projects.at(-1).overrides = { ...projects.at(-1).overrides, e2e: { testCommand: 'npm test' } };
  saveProjects(projects);
  await w.run();
  assert.match(rewriteLine(w), /what was tested still holds/);

  const passed = w.task.e2ePassedAt;
  w.write('later.txt', 'never tested\n');
  w.git(['add', 'later.txt']);
  w.git(['commit', '-m', 'feat: later']);
  await w.run();
  const line = rewriteLine(w);
  assert.doesNotMatch(line, /still holds/);
  assert.match(line, /the tests had not passed on the last commit, so they are still needed/);
  assert.equal(w.task.e2ePassedAt, passed, 'the old pass is not moved to the new commit');
  assert.notEqual(w.task.e2ePassedAt, w.head());
});

test('a single commit is renewed too, and the edited message is the one committed, with the reference put back', async () => {
  const w = world({ commits: [`feat: only\n\nCloses #${n + 1}`] });
  const old = w.head();
  await w.run({ message: 'feat: written by me\n\n# not a comment' });
  assert.notEqual(w.head(), old);
  assert.equal(w.own(), 1);
  assert.equal(w.git(['log', '-1', '--format=%B']), `feat: written by me\n\n# not a comment\n\nCloses #${w.task.issue}`);
});

test('base moved: on top of it, tests not claimed any more, and regenerated files left as they were', async () => {
  const w = world();
  w.mainMoves('new.txt', 'from main\n');
  w.write('fixture.txt', 'regenerated\n');
  const old = w.head();
  Object.assign(w.task, { fixedAt: old, e2ePassedAt: old, qa: { passedAt: old } });
  await w.run();
  assert.equal(w.own(), 1);
  assert.equal(w.git(['rev-parse', 'HEAD^']), w.main());
  assert.equal(w.read('new.txt'), 'from main\n');
  assert.equal(w.read('fixture.txt'), 'regenerated\n');
  assert.equal(w.task.fixedAt, w.head());
  assert.equal(w.task.e2ePassedAt, null);
  assert.notEqual(w.task.qa.passedAt, w.head());
});

test('a branch that merged its base before keeps the resolution of that merge', async () => {
  const w = world({ branchFile: 'shared.txt', commits: ['feat: mine'] });
  w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  try { w.git(['merge', 'origin/main']); } catch { /* conflict */ }
  w.write('shared.txt', 'one\nBOTH\nthree\n');
  w.git(['commit', '-am', 'Merge']);
  w.mainMoves('later.txt', 'later\n');
  await w.run();
  assert.equal(w.own(), 1);
  assert.equal(w.merges(), 0);
  assert.equal(w.read('shared.txt'), 'one\nBOTH\nthree\n');
  assert.equal(w.read('later.txt'), 'later\n');
});

test('a second rewrite keeps the first backup', async () => {
  const w = world();
  const first = w.head();
  await w.run();
  const second = w.head();
  await w.run({ message: 'feat: again' });
  assert.deepEqual(w.backups().sort(), [first, second].sort());
});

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
