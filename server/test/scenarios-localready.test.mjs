// «Lista en local»: the scenarios of its test matrix that no other file covers
// (the number is the one in the matrix). Real git over a local bare origin; the
// runner is a real one, in this process, on a free port. GitHub is always faked.
import { DATA_DIR } from './isolate.mjs';

import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';
// An update waiting for the board, planted before anything reads it. The first test cancels it.
writeFileSync(path.join(DATA_DIR, 'upgrade.json'), JSON.stringify({
  id: 'u-local-ready', state: 'waiting', target: {}, previous: {}, steps: [], runners: {}, laptop: {}, logTail: [], requestedAt: new Date().toISOString(),
}));

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
const { saveProjects } = await import('../src/projects.js');
const { keyOf } = await import('../src/keys.js');
const { LocalMachine, machineOf } = await import('../src/machine.js');
const { createWorktree, localBranchSha, pushBranch, commitSubject } = await import('../src/worktree.js');
const { createLeftovers } = await import('../src/leftovers.js');
const { createRunner } = await import('../src/runner/app.js');
const upgrade = await import('../src/upgrade.js');
const quota = await import('../src/quota.js');
const pipeline = await import('../src/pipeline.js');
const { runPipeline, publishLocal, publishHooks, pipelineHooks } = pipeline;
const status = await import('../../web/src/status.js');
const kpi = await import('../../web/src/kpiView.js');

const P = 'held';
const TOKEN = 'test-only';
const root = realpathSync.native(tempDir('hfsmon-lr-scenarios-'));
const at = (...p) => path.join(root, ...p);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// No test here talks to the docker of the machine it runs on.
const realExec = LocalMachine.prototype.exec;
LocalMachine.prototype.exec = function exec(file, args, options) {
  return file === 'docker' ? Promise.resolve({ ok: false, code: -1, stdout: '', stderr: 'no docker' }) : realExec.call(this, file, args, options);
};

const saved = { publish: { ...publishHooks }, run: pipelineHooks.run, backoff: pipeline.retryHooks.backoff, pushedRef: pipeline.retryHooks.pushedRef, machines: config.machines };
let runner;
let port;
const projectEntry = (extra = {}) => ({
  id: P, name: P, repoPath: at('a'), worktreeRoot: at('a-wt'), repo: 'eterceros/held', baseBranch: 'main', assignee: config.github.assignee, reviewer: null, overrides: {}, ...extra,
});
const startRunner = async (onPort = 0) => {
  runner = createRunner({ token: TOKEN, repoPath: at('b'), worktreeRoot: at('b-wt'), attachmentsDir: at('attachments'), claudeCommand: process.execPath });
  port = (await runner.listen(onPort, '127.0.0.1')).port;
};

before(async () => {
  git(root, 'init', '--bare', '-b', 'main', at('origin.git'));
  for (const name of ['a', 'b', 'other']) {
    git(root, 'clone', at('origin.git'), at(name));
    for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(at(name), 'config', k, v);
    if (name === 'a') {
      git(at('a'), 'checkout', '-B', 'main');
      writeFileSync(at('a', 'a.txt'), 'one\n');
      git(at('a'), 'add', '.');
      git(at('a'), 'commit', '-m', 'seed');
      git(at('a'), 'push', '-u', 'origin', 'main');
    }
  }
  for (const d of ['a-wt', 'b-wt']) mkdirSync(at(d));
  await startRunner();
  config.machines = {
    local: { kind: 'local' },
    box: { kind: 'runner', url: `http://127.0.0.1:${port}`, token: TOKEN, repoPath: at('b'), worktreeRoot: at('b-wt'), projects: { [P]: { repoPath: at('b'), worktreeRoot: at('b-wt') } } },
  };
  saveProjects([projectEntry()]);
  pipeline.retryHooks.backoff = [0];
  pipeline.retryHooks.pushedRef = 0;
  settings.update({ autoStart: true, maxActiveTasks: settings.ceiling, browserQa: false, demo: false });
});
after(async () => {
  Object.assign(publishHooks, saved.publish);
  pipelineHooks.run = saved.run;
  pipeline.retryHooks.backoff = saved.backoff;
  pipeline.retryHooks.pushedRef = saved.pushedRef;
  LocalMachine.prototype.exec = realExec;
  config.machines = saved.machines;
  await runner?.close();
});
beforeEach(() => {
  settings.updateProject(P, { localReady: true });
  Object.assign(publishHooks, saved.publish);
  pipelineHooks.run = async (task) => { throw new Error(`#${task.issue}: no run was expected`); };
});

let n = 41000;
/** A task of the project with a real worktree and one commit of its own, on `machine`. */
async function working(machine = 'local', fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, P);
  Object.assign(task, { branch: `fix/${n}-x`, complexity: 'simple', machine, mode: 'auto' });
  task.worktreePath = await createWorktree(machineOf(task), task.branch, { base: 'main' });
  writeFileSync(path.join(task.worktreePath, `${n}.txt`), 'mine\n');
  git(task.worktreePath, 'add', '.');
  git(task.worktreePath, 'commit', '-m', `fix: let role ${n} log in`);
  return Object.assign(task, fields);
}
const headOf = (task) => git(task.worktreePath, 'rev-parse', 'HEAD');
/** The same, finished and resting unpublished. */
async function rested(machine = 'local', fields = {}) {
  const task = await working(machine);
  const head = headOf(task);
  return Object.assign(task, { state: 'local_ready', localReady: { at: '2026-12-01T00:00:00.000Z', publish: false }, fixedAt: head, e2ePassedAt: head, ...fields });
}
const onOrigin = (task) => git(at('origin.git'), 'for-each-ref', '--format=%(objectname)', `refs/heads/${task.branch}`) || null;
const logged = (task, pattern) => task.log.some((l) => pattern.test(l.line));

/** GitHub's half of the PR step; the push and the reads of the worktree are real. */
const prSteps = (calls, over = {}) => ({
  pushBranch: async (machine, ...args) => { calls.push(`push:${machine.name}`); return pushBranch(machine, ...args); },
  localBranchSha, commitSubject,
  remoteBranchSha: async (branch) => onOrigin({ branch }),
  originPushUrl: async () => 'origin',
  findPrForBranch: async () => null,
  prView: async () => null,
  createDraftPr: async () => { calls.push('create'); return { number: 91, url: 'https://github.com/x/y/pull/91' }; },
  ...over,
});
/** The real body of a run, its sessions as fakes that leave their name in `calls`. */
const steps = (calls, github = {}) => {
  const step = (name) => async () => { calls.push(name); };
  return {
    getIssue: async (number) => ({ number, title: 'Something is broken', labels: [], body: '' }),
    classifyIssue: async () => ({ state: 'assigned', branches: [], prs: [], reasons: [] }),
    isProjectWorktree: async () => true,
    ensureWorktree: step('worktree'),
    bringMain: async () => ({ merged: false, behind: 0, conflicts: [], blocked: null }),
    headCommit: async (_m, wt) => git(wt, 'rev-parse', 'HEAD'),
    hasCommits: async () => false,
    continuationContext: async () => '',
    prepareDependencies: async () => ({ ok: true }),
    triagePhase: step('triage'), fixPhase: step('fix'), testPhase: step('test'), browserQaPhase: step('qa'), gapsPhase: step('gaps'),
    composePrBody: step('body'), generateDemoSteps: step('demo'),
    draftPrPhase: (task, issue) => pipeline.draftPrPhase(task, issue, prSteps(calls, github)),
  };
};
const runsWith = (calls, github) => { pipelineHooks.run = (task, from) => { calls.push(`from:${from}`); return runPipeline(task, from, steps(calls, github)); }; };
const settled = async (task) => {
  const until = Date.now() + 60_000;
  while (pipeline.isRunning(keyOf(task)) && Date.now() < until) await new Promise((r) => { setTimeout(r, 10); });
  assert.equal(pipeline.isRunning(keyOf(task)), false, 'the run ended');
};
const resting = (task) => [task.state, task.localReady?.publish, task.prNumber ?? null, onOrigin(task)];
const RESTING = ['local_ready', false, null, null];

test('14: each reason not to publish has its own message, is a 409 and pushes nothing', async () => {
  const task = await rested();
  const refused = async (pattern) => {
    await assert.rejects(publishLocal(keyOf(task)), (e) => { assert.equal(e.status, 409, e.message); assert.match(e.message, pattern); return true; });
    assert.equal(onOrigin(task), null);
  };
  assert.equal(upgrade.upgradeHoldsNewWork(), true);
  await refused(/board update is waiting/);
  upgrade.cancelUpgrade();
  task.chats[0].busy = true;
  await refused(/chat turn is in progress/);
  task.chats[0].busy = false;
  task.moving = { from: 'local', to: 'box', step: 'push' };
  await refused(/moving to another machine/);
  task.moving = null;
  task.unassigned = { at: 'x', to: ['ann'] };
  await refused(/reassigned to ann/);
  task.unassigned = null;
  task.state = 'resolving_conflicts';
  await refused(/the task is working/);
  task.state = 'local_ready';
  task.prNumber = 7;
  await refused(/not waiting to be published/);
  task.prNumber = null;
  assert.deepEqual(resting(task), RESTING, 'nothing of it changed the task');
});

test('17: the push went out and the PR did not: the next click opens it over the same commit', async () => {
  const task = await rested();
  const calls = [];
  runsWith(calls, { createDraftPr: async () => { calls.push('create'); throw new Error('HTTP 502: Bad Gateway'); } });
  await publishLocal(keyOf(task));
  await settled(task);
  const pushed = onOrigin(task);
  assert.equal(pushed, headOf(task));
  assert.equal(task.branchStatus.unpushed, 0, 'the card knows its branch is on origin, before any poll');
  assert.deepEqual([task.state, task.localReady.publish, task.prNumber ?? null], ['local_ready', false, null]);
  assert.match(task.localReady.error, /502/);

  calls.length = 0;
  runsWith(calls);
  await publishLocal(keyOf(task));
  await settled(task);
  assert.deepEqual([task.state, task.prNumber, 'localReady' in task], ['pr_draft', 91, false]);
  assert.equal(calls.filter((c) => c === 'create').length, 1);
  assert.equal(onOrigin(task), pushed, 'no other commit went out');

  // The PR was created and only its answer was lost: it is adopted, not opened twice.
  const lost = await rested();
  runsWith([], { createDraftPr: async () => { throw new Error('timeout'); } });
  await publishLocal(keyOf(lost));
  await settled(lost);
  const again = [];
  runsWith(again, { findPrForBranch: async () => ({ number: 92, url: 'u', state: 'DRAFT', title: 't' }) });
  await publishLocal(keyOf(lost));
  await settled(lost);
  assert.deepEqual([lost.state, lost.prNumber, again.includes('create')], ['pr_draft', 92, false]);
});

test('40: the board dies during the tests; after the boot it is an error, and Retry ends resting', () => {
  const data = tempDir('hfsmon-lr-boot-');
  const board = (body) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const { store } = await import('./server/src/store.js');
      const { settings } = await import('./server/src/settings.js');
      const { saveProjects } = await import('./server/src/projects.js');
      const { keyOf } = await import('./server/src/keys.js');
      const pipeline = await import('./server/src/pipeline.js');
      const calls = [];
      const step = (name) => async () => { calls.push(name); };
      const steps = {
        getIssue: async (number) => ({ number, title: 'x', labels: [], body: '' }),
        classifyIssue: async () => ({ state: 'assigned', branches: [], prs: [], reasons: [] }),
        isProjectWorktree: async () => true, ensureWorktree: step('worktree'),
        bringMain: async () => ({ merged: false, behind: 0, conflicts: [], blocked: null }),
        headCommit: async () => 'abc123', hasCommits: async () => false, continuationContext: async () => '',
        prepareDependencies: async () => ({ ok: true }), triagePhase: step('triage'), fixPhase: step('fix'), testPhase: step('test'),
        browserQaPhase: step('qa'), gapsPhase: step('gaps'), composePrBody: step('body'), draftPrPhase: step('pr'), generateDemoSteps: step('demo'),
      };
      ${body}
      process.exit(0);`], {
      cwd: path.resolve(import.meta.dirname, '..', '..'), encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, HFSMON_DATA_DIR: data, HFSMON_NO_AUTOSTART: '1' },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').at(-1));
  };
  const cut = board(`
      saveProjects([${JSON.stringify(projectEntry())}]);
      settings.update({ browserQa: false, demo: false });
      settings.updateProject('${P}', { localReady: true });
      const task = store.addTask({ number: 5, title: 'x', labels: [], url: 'u', closed: false }, '${P}');
      Object.assign(task, { branch: 'fix/5-x', worktreePath: 'C:/none', complexity: 'simple', machine: 'local', mode: 'auto' });
      steps.testPhase = async () => { store.setState(task, 'testing'); store.flush(); console.log(JSON.stringify({ state: task.state })); process.exit(0); };
      await pipeline.runPipeline(task, 'assigned', steps);`);
  assert.equal(cut.state, 'testing');
  const booted = board(`
      const task = store.all()[0];
      const boot = { state: task.state, error: task.error };
      pipeline.pipelineHooks.run = (t, from) => { calls.push('from:' + from); return pipeline.runPipeline(t, from, steps); };
      const retried = pipeline.retry(keyOf(task));
      while (pipeline.isRunning(keyOf(task))) await new Promise((r) => { setTimeout(r, 10); });
      console.log(JSON.stringify({ boot, retried, calls, state: task.state, localReady: task.localReady, pr: task.prNumber ?? null }));`);
  assert.equal(booted.boot.state, 'error');
  assert.match(booted.boot.error, /restarted.*Retry/);
  assert.equal(booted.retried, true);
  assert.deepEqual(booted.calls, ['from:testing', 'test']);
  assert.deepEqual([booted.state, booted.localReady.publish, booted.pr], ['local_ready', false, null]);
});

/** Somebody else pushes to the base; nothing here has fetched it. */
function moveBase() {
  git(at('other'), 'fetch', 'origin');
  git(at('other'), 'checkout', '-B', 'main', 'origin/main');
  n += 1;
  writeFileSync(at('other', `base-${n}.txt`), 'theirs\n');
  git(at('other'), 'add', '.');
  git(at('other'), 'commit', '-m', 'the base moves');
  git(at('other'), 'push', 'origin', 'main');
  return git(at('other'), 'rev-parse', 'HEAD');
}

test('the base moved a moment ago and nobody fetched: publishing asks, and what goes out has it', async () => {
  const task = await rested();
  await pipeline.refreshBranchStatus(task);
  const base = moveBase();
  await assert.rejects(publishLocal(keyOf(task)), (e) => e.code === 'TESTS_STALE' && e.behind === 1);
  assert.deepEqual(resting(task), RESTING);
  const later = moveBase();
  runsWith([]);
  await publishLocal(keyOf(task), { tests: 'now' });
  await settled(task);
  assert.equal(task.state, 'pr_draft', task.localReady?.error);
  for (const sha of [base, later]) git(at('origin.git'), 'merge-base', '--is-ancestor', sha, onOrigin(task));
});

test('turning the setting off lists the task as stale when the base moved a moment ago', async () => {
  const task = await rested();
  await pipeline.refreshBranchStatus(task);
  moveBase();
  await assert.rejects(pipeline.turnLocalReadyOff([P], undefined, () => assert.fail('nothing is written')), (e) => {
    assert.equal(e.tasks.find((t) => t.issue === task.issue).stale, true);
    return e.code === 'LOCAL_READY_WAITING';
  });
});

test('origin cannot be read: publishing says so and changes nothing', async () => {
  const task = await rested();
  const url = git(at('a'), 'remote', 'get-url', 'origin');
  git(at('a'), 'remote', 'set-url', 'origin', at('gone.git'));
  try {
    for (const tests of [undefined, 'now']) {
      await assert.rejects(publishLocal(keyOf(task), { tests }), (e) => e.status === 409 && e.code === 'FETCH_FAILED' && /not known whether origin\/main moved/.test(e.message));
    }
  } finally { git(at('a'), 'remote', 'set-url', 'origin', url); }
  assert.deepEqual(resting(task), RESTING);
});

test('its issue is being closed: it is not published meanwhile', async () => {
  const task = await rested();
  // Refused in the end for its unpublished commits, so nothing reaches GitHub.
  const closing = pipeline.closeIssueWithoutPr(keyOf(task), { comment: 'Already covered by the current code.', reason: 'completed' });
  const [close, publish] = await Promise.allSettled([closing, publishLocal(keyOf(task))]);
  assert.equal(close.reason?.code, 'PENDING_WORK');
  assert.match(publish.reason?.message, /being closed/);
  assert.deepEqual(resting(task), RESTING);
});

test('43: deleting the worktree keeps the branch and the state; creating it again brings the same commit', async () => {
  const task = await rested();
  const [head, folder] = [headOf(task), task.worktreePath];
  const leftovers = createLeftovers({ tasks: () => store.all(), projects: () => [{ id: P }], machineNames: () => ['local'], holder: () => null, findProcesses: async () => [] });
  const offered = async () => (await leftovers.list()).items.some((i) => i.task === task.issue || i.task?.issue === task.issue);
  assert.equal(await offered(), false, 'the cleaning dialog does not offer it');
  task.state = 'done';
  assert.equal(await offered(), true, 'as it does a finished one');
  task.state = 'local_ready';

  await pipeline.deleteWorktree(keyOf(task));
  assert.equal(existsSync(folder), false);
  assert.equal(task.worktreePath, null);
  assert.equal(git(at('a'), 'rev-parse', task.branch), head);
  assert.deepEqual(resting(task), RESTING);

  const before = task.state;
  await pipeline.ensureWorktree(keyOf(task));
  assert.equal(task.state, before);
  assert.equal(headOf(task), head);
  assert.deepEqual(resting(task), RESTING);
});

test('43: publishing with no worktree makes it again and pushes that same commit', async () => {
  const task = await rested();
  const head = headOf(task);
  await pipeline.deleteWorktree(keyOf(task));
  runsWith([]);
  await publishLocal(keyOf(task));
  await settled(task);
  assert.equal(task.state, 'pr_draft', task.localReady?.error);
  assert.equal(onOrigin(task), head);
});

test('44: its issue closed, or given to somebody else: nothing is published, the work stays', async () => {
  const closed = await rested();
  closed.issueClosed = true;
  assert.equal(pipeline.completeOnIssueClosed(closed), 'done');
  assert.equal(closed.state, 'done');
  assert.ok(logged(closed, /no PR was opened: its commits stay in the local branch/));
  const given = await rested();
  given.unassigned = { at: 'x', to: ['ann'], settled: false };
  assert.equal(await pipeline.settleUnassigned(given), 'settled');
  assert.equal(given.state, 'local_ready');
  for (const task of [closed, given]) {
    assert.equal(onOrigin(task), null);
    assert.equal(existsSync(task.worktreePath), true);
    assert.equal(git(at('a'), 'rev-parse', task.branch), headOf(task));
  }
  assert.equal(pipeline.waitingToPublish([P]).includes(given), false, 'nor is it offered when the setting goes off');
});

test('45: the poll leaves it where it is, and measures it against the base only', async () => {
  const task = await rested();
  const classify = {
    issueReopenInfo: async () => null, linkedPullRequests: async () => [], prsForBranch: async () => [], prView: async () => null,
    findBranchesForIssue: async () => [task.branch],
  };
  await pipeline.refreshClassification(task, classify);
  assert.equal(task.classified, true);
  assert.deepEqual(resting(task), RESTING);

  await pipeline.refreshBranchStatus(task);
  assert.deepEqual([task.branchStatus.behind, task.branchStatus.unpushed, task.branchStatus.conflicts], [0, null, 0]);
  // Somebody moves the base over the same file.
  git(at('other'), 'fetch', 'origin');
  git(at('other'), 'checkout', '-B', 'main', 'origin/main');
  writeFileSync(at('other', `${task.issue}.txt`), 'theirs\n');
  git(at('other'), 'add', '.');
  git(at('other'), 'commit', '-m', 'theirs');
  git(at('other'), 'push', 'origin', 'main');
  git(at('a'), 'fetch', 'origin');
  await pipeline.refreshBranchStatus(task);
  assert.deepEqual([task.branchStatus.behind, task.branchStatus.unpushed, task.branchStatus.conflictFiles], [1, null, [`${task.issue}.txt`]]);
  assert.deepEqual(resting(task), RESTING);
});

test('46: it does not hold a board update, and an account without quota leaves it resting', async () => {
  const task = await rested();
  assert.deepEqual(upgrade.idleReasons().reasons.filter((r) => r.issue === task.issue), []);
  quota.resetQuotaForTests();
  quota.noteQuotaHit({ status: 'rejected', via: 'sdk', resetsAt: Date.now() + 60 * 60_000 });
  try {
    pipeline.tick();
    assert.deepEqual(resting(task), RESTING);
    assert.equal(task.quotaPark ?? null, null, 'nobody asked for anything: nothing waits');
    await publishLocal(keyOf(task));
    assert.deepEqual([task.state, task.localReady.publish, task.quotaPark.resumeFrom, onOrigin(task)], ['local_ready', true, 'pr', null]);
    assert.deepEqual(upgrade.idleReasons().reasons.filter((r) => r.issue === task.issue), []);
  } finally { quota.resetQuotaForTests(); }
});

test('48, 49: on a runner it rests with nothing on origin, every other door is shut, and the click pushes from there', async () => {
  const task = await working('box');
  assert.equal(machineOf(task).kind, 'runner');
  const calls = [];
  await runPipeline(task, 'assigned', steps(calls));
  assert.deepEqual(resting(task), RESTING);
  assert.equal(calls.some((c) => c.startsWith('push') || c === 'create'), false);

  await assert.rejects(pipeline.pushNow(keyOf(task)), (e) => e.code === 'LOCAL_READY');
  await assert.rejects(pipeline.draftPrPhase(task, { number: task.issue, title: 'x', body: '' }, prSteps(calls)), (e) => e.code === 'LOCAL_READY');
  assert.throws(() => pipeline.assertMayPush(task), (e) => e.code === 'held');
  assert.equal(onOrigin(task), null);

  task.e2ePassedAt = headOf(task);
  calls.length = 0;
  runsWith(calls);
  await publishLocal(keyOf(task));
  await settled(task);
  assert.equal(task.state, 'pr_draft', task.localReady?.error);
  assert.ok(calls.includes('push:box'));
  assert.equal(onOrigin(task), headOf(task));
});

test('49: the runner goes away while it rests: the click says so and changes nothing; it works when it is back', async () => {
  const task = await rested('box');
  const [wt, head] = [task.worktreePath, headOf(task)];
  await runner.close();
  try {
    await assert.rejects(publishLocal(keyOf(task)), /box/);
    assert.deepEqual(resting(task), RESTING);
    assert.deepEqual([task.worktreePath, task.error ?? null], [wt, null]);
  } finally { await startRunner(port); }
  runsWith([]);
  await publishLocal(keyOf(task));
  await settled(task);
  assert.equal(task.state, 'pr_draft', task.localReady?.error);
  assert.equal(onOrigin(task), head);
});

// `pushBranch` asks `assertPushIdentity` only of a local worktree. A runner pushes
// with whatever credentials it has, unchecked, on every path and not only this one.
test('48: a runner that is not set up as the project’s account is refused', { todo: 'the identity of a runner is never checked (worktree.js, pushBranch)' }, async () => {
  const task = await rested('box');
  git(at('b'), 'config', '--unset', 'user.email');
  saveProjects([projectEntry({ ghUser: 'somebody' })]);
  try {
    await assert.rejects(pushBranch(machineOf(task), task.worktreePath, task.branch), (e) => e.code === 'identity_mismatch');
  } finally {
    saveProjects([projectEntry()]);
    git(at('b'), 'config', 'user.email', 't@example.invalid');
  }
});

test('50: the board has one column for it, shown only when used, and the figures count it as in review', () => {
  assert.deepEqual(status.orphanStates(), []);
  assert.deepEqual(status.COLUMNS.filter((c) => c.states.includes('local_ready')).map((c) => c.key), ['local_ready']);
  const order = status.COLUMNS.map((c) => c.key);
  assert.equal(order.indexOf('local_ready') + 1, order.indexOf('pr_draft'), 'right before the draft PR');
  assert.ok(status.HIDE_WHEN_EMPTY.includes('local_ready'));
  assert.equal(status.BUSY_STATES.includes('local_ready'), false);
  assert.notEqual(status.meta('local_ready').label, 'local_ready');
  const task = { state: 'local_ready', awaitingYou: [], localReady: { at: 'x', publish: false } };
  assert.equal(kpi.openBucket(task), 'review');
  const { total, counts } = kpi.openByState([task]);
  assert.deepEqual([total, counts.review], [1, 1]);
});
