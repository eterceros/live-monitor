// «Rebase + squash» where `rewrite-*.test.mjs` does not go: signing with no key,
// an upgrade waiting, what the PR watcher makes of the forced push, an approved
// PR, a task on a runner, and «Ready locally» turned off in the middle of one.
// Real git against a local bare origin; GitHub is a fake `gh`.
import { DATA_DIR } from './isolate.mjs';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, cpSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempDir } from './teardown.mjs';
import { installFakeGh } from './fake-gh.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';
// Read once, on the first question. Never handed to `resumeOnBoot`, which would arm it.
writeFileSync(path.join(DATA_DIR, 'upgrade.json'), JSON.stringify({ id: 'u-1', state: 'waiting', steps: [], runners: {}, logTail: [] }));

const wt = await import('../src/worktree.js');
const { config } = await import('../src/config.js');
const { LocalMachine, registerRunnerClient } = await import('../src/machine.js');
const { RunnerMachine } = await import('../src/runner-client.js');
const { createRunner } = await import('../src/runner/app.js');
const { store } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
const { saveProjects } = await import('../src/projects.js');
const { keyOf } = await import('../src/keys.js');
const upgrade = await import('../src/upgrade.js');
const pipeline = await import('../src/pipeline.js');
const { conflictHooks, bringMain, feedbackHooks, reviewTrustHooks, turnLocalReadyOff, publishHooks, pipelineHooks } = pipeline;
const { screenHooks } = await import('../src/riskscreen.js');
const { watchOnce, watchHooks, forgetWatched } = await import('../src/prwatch.js');
const { checkRewrite, draftRewriteMessage, runRewrite, rewriteHooks } = await import('../src/rewrite.js');

const M = new LocalMachine('test');
const home = tempDir('hfsmon-scenarios-seed-');
process.env.GIT_CONFIG_GLOBAL = path.join(home, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Me\n\temail = me@example.com\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n');
const run = (args, cwd) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
{
  const at = (d) => path.join(home, d);
  mkdirSync(at('origin.git'));
  run(['init', '--bare', '.'], at('origin.git'));
  run(['clone', at('origin.git'), 'repo'], home);
  writeFileSync(path.join(at('repo'), 'shared.txt'), 'one\ntwo\nthree\n');
  run(['add', '.'], at('repo'));
  run(['commit', '-m', 'seed'], at('repo'));
  run(['push', '-u', 'origin', 'main'], at('repo'));
  run(['clone', at('origin.git'), 'other'], home);
  for (const d of ['repo', 'other']) run(['remote', 'set-url', 'origin', '../origin.git'], at(d));
}

// `gh` answers from a file: what GitHub says of the PR, and its reviews.
const ghState = path.join(home, 'gh.json');
process.env.FAKE_GH_STATE = ghState;
const github = (s) => writeFileSync(ghState, JSON.stringify({ head: null, decision: null, reviews: [], ...s }));
const uninstallGh = installFakeGh(tempDir('hfsmon-scenarios-gh-'), String.raw`
const s = JSON.parse(require('node:fs').readFileSync(process.env.FAKE_GH_STATE, 'utf8'));
const line = process.argv.slice(2).join(' ');
const out = (v) => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
if (/^pr view /.test(line)) out({ reviewDecision: s.decision, headRefOid: s.head });
if (/\/reviews( |$)/.test(line)) out(s.reviews);
if (/^api repos\/.*\/comments( |$)/.test(line)) out([]);
if (/^api graphql/.test(line)) out({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
process.stderr.write('fake gh: unknown call ' + line);
process.exit(1);
`);

let n = 9700;
let projects = [];
function world({ file = 'mine.txt', commits = ['feat: one', 'fix: two\n\nWhy two.', 'fix: three'], wtName = 'wt' } = {}) {
  n += 1;
  const root = tempDir('hfsmon-scenarios-');
  const at = (d) => path.join(root, d);
  const git = (args, cwd = at(wtName)) => run(args, cwd);
  for (const d of ['origin.git', 'repo', 'other']) cpSync(path.join(home, d), at(d), { recursive: true });
  const branch = `fix/${n}-thing`;
  git(['worktree', 'add', '-b', branch, at(wtName), 'origin/main'], at('repo'));
  const w = {
    root, branch, git, wt: at(wtName),
    write: (f, text) => writeFileSync(path.join(at(wtName), f), text),
    read: (f) => readFileSync(path.join(at(wtName), f), 'utf8'),
    commit: (m, f, text, extra = []) => { w.write(f, text); git(['add', f]); git(['commit', '-m', m, ...extra]); return w.head(); },
    mainMoves: (f, text) => { writeFileSync(path.join(at('other'), f), text); git(['add', '.'], at('other')); git(['commit', '-m', `main: ${f}`], at('other')); git(['push', 'origin', 'main'], at('other')); git(['fetch', 'origin']); },
    head: () => git(['rev-parse', 'HEAD']),
    tree: () => git(['rev-parse', 'HEAD^{tree}']),
    remote: () => git(['ls-remote', 'origin', `refs/heads/${branch}`]).split(/\s/)[0] || null,
    own: () => Number(git(['rev-list', '--count', 'origin/main..HEAD'])),
    main: () => git(['rev-parse', 'origin/main']),
    backups: () => git(['for-each-ref', '--format=%(objectname)', `refs/board-backup/${branch}/`]).split('\n').filter(Boolean),
  };
  commits.forEach((m, i) => w.commit(m, file, `one\nMINE ${i}\nthree\n`));
  const project = `s${n}`;
  projects.push({ id: project, name: project, repo: `o/${project}`, repoPath: at('repo'), worktreeRoot: root, baseBranch: 'main', assignee: 'me', reviewer: null, overrides: { e2e: null, stack: null } });
  saveProjects(projects);
  w.task = store.addTask({ number: n, title: 'The thing', labels: [], url: `https://x/${n}`, closed: false }, project);
  Object.assign(w.task, { state: 'pr_draft', branch, worktreePath: w.wt });
  w.task.chats[0].sessionId = 's';
  w.publish = (state = 'pr_draft') => { git(['push', '-u', 'origin', branch]); Object.assign(w.task, { state, prNumber: 5, prs: [{ number: 5, state: state === 'pr_draft' ? 'DRAFT' : 'OPEN', url: 'u' }] }); };
  w.run = async (body = {}) => { const c = await checkRewrite(w.task); return runRewrite(w.task, { message: c.message, head: c.head, remoteSha: c.remoteSha, confirmPublished: true, ...body }); };
  return w;
}

const saved = [rewriteHooks, conflictHooks, feedbackHooks, reviewTrustHooks, publishHooks, pipelineHooks, screenHooks, watchHooks].map((h) => [h, { ...h }]);
const restore = () => { for (const [h, was] of saved) Object.assign(h, was); };
before(() => settings.update({ autoStart: false, readComments: true }));
beforeEach(() => {
  projects = [];
  for (const t of store.all()) t.branchStatus = null;
  restore();
  Object.assign(rewriteHooks, { openPrsInto: async () => [], currentLogin: async () => 'me' });
  Object.assign(conflictHooks, { getIssue: async (number) => ({ number, title: 'Issue', body: 'x' }), testPhase: async () => {} });
  pipelineHooks.run = async () => { throw new Error('no run is expected'); };
});
after(() => { restore(); uninstallGh(); saveProjects([]); });

const refusedWith = (code) => (e) => { assert.equal(e.code, code, e.message); assert.equal(e.status, 409); return true; };
const settled = async (task) => {
  const until = Date.now() + 10 * 60_000;
  while (Date.now() < until && task.state === 'resolving_conflicts') await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 50));
};
/** The worktree as it was: branch, files, no rebase, and origin untouched. */
async function assertUntouched(w, old, remote) {
  assert.equal(w.head(), old);
  assert.equal(w.git(['symbolic-ref', '--short', 'HEAD']), w.branch);
  assert.equal(w.git(['status', '--porcelain']), '');
  assert.equal(await wt.rebaseInProgress(M, w.wt), false);
  assert.equal(w.remote(), remote);
  assert.equal(pipeline.gitBusyReason(w.task), null);
}

// First in the file: the waiting job is cancelled at its end.
test('scenario 74: an upgrade waiting for the board to be idle refuses all three calls, and touches nothing', async () => {
  const w = world();
  w.publish();
  const old = w.head();
  assert.equal(upgrade.upgradeHoldsNewWork(), true);
  try {
    let asked = false;
    rewriteHooks.runClaude = async () => { asked = true; };
    for (const call of [
      () => checkRewrite(w.task),
      () => draftRewriteMessage(w.task),
      () => runRewrite(w.task, { message: 'feat: x', head: old, remoteSha: old, confirmPublished: true }),
    ]) await assert.rejects(call(), (e) => refusedWith('busy')(e) && /waiting to upgrade/.test(e.message));
    assert.equal(asked, false);
    await assertUntouched(w, old, old);
    assert.deepEqual(w.backups(), []);
  } finally { upgrade.cancelUpgrade(); }
  await w.run();
  assert.equal(w.own(), 1, 'free again once it is cancelled');
});

/** Signing on, with a signer that does `body` instead. */
function signsWith(w, body) {
  const signer = path.join(w.root, 'signer.sh');
  writeFileSync(signer, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  w.git(['config', 'gpg.program', signer.replaceAll('\\', '/')]);
  w.git(['config', 'commit.gpgsign', 'true']);
}
const NO_KEY = 'cat >/dev/null\necho "gpg: signing failed: No secret key" >&2\nexit 2';

test('scenario 67: signing on with no key: it fails, and the branch, its marks and origin stay as they were', async () => {
  const w = world();
  w.publish();
  const old = w.head();
  Object.assign(w.task, { fixedAt: old, e2ePassedAt: old });
  signsWith(w, NO_KEY);
  await assert.rejects(w.run(), /commit-tree failed/);
  await assertUntouched(w, old, old);
  assert.deepEqual([w.task.fixedAt, w.task.e2ePassedAt, w.task.conflictRun ?? null], [old, old, null]);
  w.git(['config', 'commit.gpgsign', 'false']);
  await w.run();
  assert.equal(w.own(), 1, 'the next click works');
});

test('scenario 67: a signer that waits for a passphrase is cut by the timeout', async () => {
  const w = world();
  w.publish();
  const old = w.head();
  signsWith(w, 'cat >/dev/null\nsleep 60');
  // The real limit is shortened here, and only for the call that signs.
  const { exec } = LocalMachine.prototype;
  let limit = null;
  LocalMachine.prototype.exec = function (file, args, opts) {
    if (!args.includes('commit-tree')) return exec.call(this, file, args, opts);
    limit = opts.timeoutMs;
    assert.ok(args.includes('-S'));
    return exec.call(this, file, args, { ...opts, timeoutMs: 2000 });
  };
  const from = Date.now();
  try { await assert.rejects(w.run(), /commit-tree failed/); } finally { LocalMachine.prototype.exec = exec; }
  assert.ok(limit > 0 && limit <= 2 * 60_000, `the board gives it ${limit} ms`);
  assert.ok(Date.now() - from < 45_000, 'it did not wait for the signer');
  await assertUntouched(w, old, old);
});

test('scenario 67: with a conflict, signing that fails before or in the middle of the rebase leaves none half-done', async () => {
  for (const when of ['before', 'during']) {
    const w = world({ file: 'shared.txt' });
    w.publish();
    w.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
    const old = w.head();
    if (when === 'before') signsWith(w, NO_KEY);
    let half = null;
    conflictHooks.runClaude = async () => {
      signsWith(w, NO_KEY);
      try { w.git(['rebase', 'origin/main']); } catch { /* the conflict */ }
      w.write('shared.txt', 'one\nBOTH\nthree\n');
      w.git(['add', 'shared.txt']);
      try { w.git(['-c', 'core.editor=true', 'rebase', '--continue']); } catch { /* the signature */ }
      half = await wt.rebaseInProgress(M, w.wt);
      return { ok: true, resultText: '', sessionId: 's', toolCounts: {} };
    };
    await w.run();
    await settled(w.task);
    assert.equal(half, when === 'before' ? null : true, when);
    assert.equal(w.task.conflictRun.status, 'needs_attention', when);
    await assertUntouched(w, old, old);
    assert.deepEqual(w.backups(), [old], when);
    assert.equal(w.task.conflictRun.restore, null, when);
    assert.equal(w.task.state, 'pr_draft', when);
  }
});

test('scenario 79: the watcher reads the PR after the forced push and starts nothing; what a reviewer saw keeps its commit', async () => {
  const w = world();
  w.publish('waiting_approval');
  const old = w.head();
  const review = { id: 71, state: 'CHANGES_REQUESTED', body: 'rename it', user: { login: 'ann', type: 'User' }, submitted_at: '2026-12-01T10:00:00Z', commit_id: old, html_url: 'r71' };
  const comment = { kind: 'issue', id: 1, author: 'ann', body: 'hello', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z' };
  let reads = 0;
  feedbackHooks.read = async () => { reads += 1; return [comment]; };
  feedbackHooks.login = async () => 'me';
  reviewTrustHooks.trusted = async () => true;
  screenHooks.query = async () => ({ resultText: JSON.stringify({ risk: 'none', reasons: [], quote: '' }) });
  let started = 0;
  pipelineHooks.runChangeRequest = async () => { started += 1; };
  let stamp = 'before';
  watchHooks.tasks = () => [w.task];
  watchHooks.activity = async (asked) => new Map(asked.map((a) => [a.key, stamp]));
  forgetWatched();

  github({ head: old, decision: 'CHANGES_REQUESTED', reviews: [review] });
  assert.equal(await watchOnce(), 1);
  assert.equal(w.task.changeRequests.length, 1, 'the review from before is on record');
  Object.assign(w.task, { fixedAt: old, e2ePassedAt: old });

  const { head } = await w.run();
  assert.equal(w.remote(), head);
  // GitHub moves the PR's date and head with the push.
  stamp = 'after';
  github({ head, decision: 'CHANGES_REQUESTED', reviews: [review] });
  assert.equal(await watchOnce(), 1, 'the push made it read the PR again');
  await pipeline.refreshBranchStatus(w.task, { force: true });

  assert.equal(reads, 2);
  assert.equal(w.task.changeRequests.length, 1, 'no new request');
  assert.deepEqual([w.task.changeRequests[0].status, w.task.activeChangeRequest ?? null, started], ['pending', null, 0]);
  assert.equal(w.task.state, 'waiting_approval');
  assert.equal(w.task.phase ?? null, null);
  assert.deepEqual([w.task.branchStatus.behind, w.task.branchStatus.unpushed], [0, 0]);
  // The board's own marks follow the commit; the reviewer's do not.
  assert.deepEqual([w.task.fixedAt, w.task.e2ePassedAt], [head, head]);
  assert.deepEqual([w.task.changeRequests[0].reviewedAt, w.task.changeRequests[0].commitId ?? old], [old, old]);
});

test('scenario 80: an approved PR, in «ready» and in «waiting_approval», needs the explicit confirmation', async () => {
  for (const state of ['ready', 'waiting_approval']) {
    const w = world();
    w.publish(state);
    const old = w.head();
    feedbackHooks.read = async () => [];
    github({ head: old, decision: 'APPROVED', reviews: [{ id: 1, state: 'APPROVED', user: { login: 'ann' }, commit_id: old }] });
    await pipeline.checkChangeRequests(w.task);
    assert.equal(w.task.reviewDecision, 'APPROVED');

    const c = await checkRewrite(w.task);
    assert.deepEqual([c.published, c.prNumber], [true, 5], 'what makes the dialog ask');
    for (const confirmPublished of [undefined, 'true']) {
      await assert.rejects(runRewrite(w.task, { message: c.message, head: c.head, remoteSha: c.remoteSha, confirmPublished }), refusedWith('confirm'));
    }
    await assertUntouched(w, old, old);
    assert.deepEqual(w.backups(), []);
    assert.equal(w.task.state, state);

    const r = await w.run();
    assert.deepEqual([w.remote(), w.own(), w.task.state], [r.head, 1, state]);
  }
});

test('scenario 95: turning «Ready locally» off in the middle of a rewrite skips that task with its reason and publishes the other', async () => {
  const [w, other] = [world(), world()];
  const ids = [w.task.project, other.task.project];
  for (const t of [w.task, other.task]) {
    settings.updateProject(t.project, { localReady: true });
    Object.assign(t, { state: 'local_ready', localReady: { at: '2026-12-01T00:00:00.000Z', publish: false } });
  }
  const ran = [];
  pipelineHooks.run = async (task, from) => { ran.push([task.issue, from]); };
  const old = w.head();
  // Stopped with the new commit written and the branch not moved yet.
  const { exec } = LocalMachine.prototype;
  let release;
  const gate = new Promise((r) => { release = r; });
  let reached;
  const midway = new Promise((r) => { reached = r; });
  LocalMachine.prototype.exec = async function (file, args, opts) {
    if (args[0] === 'reset' && opts?.cwd === w.wt) { reached(); await gate; }
    return exec.call(this, file, args, opts);
  };
  let doing;
  let result;
  try {
    doing = w.run();
    doing.catch(() => {});
    await Promise.race([midway, doing]);
    result = await turnLocalReadyOff(ids, [w, other].map(({ task }) => ({ project: task.project, issue: task.issue })), () => {
      for (const id of ids) settings.updateProject(id, { localReady: false });
      return 'off';
    });
    assert.equal(w.head(), old, 'the rewrite was still in the middle');
  } finally { release(); LocalMachine.prototype.exec = exec; }
  await doing;

  assert.equal(result.result, 'off');
  assert.deepEqual(result.failed.map((f) => f.issue), [w.task.issue]);
  assert.match(result.failed[0].error, /the task is working/);
  assert.deepEqual(ran, [[other.task.issue, 'pr']]);
  assert.deepEqual(ids.map((id) => settings.localReadyFor(id)), [false, false]);
  // The rewrite ended as if nothing: one commit, not published, its button still there.
  assert.deepEqual([w.own(), w.remote(), w.task.state], [1, null, 'local_ready']);
  assert.equal(w.task.localReady.publish, false);
  assert.match(w.task.localReady.error, /the task is working/);
  await assert.rejects(pipeline.pushNow(keyOf(w.task)));
  assert.equal(w.remote(), null);
});

test('scenario 92 (and 93 without GitHub): a runner\'s task, its worktree behind the wire, does the same as a local one', async (t) => {
  const runner = createRunner({ token: 't', repoPath: home, worktreeRoot: home, attachmentsDir: path.join(home, 'attachments') });
  const { port } = await runner.listen(0, '127.0.0.1');
  const machinesWere = config.machines;
  const calls = [];
  registerRunnerClient((name, spec) => {
    const m = new RunnerMachine(name, spec);
    const exec = m.exec.bind(m);
    m.exec = (file, args, opts) => { calls.push({ args, env: opts?.env ?? {} }); return exec(file, args, opts); };
    return m;
  });
  t.after(async () => {
    config.machines = machinesWere;
    registerRunnerClient((name, spec) => new RunnerMachine(name, spec));
    await runner.close();
  });
  // A path with a space and an accent, as a home directory can have.
  const remote = (options) => {
    const w = world({ wtName: 'my wörk tree', ...options });
    w.task.machine = 'devbox';
    config.machines = { devbox: { kind: 'runner', url: `http://127.0.0.1:${port}`, token: 't', repoPath: home, worktreeRoot: home, projects: { [w.task.project]: { repoPath: path.join(w.root, 'repo'), worktreeRoot: w.root } } } };
    calls.length = 0;
    return w;
  };
  const oneCommit = (w) => {
    assert.equal(w.own(), 1);
    assert.equal(w.git(['rev-parse', 'HEAD^']), w.main());
    const [a, c] = w.git(['log', '-1', '--format=%at %ct']).split(' ').map(Number);
    assert.ok(a === c && Math.abs(Date.now() / 1000 - a) < 60, 'both dates are now');
    assert.ok(calls.some((x) => x.args.includes('commit-tree')), 'it went through the runner');
  };

  // 59: three commits, base not moved, a message with everything a shell would touch.
  const message = 'feat: "quoted" \'single\' `tick` $HOME %PATH% ñ → ✓\n\nBack\\slash \\" and trailing\\\n\n# kept\n  - indented & piped | <x> ^caret !bang';
  const three = remote();
  const tree = three.tree();
  const old = three.head();
  await three.run({ message });
  oneCommit(three);
  assert.equal(three.tree(), tree);
  assert.equal(three.git(['log', '-1', '--format=%B']), `${message}\n\nRefs #${three.task.issue}`);
  assert.deepEqual([three.backups(), three.remote()], [[old], null]);

  // 60: a single old commit is renewed.
  const single = remote({ commits: [] });
  const was = single.commit('feat: only', 'mine.txt', 'x\n', ['--date=2020-01-01T00:00:00Z']);
  const same = single.tree();
  await single.run();
  oneCommit(single);
  assert.notEqual(single.head(), was);
  assert.equal(single.tree(), same);

  // 61: the base moved.
  const moved = remote();
  moved.mainMoves('new.txt', 'from main\n');
  await moved.run();
  oneCommit(moved);
  assert.deepEqual([moved.read('new.txt'), moved.read('mine.txt')], ['from main\n', 'one\nMINE 2\nthree\n']);

  // 62: the resolution made in an old merge stays.
  const merged = remote({ file: 'shared.txt', commits: ['feat: mine'] });
  merged.mainMoves('shared.txt', 'one\nTHEIRS\nthree\n');
  try { merged.git(['merge', 'origin/main']); } catch { /* conflict */ }
  merged.write('shared.txt', 'one\nBOTH\nthree\n');
  merged.git(['commit', '-am', 'Merge']);
  merged.mainMoves('later.txt', 'later\n');
  await merged.run();
  oneCommit(merged);
  assert.deepEqual([merged.read('shared.txt'), merged.read('later.txt')], ['one\nBOTH\nthree\n', 'later\n']);

  // 75 and 93: published. The lease names the commit read from origin, and all three agree at the end.
  const published = remote();
  published.publish();
  const seen = published.remote();
  const { head } = await published.run();
  oneCommit(published);
  const pushes = calls.filter((c) => c.args.includes('push')).map((c) => c.args);
  assert.deepEqual(pushes, [['push', `--force-with-lease=${published.branch}:${seen}`, 'origin', `${head}:refs/heads/${published.branch}`]]);
  assert.deepEqual([published.remote(), published.head()], [head, head]);
  assert.deepEqual([published.task.branchStatus.unpushed, published.task.branchStatus.behind], [0, 0]);

  // Dates kept by the sync travel in the environment.
  const synced = remote({ commits: [] });
  synced.commit('feat: old\n\nBody.', 'mine.txt', 'x\n', ['--date=2020-01-01T00:00:00+02:00', '--author=Añn <ann@x.com>']);
  synced.mainMoves('new.txt', 'from main\n');
  assert.equal((await bringMain(synced.task)).merged, true);
  assert.equal(synced.git(['log', '-1', '--format=%an|%aI|%B']), 'Añn|2020-01-01T00:00:00+02:00|feat: old\n\nBody.');
  assert.ok(calls.some((c) => c.args.includes('commit-tree') && c.env.GIT_AUTHOR_NAME === 'Añn' && c.env.GIT_AUTHOR_DATE));
});
