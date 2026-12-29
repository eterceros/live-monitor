// «Stop» on a running Browser QA, and the progress of a pass (`GET …/qa`).
// No real model, stack or browser: `claudeHooks.query` is a fake that holds
// each session open until the test answers it or the board interrupts it.
import './isolate.mjs';

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';

const DIR = tempDir('hfsmon-qa-stop-');
const STACKS = path.join(DIR, 'stacks');
const CHECKOUT = path.join(DIR, 'app');
const WT_ROOT = path.join(DIR, 'app-wt');
const RECIPE = { services: { web: { command: 'node srv.cjs {port}' } } };

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { saveProjects } = await import('../src/projects.js');
const { localMachine } = await import('../src/machine.js');
const { claudeHooks } = await import('../src/claude.js');
const { keyOf } = await import('../src/keys.js');
const { stackHooks } = await import('../src/stack.js');
const { stepMedianMs } = await import('../src/qaprogress.js');
const pipeline = await import('../src/pipeline.js');

const { PIPELINE_STEPS, qaHooks, runBrowserQa, stopQa, qaInfo } = pipeline;

const savedStacksDir = process.env.HFSMON_STACKS_DIR;
const savedHooks = { ...qaHooks };
const savedClaude = { ...claudeHooks };
const savedExec = localMachine().exec;
const savedRun = pipeline.pipelineHooks.run;
const savedPoll = stackHooks.pollMs;

before(() => {
  process.env.HFSMON_STACKS_DIR = STACKS;
  mkdirSync(CHECKOUT, { recursive: true });
  mkdirSync(path.join(STACKS, 'acme'), { recursive: true });
  writeFileSync(path.join(STACKS, 'acme', 'filed.json'), JSON.stringify(RECIPE));
  saveProjects([
    { id: 'hfs', name: 'hfs', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: config.github.repo ?? null, assignee: config.github.assignee, reviewer: config.github.reviewer, overrides: {} },
    { id: 'filed', name: 'filed', repoPath: CHECKOUT, worktreeRoot: WT_ROOT, repo: 'acme/filed', assignee: 'nobody', reviewer: null, overrides: { e2e: null, stack: null, qa: null } },
  ]);
});

afterEach(() => {
  Object.assign(qaHooks, savedHooks);
  Object.assign(claudeHooks, savedClaude);
  localMachine().exec = savedExec;
  pipeline.pipelineHooks.run = savedRun;
  stackHooks.pollMs = savedPoll;
});

after(() => {
  if (savedStacksDir === undefined) delete process.env.HFSMON_STACKS_DIR;
  else process.env.HFSMON_STACKS_DIR = savedStacksDir;
  store.flush();
});

const T = { timeout: 20_000 };
const waitFor = async (cond, what = 'condition') => {
  for (let i = 0; i < 1000 && !cond(); i += 1) await new Promise((r) => { setTimeout(r, 5); });
  assert.ok(cond(), `timeout waiting for ${what}`);
};

let n = 9400;
function taskOf(fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'filed');
  task.worktreePath = path.join(WT_ROOT, String(n));
  task.branch = `fix/${n}`;
  mkdirSync(task.worktreePath, { recursive: true });
  return Object.assign(task, fields);
}
const issueOf = (task) => ({ number: task.issue, title: 'Titulo', labels: [], body: 'cuerpo' });
const qaDirOf = (task) => path.join(WT_ROOT, '.qa', String(task.issue));

function quietGit({ ffmpeg = null } = {}) {
  localMachine().exec = async (file, args = [], opts = {}) => {
    if (ffmpeg && String(file).includes('ffmpeg')) return ffmpeg(args, opts);
    const out = args.includes('--git-common-dir') ? path.join(CHECKOUT, '.git')
      : args.includes('rev-parse') && args.includes('HEAD') ? 'abc1234' : '';
    return { ok: true, code: 0, stdout: `${out}\n`, stderr: '' };
  };
}

/** A fake SDK whose sessions stay open until answered or interrupted. */
function heldSdk() {
  const sessions = [];
  claudeHooks.graceEndMs = 20;
  claudeHooks.captureTree = async () => [];
  claudeHooks.query = ({ prompt }) => {
    const sent = [];
    (async () => { for await (const m of prompt) sent.push(m); })();
    const queue = [];
    let wake = null;
    let done = false;
    const push = (...frames) => { queue.push(...frames); wake?.(); };
    const session = {
      interrupted: false,
      get prompt() { return String(sent[0]?.message?.content ?? ''); },
      tool(name, input) {
        push({ type: 'assistant', session_id: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id: `u${Math.random()}`, name, input }] } });
      },
      quota() {
        push({ type: 'rate_limit_event', session_id: 's1', rate_limit_info: { status: 'rejected', resetsAt: Date.now() + 3_600_000, rateLimitType: 'five_hour' } });
      },
      answer(text) {
        const uuid = sent[0]?.uuid;
        push(
          { type: 'assistant', user_message_uuid: uuid, session_id: 's1', message: { role: 'assistant', content: [{ type: 'text', text }] } },
          { type: 'result', subtype: 'success', result: text, num_turns: 1, total_cost_usd: 0, session_id: 's1', user_message_uuid: uuid, user_message_uuids: [uuid] },
        );
        done = true;
      },
    };
    push({ type: 'system', subtype: 'init', session_id: 's1', model: 'm' });
    sessions.push(session);
    return {
      interrupt: async () => { session.interrupted = true; done = true; wake?.(); },
      close: () => { done = true; wake?.(); },
      next: async () => {
        while (!queue.length && !done) await new Promise((r) => { wake = r; });
        return queue.length ? { value: queue.shift(), done: false } : { value: undefined, done: true };
      },
      return: async () => ({ value: undefined, done: true }),
      [Symbol.asyncIterator]() { return this; },
    };
  };
  return sessions;
}

const RUNNING = { status: 'running', services: { web: { label: 'web', url: 'http://127.0.0.1:1', localUrl: 'http://127.0.0.1:1', healthy: true } } };
const step = (id) => ({ id, what: `paso ${id}`, expect: 'se ve', longWait: false, scenario: '' });
const PLAN = `QA_PLAN: ${JSON.stringify({ ui: true, steps: [step('q1'), step('q10')] })}`;
const RESULTS = `QA_RESULTS: ${JSON.stringify({ steps: ['q1', 'q10'].map((id) => ({ id, status: 'fail', note: 'no', evidence: [] })), verdict: 'fail', summary: 'It fails.' })}`;

/** A click's pass in flight, its outcome caught. */
function click(task) {
  return runBrowserQa(keyOf(task)).then((qa) => ({ qa }), (error) => ({ error }));
}

function assertStopped(task, outcome) {
  assert.equal(outcome.error.status, 409);
  assert.equal(outcome.error.code, 'qa_stopped');
  assert.equal(task.qa.runError.code, 'qa_stopped');
  assert.equal(task.runs.at(-1).outcome, 'stopped');
  assert.equal(task.qaBusy, false);
  assert.equal(task.qaProgress, undefined);
  const info = qaInfo(task);
  assert.deepEqual([info.progress, info.stoppable, info.stopping], [null, false, false]);
}

function setup() {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  qaHooks.ensureStackRunning = async () => RUNNING;
}

test('stop with nothing running is a 409 qa_not_running', () => {
  const task = taskOf({ state: 'error' });
  assert.throws(() => stopQa(keyOf(task)), (e) => e.status === 409 && e.code === 'qa_not_running');
});

test('stop during the stack-start wait ends the pass at once', T, async () => {
  setup();
  let waiting = false;
  qaHooks.ensureStackRunning = (issue, opts) => {
    // The wait is on once it listens to «Stop».
    const { signal } = opts;
    const listen = signal.addEventListener;
    signal.addEventListener = (...args) => { waiting = true; return listen.apply(signal, args); };
    return savedHooks.ensureStackRunning(issue, opts);
  };
  stackHooks.pollMs = 60_000;                       // only the abort can end the wait
  const sessions = heldSdk();
  const task = taskOf({ state: 'error', stack: { status: 'starting', services: {} } });
  const run = click(task);
  await waitFor(() => waiting, 'the wait for the stack');
  assert.equal(qaInfo(task).progress.stage, 'stack');
  assert.equal(qaInfo(task).stoppable, true);
  const info = stopQa(keyOf(task));
  assert.equal(info.stopping, true);
  assertStopped(task, await run);
  assert.equal(sessions.length, 0, 'no session was paid for');
});

test('stop during the plan session interrupts it and opens no other', T, async () => {
  setup();
  const sessions = heldSdk();
  const task = taskOf({ state: 'error' });
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  assert.equal(qaInfo(task).progress.stage, 'plan');
  stopQa(keyOf(task));
  assertStopped(task, await run);
  assert.equal(sessions[0].interrupted, true);
  assert.equal(sessions.length, 1);
});

test('the run session moves the stages forward and counts the steps; then stop interrupts it', T, async () => {
  setup();
  const sessions = heldSdk();
  const task = taskOf({ state: 'error' });
  // One earlier run of 2 steps in 2 minutes: 60 s a step.
  task.runs = [{ id: 'old', kind: 'qa', outcome: 'pass', startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:02:00.000Z', counts: { passed: 2, failed: 0, unverified: 0 } }];
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  sessions[0].answer(PLAN);
  await waitFor(() => sessions.length === 2, 'the run session');
  const at = () => qaInfo(task).progress;
  assert.equal(at().stage, 'explore');
  assert.equal(at().stageIndex, 2);
  assert.deepEqual(at().stages, ['stack', 'plan', 'explore', 'spec', 'verify', 'condense']);
  assert.deepEqual([at().stepsTotal, at().stepsSeen, at().seen, at().current], [2, 0, [], null]);
  assert.ok(at().etaMs > 100_000 && at().etaMs <= 120_000, `etaMs ${at().etaMs}`);
  assert.ok(Date.parse(at().startedAt));

  const run2 = sessions[1];
  run2.tool('mcp__playwright__browser_take_screenshot', { filename: 'q10-listado.png' });
  await waitFor(() => at().stepsSeen === 1, 'q10 seen');
  assert.deepEqual([at().seen, at().current], [['q10'], 'q10'], 'q10 is not q1');
  run2.tool('mcp__playwright__browser_take_screenshot', { filename: 'q10-otra.png' });
  run2.tool('mcp__playwright__browser_take_screenshot', { filename: 'C:\\x\\q1-portada.png' });
  await waitFor(() => at().stepsSeen === 2, 'q1 seen');
  assert.deepEqual([at().seen, at().current], [['q10', 'q1'], 'q1']);
  run2.tool('mcp__playwright__browser_take_screenshot', { filename: 'q10-de-nuevo.png' });
  await waitFor(() => at().current === 'q10', 'back on q10');
  assert.deepEqual([at().seen, at().stepsSeen], [['q10', 'q1'], 2]);
  run2.tool('Write', { file_path: path.join(qaDirOf(task), 'qa.spec.ts'), content: '' });
  await waitFor(() => at().stage === 'spec', 'spec');
  assert.deepEqual([at().current, at().seen], [null, ['q10', 'q1']], 'nothing is being checked past the live walk');
  run2.tool('mcp__playwright__browser_take_screenshot', { filename: 'q1-repetido.png' });
  await new Promise((r) => { setTimeout(r, 50); });
  assert.equal(at().current, null);
  run2.tool('Bash', { command: 'cd /x && npx playwright test --config /y' });
  await waitFor(() => at().stage === 'verify', 'verify');
  run2.tool('mcp__playwright__browser_click', {});
  await new Promise((r) => { setTimeout(r, 50); });
  assert.equal(at().stage, 'verify', 'never goes back');

  stopQa(keyOf(task));
  assertStopped(task, await run);
  assert.equal(run2.interrupted, true);
  assert.equal(sessions.length, 2, 'no re-ask and no nudge after the stop');
});

test('a pipeline retry counts the carried step as seen from the start', T, async () => {
  setup();
  const sessions = heldSdk();
  const task = taskOf({ state: 'error' });
  const qaDir = qaDirOf(task);
  mkdirSync(path.join(qaDir, 'results'), { recursive: true });
  writeFileSync(path.join(qaDir, 'results', 'q1-portada.png'), 'png');
  task.qa = { runId: 'old0run0', results: { verdict: 'fail', steps: [], summary: 'old', counts: {} }, carry: { attempt: 1, at: 'abc1234', dir: qaDir, machine: localMachine().name, steps: [{ step: step('q1'), status: 'pass', note: 'ok', evidence: ['results/q1-portada.png'], at: 'abc1234' }] } };
  pipeline.pipelineHooks.run = async (t) => {
    store.setState(t, 'browser_qa');
    await PIPELINE_STEPS.runQaOnce(t, issueOf(t));
  };
  pipeline.startPipelineOf(task, 'browser_qa');
  await waitFor(() => sessions.length === 1, 'the plan session');
  assert.equal(qaInfo(task).qa.results, null, 'the earlier verdict is not shown beside this pass');
  assert.equal(task.qa.results.verdict, 'fail', 'and the record is not touched');
  sessions[0].answer(`QA_PLAN: ${JSON.stringify({ ui: true, steps: [{ ...step('q1'), carried: true }, step('q10')] })}`);
  await waitFor(() => sessions.length === 2, 'the run session');
  const { stepsTotal, stepsSeen, seen, current } = qaInfo(task).progress;
  assert.deepEqual([stepsTotal, stepsSeen, seen, current], [2, 1, ['q1'], null]);
  stopQa(keyOf(task));
  await waitFor(() => !pipeline.isRunning(keyOf(task)), 'the run to end');
});

test('stop while condensing aborts ffmpeg and removes the half-written file', T, async () => {
  setup();
  let writing = null;
  quietGit({
    ffmpeg: async (args, { signal }) => {
      if (args.includes('-filters')) return { ok: true, code: 0, stdout: ' mpdecimate  select  setpts  showinfo ', stderr: '' };
      if (args.at(-1) === '-') return { ok: true, code: 0, stdout: '', stderr: '' };
      writeFileSync(args.at(-1), 'half');
      writing = args.at(-1);
      await new Promise((r) => { signal.addEventListener('abort', r, { once: true }); });
      return { ok: false, code: -3, stdout: '', stderr: 'aborted' };
    },
  });
  const sessions = heldSdk();
  const task = taskOf({ state: 'error' });
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  sessions[0].answer(PLAN);
  await waitFor(() => sessions.length === 2, 'the run session');
  const video = path.join(qaDirOf(task), 'results', 'q1', 'video.webm');
  mkdirSync(path.dirname(video), { recursive: true });
  writeFileSync(video, 'raw');
  sessions[1].answer(RESULTS);
  await waitFor(() => writing, 'ffmpeg writing');
  assert.equal(qaInfo(task).progress.stage, 'condense');
  stopQa(keyOf(task));
  const { qa, error } = await run;
  assert.equal(error, undefined, 'the finished run is not thrown away');
  assert.equal(qa.results.verdict, 'fail');
  assert.equal(qa.ranAtHead, 'abc1234');
  assert.equal(qa.runError, null);
  assert.equal(task.runs.at(-1).outcome, 'fail');
  assert.equal(qa.videos['results/q1/video.webm'].condensed, false);
  assert.equal(existsSync(writing), false);
  assert.equal(existsSync(video), true, 'the raw video stays');
});

/** A click's pass in its plan session, and a pipeline of the task behind it that has not reached QA. */
async function behindTheClick({ startAfterStop = false } = {}) {
  setup();
  const sessions = heldSdk();
  const task = taskOf({ state: 'error', browserQa: 'on', complexity: 'simple', fixedAt: 'abc1234', e2ePassedAt: 'abc1234' });
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  const calls = [];
  let go;
  const gate = new Promise((r) => { go = r; });
  pipeline.pipelineHooks.run = async (t) => { await gate; await pipeline.runPipeline(t, 'pr', stepsFor(t, calls)); };
  if (!startAfterStop) {
    pipeline.startPipelineOf(task, 'pr');
    assert.equal(qaInfo(task).stopsTask, true, 'the panel is told before the pipeline waits');
  }
  stopQa(keyOf(task));
  if (startAfterStop) pipeline.startPipelineOf(task, 'pr');
  assertStopped(task, await run);
  go();                                             // only now does it reach Browser QA
  await waitFor(() => !pipeline.isRunning(keyOf(task)), 'the pipeline to end');
  if (startAfterStop) {
    // A run of its own, started after «Stop» and past the wind-down: not stopped.
    assert.equal(calls.includes('browserQaPhase'), true);
    assert.notEqual(task.errorCode, 'stopped');
  } else {
    assert.equal(calls.includes('browserQaPhase'), false, 'no pass of its own');
    assert.equal(task.errorCode, 'stopped');
    assert.equal(task.errorInfo.phase, 'browser_qa');
  }
  assert.equal(sessions.length, 1);
}

test('a pipeline not yet waiting when Stop is pressed does not run its own pass', T, () => behindTheClick());

test('a run started after Stop that reaches Browser QA once the pass is gone is not stopped', T, () => behindTheClick({ startAfterStop: true }));

test('one that reaches Browser QA while the stopped pass winds down is stopped', T, async () => {
  setup();
  const sessions = heldSdk();
  const task = taskOf({ state: 'error', browserQa: 'on', complexity: 'simple', fixedAt: 'abc1234', e2ePassedAt: 'abc1234' });
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  const calls = [];
  pipeline.pipelineHooks.run = (t) => pipeline.runPipeline(t, 'pr', stepsFor(t, calls));
  stopQa(keyOf(task));
  pipeline.startPipelineOf(task, 'pr');
  assertStopped(task, await run);
  await waitFor(() => !pipeline.isRunning(keyOf(task)), 'the pipeline to end');
  assert.equal(task.errorCode, 'stopped');
  assert.equal(calls.includes('browserQaPhase'), false);
});

/** A click held before it clears anything, and a pipeline waiting behind it. */
async function waitingBehind(fields) {
  setup();
  let go;
  qaHooks.issueFor = async (task) => { await new Promise((r) => { go = r; }); return issueOf(task); };
  const sessions = heldSdk();
  const task = taskOf({ state: 'error', browserQa: 'on', complexity: 'simple', fixedAt: 'abc1234', e2ePassedAt: 'abc1234', ...fields });
  const run = click(task);
  await waitFor(() => go, 'the issue read');
  const calls = [];
  const head = { sha: 'abc1234' };
  pipeline.pipelineHooks.run = (t) => pipeline.runPipeline(t, 'pr', { ...stepsFor(t, calls), headCommit: async () => head.sha });
  pipeline.startPipelineOf(task, 'pr');
  await waitFor(() => task.log.some((l) => /waiting for it to end/.test(l.line)), 'the wait');
  return { task, run, calls, sessions, head, go: () => go() };
}

for (const [name, qa] of [
  ['already passed on the recorded commit', { passedAt: 'abc1234' }],
  ['already ran on the recorded commit, resuming past it', { ranAtHead: 'abc1234' }],
]) {
  test(`a waiting pipeline that will skip Browser QA (${name}) is not stopped`, T, async () => {
    const { task, run, calls, go } = await waitingBehind({ qa: { ui: true, ...qa } });
    assert.equal(qaInfo(task).stopsTask, false);
    stopQa(keyOf(task));
    go();
    assert.equal((await run).error.code, 'qa_stopped');
    await waitFor(() => !pipeline.isRunning(keyOf(task)), 'the pipeline to end');
    assert.notEqual(task.errorCode, 'stopped');
    assert.equal(calls.includes('composePrBody') || calls.includes('draftPrPhase'), true, 'it went on');
    assert.equal(calls.includes('browserQaPhase'), false);
  });
}

test('a waiting pipeline that refuses to stop (409) does not keep the click\'s pass burning', T, async () => {
  setup();
  const sessions = heldSdk();
  const task = taskOf({ state: 'error', browserQa: 'on', complexity: 'simple', fixedAt: 'abc1234', e2ePassedAt: 'abc1234' });
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  const calls = [];
  pipeline.pipelineHooks.run = (t) => pipeline.runPipeline(t, 'pr', stepsFor(t, calls));
  pipeline.startPipelineOf(task, 'pr');
  await waitFor(() => task.log.some((l) => /waiting for it to end/.test(l.line)), 'the wait');
  task.moving = { step: 'files' };
  assert.equal(stopQa(keyOf(task)).stopping, true);
  assert.equal(sessions[0].interrupted, true);
  assertStopped(task, await run);
  await waitFor(() => !pipeline.isRunning(keyOf(task)), 'the pipeline to end');
  delete task.moving;
  assert.equal(task.errorCode, 'stopped');
  assert.equal(calls.includes('browserQaPhase'), false);
});

test('the session is interrupted before the look at its processes ends', T, async () => {
  setup();
  const sessions = heldSdk();
  const held = claudeHooks.query;
  claudeHooks.query = (args) => { args.options.onProcessSpawned?.(4242); return held(args); };
  claudeHooks.killTree = async () => {};
  let seen;
  claudeHooks.captureTree = () => new Promise((r) => { seen = r; });
  claudeHooks.endCaptured = async () => {};
  const task = taskOf({ state: 'error' });
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  stopQa(keyOf(task));
  assert.equal(sessions[0].interrupted, true, 'at once, with the snapshot still running');
  await waitFor(() => seen, 'the snapshot');
  seen([]);
  assertStopped(task, await run);
});

/** The real pipeline body up to Browser QA, everything else faked. */
function stepsFor(task, calls) {
  const s = (name, fn) => async (...args) => { calls.push(name); return fn?.(...args); };
  return {
    getIssue: async () => issueOf(task),
    classifyIssue: s('classifyIssue', async () => ({ state: 'assigned', branches: [], prs: [], reasons: [] })),
    isProjectWorktree: async () => true,
    ensureWorktree: s('ensureWorktree'),
    bringMain: s('bringMain', async () => ({ merged: false, behind: 0, conflicts: [], blocked: null })),
    headCommit: async () => 'abc1234',
    hasCommits: async () => true,
    continuationContext: async () => '',
    triagePhase: s('triagePhase'),
    prepareDependencies: s('prepareDependencies', async () => ({ ok: true })),
    fixPhase: s('fixPhase'),
    testPhase: s('testPhase'),
    browserQaPhase: s('browserQaPhase'),
    composePrBody: s('composePrBody'),
    draftPrPhase: s('draftPrPhase'),
    generateDemoSteps: s('generateDemoSteps'),
  };
}

test('stopping a click also stops the pipeline waiting on it: no new pass', T, async () => {
  setup();
  const sessions = heldSdk();
  const task = taskOf({ state: 'error', browserQa: 'on', complexity: 'simple', fixedAt: 'abc1234', e2ePassedAt: 'abc1234' });
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  const calls = [];
  pipeline.pipelineHooks.run = (t) => pipeline.runPipeline(t, 'pr', stepsFor(task, calls));
  pipeline.startPipelineOf(task, 'pr');
  await waitFor(() => task.log.some((l) => /waiting for it to end/.test(l.line)), 'the wait');
  stopQa(keyOf(task));
  assertStopped(task, await run);
  await waitFor(() => !pipeline.isRunning(keyOf(task)), 'the pipeline to end');
  assert.equal(task.errorCode, 'stopped');
  assert.equal(calls.includes('browserQaPhase'), false);
  assert.equal(sessions.length, 1);
});

test('stop of a pipeline in browser_qa stops the task and marks the pass', T, async () => {
  setup();
  const sessions = heldSdk();
  const task = taskOf();
  pipeline.pipelineHooks.run = async (t) => {
    t.phase = 'browser_qa';
    store.setState(t, 'browser_qa');
    await PIPELINE_STEPS.runQaOnce(t, issueOf(t));
  };
  pipeline.startPipelineOf(task, 'browser_qa');
  await waitFor(() => sessions.length === 1, 'the plan session');
  const info = qaInfo(task);
  assert.deepEqual([info.stoppable, info.stopping, info.progress.stage], [true, false, 'plan']);
  assert.equal(stopQa(keyOf(task)).stopping, true);
  await waitFor(() => !pipeline.isRunning(keyOf(task)), 'the run to end');
  assert.equal(sessions[0].interrupted, true);
  assert.equal(task.errorCode, 'stopped');
  assert.equal(task.qa.runError.code, 'qa_stopped');
  assert.equal(task.runs.at(-1).outcome, 'stopped');
  assert.equal(task.qaProgress, undefined);
});

test('a stopped local session ends the processes seen below its CLI', T, async () => {
  setup();
  const sessions = heldSdk();
  const held = claudeHooks.query;
  claudeHooks.query = (args) => { args.options.onProcessSpawned?.(4242); return held(args); };
  claudeHooks.killTree = async () => {};
  const ended = [];
  claudeHooks.captureTree = async (pid) => [{ pid, start: 1 }, { pid: pid + 1, start: 2 }];
  claudeHooks.endCaptured = async (tree) => { ended.push(...tree.map((p) => p.pid)); };
  const task = taskOf({ state: 'error' });
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  stopQa(keyOf(task));
  assertStopped(task, await run);
  assert.deepEqual(ended, [4242, 4243]);
});

test('stepMedianMs: median per step of earlier pass/fail runs; null without history', () => {
  const run = (id, seconds, steps, outcome = 'pass') => ({
    id, kind: 'qa', outcome, startedAt: new Date(0).toISOString(), endedAt: new Date(seconds * 1000).toISOString(), counts: { passed: steps, failed: 0, unverified: 0 },
  });
  assert.equal(stepMedianMs([]), null);
  assert.equal(stepMedianMs([run('a', 10, 1), run('b', 60, 2), run('c', 1000, 2, 'stopped'), run('d', 100, 2)]), 30_000);
  assert.equal(stepMedianMs([run('a', 10, 1)], 'a'), null);
});

test('predicted to skip, but the commit changed after Stop: it is stopped instead of paying for a pass', T, async () => {
  const { task, run, calls, head, go } = await waitingBehind({ qa: { ui: true, passedAt: 'abc1234' } });
  assert.equal(qaInfo(task).stopsTask, false);
  stopQa(keyOf(task));
  head.sha = 'def5678';
  go();
  assert.equal((await run).error.code, 'qa_stopped');
  await waitFor(() => !pipeline.isRunning(keyOf(task)), 'the pipeline to end');
  assert.equal(task.errorCode, 'stopped');
  assert.equal(calls.includes('browserQaPhase'), false);
});

test('a run behind the click that the mode pauses before Browser QA is not stopped by Stop', T, async () => {
  setup();
  const sessions = heldSdk();
  const task = taskOf({ state: 'error', mode: 'manual' });
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  let go;
  pipeline.pipelineHooks.run = () => new Promise((r) => { go = r; });
  pipeline.startPipelineOf(task, 'pr');
  await waitFor(() => go, 'the run');
  assert.equal(qaInfo(task).stopsTask, false);
  stopQa(keyOf(task));
  assertStopped(task, await run);
  go();
  await waitFor(() => !pipeline.isRunning(keyOf(task)), 'the run to end');
  assert.notEqual(task.errorCode, 'stopped');
});

// Last: the quota hit leaves a hold on the board.
test('an error after Stop while condensing keeps its own reason, not qa_stopped', T, async () => {
  setup();
  let writing = null;
  quietGit({
    ffmpeg: async (args, { signal }) => {
      if (args.includes('-filters')) return { ok: true, code: 0, stdout: ' mpdecimate  select  setpts  showinfo ', stderr: '' };
      if (args.at(-1) === '-') return { ok: true, code: 0, stdout: '', stderr: '' };
      writing = args.at(-1);
      await new Promise((r) => { signal.addEventListener('abort', r, { once: true }); });
      return { ok: false, code: -3, stdout: '', stderr: 'aborted' };
    },
  });
  const sessions = heldSdk();
  const task = taskOf({ state: 'error' });
  const run = click(task);
  await waitFor(() => sessions.length === 1, 'the plan session');
  sessions[0].answer(PLAN);
  await waitFor(() => sessions.length === 2, 'the run session');
  mkdirSync(path.join(qaDirOf(task), 'results', 'q1'), { recursive: true });
  writeFileSync(path.join(qaDirOf(task), 'results', 'q1', 'video.webm'), 'raw');
  sessions[1].quota();
  sessions[1].answer('out of quota');
  await waitFor(() => writing, 'ffmpeg writing');
  stopQa(keyOf(task));
  const { error } = await run;
  assert.notEqual(error.code, 'qa_stopped');
  assert.equal(task.qa.runError.code, 'qa_quota');
  assert.equal(task.runs.at(-1).outcome, 'quota');
});
