// The card's «Run Browser QA / Run again» shows only what that run produced.
//
// A click inherits nothing (no carried steps, no earlier attempt in the plan's
// prompt), clears the QA folder and the card's results BEFORE the stack starts
// — checked from inside `qaHooks.ensureStackRunning` — and, when it then
// fails, leaves the panel empty with the reason stored on the task. A refused
// click deletes nothing. The pipeline's own retries still carry, every pass
// gets its own `runId` (the evidence URLs are versioned with it), and a
// pipeline that reaches Browser QA while a click's pass runs waits for it.
// No real model and no real stack: `claudeHooks.query` is a fake.
import { DATA_DIR } from './isolate.mjs';

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';

const DIR = tempDir('hfsmon-qa-manual-');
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
const { carryFor, manualQaRecord, qaRunMark } = await import('../src/qa.js');
const { api } = await import('../../web/src/api.js');
const { qaRunErrorOf, qaClearedForRun } = await import('../../web/src/components/qaNote.js');
const pipeline = await import('../src/pipeline.js');

const { settings } = await import('../src/settings.js');
const { replayHooks } = await import('../src/qareplay.js');

const { PIPELINE_STEPS, qaHooks, runBrowserQa, gitBusyReason } = pipeline;

const savedStacksDir = process.env.HFSMON_STACKS_DIR;
const savedHooks = { ...qaHooks };
const savedQuery = claudeHooks.query;
const savedExec = localMachine().exec;

const entry = (id, repo) => ({
  id, name: id, repoPath: CHECKOUT, worktreeRoot: WT_ROOT, repo, assignee: 'nobody', reviewer: null,
  overrides: { e2e: null, stack: null, qa: null },
});

before(() => {
  process.env.HFSMON_STACKS_DIR = STACKS;
  mkdirSync(CHECKOUT, { recursive: true });
  mkdirSync(path.join(STACKS, 'acme'), { recursive: true });
  writeFileSync(path.join(STACKS, 'acme', 'filed.json'), JSON.stringify(RECIPE));
  saveProjects([
    { id: 'hfs', name: 'hfs', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: config.github.repo ?? null, assignee: config.github.assignee, reviewer: config.github.reviewer, overrides: {} },
    entry('filed', 'acme/filed'),
    entry('bare', 'acme/bare'),
  ]);
});

afterEach(() => {
  Object.assign(qaHooks, savedHooks);
  claudeHooks.query = savedQuery;
  localMachine().exec = savedExec;
});

after(() => {
  if (savedStacksDir === undefined) delete process.env.HFSMON_STACKS_DIR;
  else process.env.HFSMON_STACKS_DIR = savedStacksDir;
  store.flush();
});

let n = 7900;
function taskOf(project, fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, project);
  task.worktreePath = path.join(WT_ROOT, String(n));
  task.branch = `fix/${n}`;
  mkdirSync(task.worktreePath, { recursive: true });
  return Object.assign(task, fields);
}
const issueOf = (task) => ({ number: task.issue, title: 'Titulo', labels: [], body: 'cuerpo' });
const linesOf = (task, phase) => task.log.filter((l) => l.phase === phase).map((l) => l.line);
const tick = () => new Promise((r) => { setImmediate(r); });
const qaDirOf = (task) => path.join(WT_ROOT, '.qa', String(task.issue));

const HEAD = 'abc1234';
function quietGit() {
  const gitOut = (args) => {
    if (args.includes('--git-common-dir')) return path.join(CHECKOUT, '.git');
    if (args.includes('rev-parse') && args.includes('HEAD')) return HEAD;
    return '';
  };
  localMachine().exec = async (_file, args = []) => ({ ok: true, code: 0, stdout: `${gitOut(args)}\n`, stderr: '' });
}

function fakeSdk(answer) {
  const prompts = [];
  claudeHooks.query = ({ prompt }) => {
    const sent = [];
    let closed = false;
    (async () => { for await (const m of prompt) sent.push(m); closed = true; })();
    return (async function* stream() {
      await tick();
      const asked = String(sent[0]?.message?.content ?? '');
      prompts.push(asked);
      const text = answer(asked);
      const uuid = sent[0]?.uuid;
      yield { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-haiku-4-5' };
      yield { type: 'assistant', user_message_uuid: uuid, session_id: 's1', message: { role: 'assistant', content: [{ type: 'text', text }] } };
      yield { type: 'result', subtype: 'success', result: text, num_turns: 1, total_cost_usd: 0, session_id: 's1', user_message_uuid: uuid, user_message_uuids: [uuid] };
      for (let i = 0; i < 500 && !closed; i += 1) await new Promise((r) => { setTimeout(r, 1); });
    })();
  };
  return prompts;
}

const RUNNING = { status: 'running', services: { web: { label: 'web', url: 'http://127.0.0.1:1', localUrl: 'http://127.0.0.1:1', healthy: true } } };
const STEP_Q1 = { id: 'q1', what: 'abrir la portada', expect: 'carga sin errores', longWait: false, scenario: '' };
const STEP_Q2 = { id: 'q2', what: 'abrir el listado', expect: 'aparece la tabla', longWait: false, scenario: '' };
// The refined plan repeats q1 word for word and claims it as already proven.
const PLAN_CARRYING = `QA_PLAN: ${JSON.stringify({ ui: true, steps: [{ ...STEP_Q1, carried: true }, STEP_Q2] })}`;
const RESULTS_FAIL = (ids) => `QA_RESULTS: ${JSON.stringify({ steps: ids.map((id) => ({ id, status: 'fail', note: 'no carga', evidence: [] })), verdict: 'fail', summary: 'It fails.' })}`;
const isPlanPrompt = (p) => p.startsWith('PLANIFICA') || p.includes('PLANIFICA (no ejecutes)');

/**
 * A task whose previous attempt failed with q1 passed (its screenshot on
 * disk) and q2 failed: what a pipeline retry carries from.
 */
function failedAttempt(fields = {}, project = 'filed') {
  const task = taskOf(project, fields);
  const qaDir = qaDirOf(task);
  mkdirSync(path.join(qaDir, 'results'), { recursive: true });
  writeFileSync(path.join(qaDir, 'results', 'q1-portada.png'), 'png');
  writeFileSync(path.join(qaDir, 'old.spec.ts'), '// stale');
  task.qa = {
    ui: true,
    triageStack: 'yes',
    initial: { ui: true, steps: [STEP_Q1, STEP_Q2] },
    plan: { ui: true, steps: [STEP_Q1, STEP_Q2] },
    dir: qaDir,
    machine: localMachine().name,
    runId: 'old0run0',
    results: { verdict: 'fail', steps: [], summary: 'old', counts: { passed: 1, failed: 1, unverified: 0 } },
    evidence: [{ path: 'results/q1-portada.png', name: 'q1-portada.png', kind: 'image', steps: ['q1'] }],
    videos: { 'results/q1/video.webm': { condensed: true, cuts: [] } },
    ranAt: '2026-12-01T00:00:00.000Z',
    passedAt: HEAD,
    ranAtHead: HEAD,
    forcedNoUiAt: HEAD,
    carry: {
      attempt: 1, at: HEAD, dir: qaDir, machine: localMachine().name,
      steps: [
        { step: STEP_Q1, status: 'pass', note: 'ok', evidence: ['results/q1-portada.png'], at: HEAD },
        { step: STEP_Q2, status: 'fail', note: 'no carga', evidence: [], at: HEAD },
      ],
    },
  };
  return task;
}

// ---------------------------------------------------------------------------
// The pure parts

test('carryFor: a manual pass carries nothing; the pipeline keeps the usable carry', () => {
  const carry = { dir: '/qa/1', machine: 'local', steps: [{}] };
  assert.equal(carryFor(carry, { manual: true, dir: '/qa/1', machine: 'local' }), null);
  assert.equal(carryFor(carry, { manual: false, dir: '/qa/1', machine: 'local' }), carry);
  assert.equal(carryFor(carry, { dir: '/qa/2', machine: 'local' }), null, 'another attempt\'s directory still does not count');
});

test('manualQaRecord keeps only the triage\'s plan and verdict, plus the new runId', () => {
  const qa = { ui: true, triageStack: 'yes', initial: { ui: true, steps: [] }, plan: {}, results: {}, evidence: [1], videos: { a: 1 }, carry: {}, ranAt: 'x', passedAt: 'h', ranAtHead: 'h', dir: '/d', machine: 'm', forcedNoUiAt: 'h', runError: { code: 'x' }, runId: 'old' };
  assert.deepEqual(manualQaRecord(qa, 'new1'), { ui: true, triageStack: 'yes', initial: { ui: true, steps: [] }, runId: 'new1' });
  assert.deepEqual(manualQaRecord(null, 'r'), { runId: 'r' });
  // The panel's optimistic copy keeps the same fields.
  assert.deepEqual(qaClearedForRun(qa), { ui: true, triageStack: 'yes', initial: { ui: true, steps: [] } });
  assert.equal(qaRunMark('ab12cd34'), 'qa-ab12cd34');
});

test('qaRunErrorOf: a known code reads translated with the server line as detail; none is null', () => {
  const errors = { qa_no_plan: 'No plan.' };
  assert.equal(qaRunErrorOf(null, errors), null);
  assert.equal(qaRunErrorOf({ ui: true }, errors), null);
  assert.deepEqual(qaRunErrorOf({ runError: { code: 'qa_no_plan', message: 'server says' } }, errors), { text: 'No plan.', detail: 'server says' });
  assert.deepEqual(qaRunErrorOf({ runError: { code: null, message: 'stack failed' } }, errors), { text: 'stack failed', detail: null });
});

test('the evidence URL carries the pass\'s runId (and differs between two runs); without one it is unchanged', () => {
  const a = api.qaEvidenceUrl('filed', 7, 'results/q1 x.png', 'aaaa1111');
  const b = api.qaEvidenceUrl('filed', 7, 'results/q1 x.png', 'bbbb2222');
  assert.notEqual(a, b);
  assert.match(a, /\/qa\/evidence\/results\/q1%20x\.png\?run=aaaa1111$/);
  assert.match(api.qaEvidenceUrl('filed', 7, 'results/q1.png'), /\/qa\/evidence\/results\/q1\.png$/);
});

// ---------------------------------------------------------------------------
// The button

/** A click's pass that ends with `verdict`; answers what was there when the phone replay began, or null when it did not. */
async function passWithPhone(verdict, on, start = (task) => runBrowserQa(keyOf(task))) {
  quietGit();
  qaHooks.ensureStackRunning = async () => RUNNING;
  qaHooks.issueFor = async (task) => issueOf(task);
  const task = failedAttempt();
  fakeSdk((asked) => {
    if (isPlanPrompt(asked)) return PLAN_CARRYING;
    writeFileSync(path.join(qaDirOf(task), 'qa.spec.ts'), '// q1 q2');
    return RESULTS_FAIL(['q1', 'q2']).replaceAll('"fail"', `"${verdict}"`).replaceAll('"evidence":[]', '"evidence":["results/q1.png"]');
  });
  const { resolve } = replayHooks;
  let during = null;
  settings.qaPhoneFor = () => on;
  replayHooks.resolve = async (_m, { timeLeft }) => {
    const saved = JSON.parse(readFileSync(path.join(DATA_DIR, 'tasks.filed.json'), 'utf8'));
    during = {
      qa: structuredClone(task.qa), busy: gitBusyReason(task), run: structuredClone(task.runs.at(-1)), timeLeft: timeLeft(),
      saved: structuredClone(Object.values(saved.tasks ?? saved).find((t) => t.issue === task.issue)),
    };
    return null;                                          // no Playwright: the replay ends here
  };
  try {
    await start(task);
  } finally {
    delete settings.qaPhoneFor;
    replayHooks.resolve = resolve;
  }
  assert.equal(task.qa.results.verdict, verdict);
  assert.equal(gitBusyReason(task), null);
  return { task, during };
}

test('a pass with the setting on is replayed on a phone after its result is saved, and the worktree is busy until it ends', async () => {
  const { task, during } = await passWithPhone('pass', true);
  assert.equal(during.qa.results.verdict, 'pass');
  assert.equal(during.qa.ranAtHead, HEAD);
  assert.equal(during.qa.replay.running.trigger, 'auto');
  assert.equal(during.busy, 'Browser QA is running');
  assert.deepEqual([task.qa.replay.running, task.qa.replay.error.code, task.qa.replay.error.commit], [null, 'no_playwright', HEAD]);
  assert.equal(task.qa.passedAt, HEAD);
  assert.equal(task.qa.servers.web.localUrl, 'http://127.0.0.1:1');
});

test('the replay after a pass starts with that run closed and on disk, and has minutes, not an hour', async () => {
  const { during } = await passWithPhone('pass', true, (task) => {
    task.qa.carry = null;
    return PIPELINE_STEPS.runQaOnce(task, issueOf(task));
  });
  assert.equal(during.run.outcome, 'pass');
  assert.ok(during.run.endedAt);
  assert.equal(during.saved.runs.at(-1).outcome, 'pass', 'a restart now does not call it interrupted');
  assert.deepEqual([during.saved.qa.passedAt, during.saved.qa.results.verdict], [HEAD, 'pass']);
  assert.ok(during.timeLeft <= 5 * 60_000, `${during.timeLeft} ms`);
});

test('nothing is replayed when the verdict is not a pass, or the setting is off', async () => {
  for (const [verdict, on] of [['fail', true], ['unverified', true], ['pass', false]]) {
    const { task, during } = await passWithPhone(verdict, on);
    assert.deepEqual([during, task.qa.replay], [null, null], `${verdict}, ${on}`);
  }
});

test('manual run over a failed attempt with passed steps: nothing is carried, the whole plan runs', async () => {
  quietGit();
  qaHooks.ensureStackRunning = async () => RUNNING;
  qaHooks.issueFor = async (task) => issueOf(task);
  const prompts = fakeSdk((asked) => (isPlanPrompt(asked) ? PLAN_CARRYING : RESULTS_FAIL(['q1', 'q2'])));
  const task = failedAttempt();
  await runBrowserQa(keyOf(task));

  const planPrompt = prompts.find(isPlanPrompt);
  const runPrompt = prompts.find((p) => !isPlanPrompt(p));
  assert.ok(planPrompt && runPrompt, 'both sessions ran');
  assert.match(planPrompt, /este es el primer intento/, 'no earlier attempt in the plan prompt');
  assert.doesNotMatch(planPrompt, /YA PASÓ/);
  assert.doesNotMatch(planPrompt, /sólo en un paso que el intento anterior dejó en/, 'no continuity contract');
  assert.match(runPrompt, /\*\*q1\*\*/, 'q1 runs again');
  assert.match(runPrompt, /\*\*q2\*\*/);
  assert.doesNotMatch(runPrompt, /ya quedaron probados/);
  assert.match(runPrompt, new RegExp(qaRunMark(task.qa.runId)), 'the run prompt carries this pass\'s mark');
  assert.ok(!linesOf(task, 'qa').some((l) => /reused/.test(l)));
  assert.equal(task.qa.results.steps.find((s) => s.id === 'q1').status, 'fail', 'q1 is this run\'s, not the old pass');
  assert.ok(!task.qa.results.steps.some((s) => s.carriedFrom), 'no carried step in the verdict');
  assert.equal(existsSync(path.join(qaDirOf(task), 'results', 'q1-portada.png')), false, 'the old screenshot is gone');
  assert.notEqual(task.qa.runId, 'old0run0');
  assert.equal(task.qa.runError, null);
  assert.equal(task.qaBusy, false);
});

test('manual run: the folder and the card are empty BEFORE the stack starts; a failure then keeps the panel empty with the reason', async () => {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  const task = failedAttempt();
  const qaDir = qaDirOf(task);
  let seen = null;
  qaHooks.ensureStackRunning = async () => {
    seen = { folder: existsSync(qaDir), qa: structuredClone(task.qa), busy: task.qaBusy };
    throw Object.assign(new Error('the stack did not come up'), { status: 500 });
  };
  await assert.rejects(() => runBrowserQa(keyOf(task)), /the stack did not come up/);

  assert.ok(seen, 'the stack was asked for');
  assert.equal(seen.folder, false, 'the QA folder was deleted before the stack started');
  assert.equal(seen.busy, true);
  for (const key of ['results', 'evidence', 'videos', 'plan', 'carry', 'ranAt', 'passedAt', 'ranAtHead', 'dir', 'machine', 'forcedNoUiAt']) {
    assert.equal(seen.qa[key], undefined, `qa.${key} is cleared before the stack`);
  }
  assert.deepEqual(seen.qa.initial, { ui: true, steps: [STEP_Q1, STEP_Q2] }, 'the triage plan stays');
  assert.equal(seen.qa.ui, true);
  assert.equal(seen.qa.triageStack, 'yes');
  assert.match(seen.qa.runId, /^[0-9a-f]{8}$/);

  // After the failure: nothing previous came back, and the reason is stored.
  assert.equal(task.qa.results, undefined);
  assert.equal(task.qa.evidence, undefined);
  assert.equal(task.qa.passedAt, undefined);
  assert.equal(task.qa.ranAtHead, undefined);
  assert.equal(task.qa.carry, undefined);
  assert.match(task.qa.runError.message, /the stack did not come up/);
  assert.equal(task.qa.runError.code, null);
  assert.equal(task.qaBusy, false);
});

test('manual run that dies at the plan: qa_no_plan is stored on the task; the next run clears it', async () => {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  qaHooks.ensureStackRunning = async () => RUNNING;
  fakeSdk(() => 'sin plan');
  const task = failedAttempt();
  await assert.rejects(() => runBrowserQa(keyOf(task)), (e) => e.code === 'qa_no_plan');
  assert.equal(task.qa.runError.code, 'qa_no_plan');
  assert.equal(task.qa.results, undefined);

  fakeSdk((asked) => (isPlanPrompt(asked) ? PLAN_CARRYING : RESULTS_FAIL(['q1', 'q2'])));
  let during;
  qaHooks.ensureStackRunning = async () => { during = task.qa.runError; return RUNNING; };
  await runBrowserQa(keyOf(task));
  assert.equal(during, undefined, 'the stored reason is gone as soon as the next pass starts');
  assert.equal(task.qa.runError, null);
});

test('a refused click deletes nothing: the folder and the card stay as they were', async () => {
  quietGit();
  let started = false;
  qaHooks.ensureStackRunning = async () => { started = true; return RUNNING; };
  qaHooks.issueFor = async (task) => issueOf(task);
  // No servers anywhere: refused with qa_no_stack.
  const task = failedAttempt({}, 'bare');
  const before = structuredClone(task.qa);
  await assert.rejects(() => runBrowserQa(keyOf(task)), (e) => e.code === 'qa_no_stack');
  assert.equal(started, false);
  assert.deepEqual(task.qa, before);
  assert.ok(existsSync(path.join(qaDirOf(task), 'results', 'q1-portada.png')));
  assert.ok(existsSync(path.join(qaDirOf(task), 'old.spec.ts')));

  // Refused because the task is working: the same.
  task.state = 'fixing';
  await assert.rejects(() => runBrowserQa(keyOf(task)), /The task is working/);
  assert.deepEqual(task.qa, before);
  assert.ok(existsSync(path.join(qaDirOf(task), 'results', 'q1-portada.png')));
  task.state = 'error';
});

// ---------------------------------------------------------------------------
// The pipeline

test('an automatic retry over the same state still carries the passed step', async () => {
  quietGit();
  qaHooks.ensureStackRunning = async () => RUNNING;
  const prompts = fakeSdk((asked) => (isPlanPrompt(asked) ? PLAN_CARRYING : RESULTS_FAIL(['q2'])));
  const task = failedAttempt();
  const oldRun = task.qa.runId;
  const outcome = await PIPELINE_STEPS.runQaOnce(task, issueOf(task));
  assert.equal(outcome.verdict, 'fail');

  const planPrompt = prompts.find(isPlanPrompt);
  const runPrompt = prompts.find((p) => !isPlanPrompt(p));
  assert.match(planPrompt, /YA PASÓ/, 'the plan prompt shows the earlier attempt');
  assert.match(runPrompt, /ya quedaron probados/, 'q1 is carried');
  assert.doesNotMatch(runPrompt, /\*\*q1\*\*/);
  assert.ok(existsSync(path.join(qaDirOf(task), 'results', 'q1-portada.png')), 'its evidence stays');
  assert.ok(task.qa.results.steps.find((s) => s.id === 'q1').carriedFrom);
  assert.match(task.qa.runId, /^[0-9a-f]{8}$/);
  assert.notEqual(task.qa.runId, oldRun, 'a pipeline pass gets its own runId too');
});

test('a pipeline reaching Browser QA while a click\'s pass runs waits for it, then reads what it left', async () => {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  let release;
  const gate = new Promise((r) => { release = r; });
  let manualEnded = false;
  qaHooks.ensureStackRunning = async () => { await gate; throw new Error('STOP-HERE'); };
  const task = failedAttempt({ state: 'error', browserQa: 'on', complexity: 'simple', fixedAt: HEAD, e2ePassedAt: HEAD });
  const manual = runBrowserQa(keyOf(task)).catch((e) => e).finally(() => { manualEnded = true; });
  // Let the click reach the stack.
  for (let i = 0; i < 200 && !task.qa.runId?.match(/^[0-9a-f]{8}$/); i += 1) await new Promise((r) => { setTimeout(r, 5); });
  assert.equal(task.qaBusy, true);

  const calls = [];
  const step = (name, fn) => async (...args) => { calls.push(name); return fn?.(...args); };
  const steps = {
    getIssue: async () => issueOf(task),
    classifyIssue: step('classifyIssue', async () => ({ state: 'assigned', branches: [], prs: [], reasons: [] })),
    isProjectWorktree: async () => true,
    ensureWorktree: step('ensureWorktree'),
    bringMain: step('bringMain', async () => ({ merged: false, behind: 0, conflicts: [], blocked: null })),
    headCommit: async () => HEAD,
    hasCommits: async () => true,
    continuationContext: async () => '',
    triagePhase: step('triagePhase'),
    prepareDependencies: step('prepareDependencies', async () => ({ ok: true })),
    fixPhase: step('fixPhase'),
    testPhase: step('testPhase'),
    browserQaPhase: step('browserQaPhase', async () => { assert.equal(manualEnded || task.qaBusy === false, true, 'the click\'s pass ended first'); }),
    composePrBody: step('composePrBody'),
    draftPrPhase: step('draftPrPhase', async (t) => { t.prNumber = 1; t.prUrl = 'https://x/pull/1'; }),
    generateDemoSteps: step('generateDemoSteps'),
  };
  const run = pipeline.runPipeline(task, 'pr', steps);
  for (let i = 0; i < 200 && !linesOf(task, 'qa').some((l) => /waiting for it to end/.test(l)); i += 1) await new Promise((r) => { setTimeout(r, 5); });
  assert.ok(linesOf(task, 'qa').some((l) => /waiting for it to end/.test(l)), 'the wait is logged');
  assert.equal(calls.includes('browserQaPhase'), false, 'not entered while the click runs');

  release();
  await run;
  const refusal = await manual;
  assert.match(refusal.message, /STOP-HERE/);
  // The click cleared `passedAt` (it was HEAD): the pipeline saw that, and ran the phase.
  assert.ok(calls.includes('browserQaPhase'));
  assert.ok(linesOf(task, 'qa').some((l) => /run from the card ended/.test(l)));
  assert.ok(!linesOf(task, 'qa').some((l) => /already passed on this commit/.test(l)), 'the stale passedAt was not read');
});

// ---------------------------------------------------------------------------
// Review fixes: the folder delete, two clicks at once, Stop during the wait,
// a task that does not want Browser QA, and the stale reason of a skipped pass.

/** The pipeline steps of a run that reaches Browser QA (as in the test above). */
function stepsFor(task, calls) {
  const step = (name, fn) => async (...args) => { calls.push(name); return fn?.(...args); };
  return {
    getIssue: async () => issueOf(task),
    classifyIssue: step('classifyIssue', async () => ({ state: 'assigned', branches: [], prs: [], reasons: [] })),
    isProjectWorktree: async () => true,
    ensureWorktree: step('ensureWorktree'),
    bringMain: step('bringMain', async () => ({ merged: false, behind: 0, conflicts: [], blocked: null })),
    headCommit: async () => HEAD,
    hasCommits: async () => true,
    continuationContext: async () => '',
    triagePhase: step('triagePhase'),
    prepareDependencies: step('prepareDependencies', async () => ({ ok: true })),
    fixPhase: step('fixPhase'),
    testPhase: step('testPhase'),
    browserQaPhase: step('browserQaPhase'),
    composePrBody: step('composePrBody'),
    draftPrPhase: step('draftPrPhase', async (t) => { t.prNumber = 1; t.prUrl = 'https://x/pull/1'; }),
    generateDemoSteps: step('generateDemoSteps'),
  };
}
const waitFor = async (cond) => { for (let i = 0; i < 400 && !cond(); i += 1) await new Promise((r) => { setTimeout(r, 5); }); };

test('manual run whose folder will not delete: the previous record stays whole (results, marks, dir, machine, runId) with qa_clean_failed', async () => {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  let started = false;
  qaHooks.ensureStackRunning = async () => { started = true; return RUNNING; };
  const fs = localMachine().fs;
  const savedRm = fs.rm;
  fs.rm = async () => { throw new Error('EPERM: operation not permitted, access denied'); };
  const task = failedAttempt();
  const before = structuredClone(task.qa);
  try {
    await assert.rejects(() => runBrowserQa(keyOf(task)), (e) => e.code === 'qa_clean_failed');
  } finally {
    fs.rm = savedRm;
  }
  assert.equal(started, false, 'the stack never started');
  const { runError, ...rest } = task.qa;
  assert.deepEqual(rest, before, 'nothing of the previous record is lost');
  assert.equal(runError.code, 'qa_clean_failed');
  assert.match(runError.message, /could not delete the previous Browser QA folder/);
  assert.equal(task.qa.runId, 'old0run0', 'its evidence keeps its own runId: never shown as this pass\'s');
  assert.ok(existsSync(path.join(qaDirOf(task), 'results', 'q1-portada.png')), 'the folder is still found by the record');
  assert.equal(task.qaBusy, false);
});

test('manual run: a transient failure deleting the folder is retried, and then the pass goes on', async () => {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  const fs = localMachine().fs;
  const savedRm = fs.rm;
  const savedBackoff = pipeline.retryHooks.backoff;
  pipeline.retryHooks.backoff = [1, 1, 1];
  let failures = 0;
  fs.rm = async (...args) => {
    if (failures === 0) { failures += 1; throw new Error('ETIMEDOUT: the share timed out'); }
    return savedRm.apply(fs, args);
  };
  let seenFolder = null;
  qaHooks.ensureStackRunning = async () => { seenFolder = existsSync(qaDirOf(task)); throw new Error('STOP-HERE'); };
  const task = failedAttempt();
  try {
    await assert.rejects(() => runBrowserQa(keyOf(task)), /STOP-HERE/);
  } finally {
    fs.rm = savedRm;
    pipeline.retryHooks.backoff = savedBackoff;
  }
  assert.equal(failures, 1);
  assert.equal(seenFolder, false, 'deleted on the retry, before the stack');
  assert.ok(linesOf(task, 'qa').some((l) => /deleting the previous Browser QA folder failed/.test(l)), 'the retry is logged');
  assert.equal(task.qa.evidence, undefined);
});

test('two clicks in the same tick: only one pass runs; the busy flag is taken before the first await', async () => {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  let stacks = 0;
  qaHooks.ensureStackRunning = async () => { stacks += 1; throw new Error('STOP-HERE'); };
  const task = failedAttempt();
  const first = runBrowserQa(keyOf(task));
  const second = runBrowserQa(keyOf(task));
  assert.equal(task.qaBusy, true, 'taken synchronously');
  await assert.rejects(() => second, /already in progress/);
  await assert.rejects(() => first, /STOP-HERE/);
  assert.equal(stacks, 1);
  assert.equal(task.qaBusy, false, 'released when the pass ends');
  // Released on an early refusal too (no worktree), so the next click is not stuck.
  const wt = task.worktreePath;
  task.worktreePath = path.join(DIR, 'nowhere', String(task.issue));
  await assert.rejects(() => runBrowserQa(keyOf(task)), /no worktree/);
  assert.equal(task.qaBusy, false);
  task.worktreePath = wt;
});

test('Stop ends a pipeline waiting for a click\'s pass; a task that does not want Browser QA does not wait at all', async () => {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  let release;
  const gate = new Promise((r) => { release = r; });
  qaHooks.ensureStackRunning = async () => { await gate; throw new Error('STOP-HERE'); };
  const savedRun = pipeline.pipelineHooks.run;
  const task = failedAttempt({ state: 'error', browserQa: 'on', complexity: 'simple', fixedAt: HEAD, e2ePassedAt: HEAD });
  const manual = runBrowserQa(keyOf(task)).catch((e) => e);
  await waitFor(() => task.qaBusy && /^[0-9a-f]{8}$/.test(task.qa.runId ?? ''));
  const calls = [];
  try {
    pipeline.pipelineHooks.run = (t) => pipeline.runPipeline(t, 'pr', stepsFor(t, calls));
    pipeline.startPipelineOf(task, 'pr');
    await waitFor(() => linesOf(task, 'qa').some((l) => /waiting for it to end/.test(l)));
    assert.ok(linesOf(task, 'qa').some((l) => /waiting for it to end/.test(l)));
    pipeline.stopTask(keyOf(task));
    await waitFor(() => !pipeline.isRunning(keyOf(task)));
    assert.equal(pipeline.isRunning(keyOf(task)), false, 'the stop ended the wait while the click still runs');
    assert.equal(task.qaBusy, true);
    assert.equal(task.errorCode, 'stopped');
    assert.equal(calls.includes('browserQaPhase'), false);

    // Not wanted: the same click in flight, and the pipeline goes straight on.
    task.browserQa = 'off';
    task.state = 'error';
    const calls2 = [];
    await pipeline.runPipeline(task, 'pr', stepsFor(task, calls2));
    assert.equal(linesOf(task, 'qa').filter((l) => /waiting for it to end/.test(l)).length, 1, 'no second wait');
    assert.ok(calls2.includes('draftPrPhase') || calls2.includes('composePrBody'), 'the run went on past Browser QA');
  } finally {
    pipeline.pipelineHooks.run = savedRun;
    release();
    await manual;
  }
  assert.equal(task.qaBusy, false);
});

test('a pipeline waits for a phone replay, and stopping the replay does not stop the pipeline', async () => {
  quietGit();
  const task = failedAttempt({ state: 'error', browserQa: 'on', complexity: 'simple', fixedAt: HEAD, e2ePassedAt: HEAD });
  Object.assign(task.qa, { results: { verdict: 'pass', steps: [] }, passedAt: 'older', ranAtHead: 'older' });
  writeFileSync(path.join(qaDirOf(task), 'qa.spec.ts'), '// q1 q2');
  qaHooks.ensureStackRunning = async (_key, { signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
  const savedRun = pipeline.pipelineHooks.run;
  const calls = [];
  try {
    const { ended } = await pipeline.startPhoneReplay(keyOf(task));
    pipeline.pipelineHooks.run = (t) => pipeline.runPipeline(t, 'pr', stepsFor(t, calls));
    pipeline.startPipelineOf(task, 'pr');
    await waitFor(() => linesOf(task, 'qa').some((l) => /waiting for them to end/.test(l)));
    assert.equal(calls.includes('browserQaPhase'), false);
    pipeline.stopQa(keyOf(task));
    await ended;
    assert.equal(task.qa.replay.error.code, 'stopped');
    await waitFor(() => !pipeline.isRunning(keyOf(task)));
    assert.ok(calls.includes('browserQaPhase'), 'its own Browser QA ran');
    assert.notEqual(task.errorCode, 'stopped');
  } finally {
    pipeline.pipelineHooks.run = savedRun;
  }
});

test('a skipping pass or a refused click keeps the earlier failed run\'s reason; a pass with a verdict of its own replaces it', async () => {
  quietGit();
  const old = { code: 'qa_no_plan', message: 'old', at: '2026-12-01T00:00:00.000Z' };
  // The pipeline skips (no servers): the panel keeps explaining the last failure.
  const task = failedAttempt({}, 'bare');
  task.qa.runError = { ...old };
  assert.equal(await PIPELINE_STEPS.runQaOnce(task, issueOf(task)), null, 'skipped: no servers');
  assert.deepEqual(task.qa.runError, old);
  assert.equal(task.qa.results.summary, 'old', 'nothing else changed');

  // A click refused the same way: the same.
  qaHooks.issueFor = async (t) => issueOf(t);
  await assert.rejects(() => runBrowserQa(keyOf(task)), (e) => e.code === 'qa_no_stack');
  assert.deepEqual(task.qa.runError, old);

  // A pass that reaches its own verdict («no UI»): the old reason no longer explains the panel.
  qaHooks.ensureStackRunning = async () => RUNNING;
  fakeSdk(() => `QA_PLAN: ${JSON.stringify({ ui: false, steps: [] })}`);
  const other = failedAttempt();
  other.qa.runError = { ...old };
  assert.equal(await PIPELINE_STEPS.runQaOnce(other, issueOf(other)), null);
  assert.equal(other.qa.ui, false);
  assert.equal(other.qa.runError, null);
});
