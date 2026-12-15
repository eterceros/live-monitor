// Browser QA asks for servers where the start asks: the recipe on the task's
// machine (`~/.config/live-monitor/stacks/<owner>/<repo>.json`, or the
// repository's `.board/stack.json`), not only the board's `config.stack`.
//
// A project registered with `overrides: { stack: null, qa: null }` (what every
// profile but hfs's writes) whose recipe lives in that file used to get a
// triage told «this project has no Browser QA», and a «Run Browser QA» button
// that returned `null` and showed nothing. Here: the triage, the pass, the
// button's refusals, a forced pass over a stored «no UI», and the panel's
// helper. No real model and no real stack: `claudeHooks.query` is a fake and
// `qaHooks.ensureStackRunning` answers with a made-up running stack.
import './isolate.mjs';

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';

const DIR = tempDir('hfsmon-qa-stack-');
const STACKS = path.join(DIR, 'stacks');
const CHECKOUT = path.join(DIR, 'app');
const WT_ROOT = path.join(DIR, 'app-wt');
const RECIPE = { services: { web: { command: 'node srv.cjs {port}' } } };

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { saveProjects } = await import('../src/projects.js');
const { localMachine, registerRunnerClient } = await import('../src/machine.js');
const { claudeHooks } = await import('../src/claude.js');
const { NO_QA_NOTE } = await import('../src/prompts.js');
const { stackAvailability } = await import('../src/stack.js');
const pipeline = await import('../src/pipeline.js');

const { errorBody } = await import('../src/errorbody.js');
const { keyOf } = await import('../src/keys.js');

const { PIPELINE_STEPS, qaHooks, retryHooks, FORCED_QA_NOTE, forcedQaPlan, triageCouldTell, qaInfo, runBrowserQa } = pipeline;

const entry = (id, repo) => ({
  id, name: id, repoPath: CHECKOUT, worktreeRoot: WT_ROOT, repo, assignee: 'nobody', reviewer: null,
  overrides: { e2e: null, stack: null, qa: null },
});

const savedStacksDir = process.env.HFSMON_STACKS_DIR;
const savedHooks = { ...qaHooks };
const savedQuery = claudeHooks.query;
const savedExec = localMachine().exec;
const savedBackoff = retryHooks.backoff;

before(() => {
  process.env.HFSMON_STACKS_DIR = STACKS;
  mkdirSync(CHECKOUT, { recursive: true });
  mkdirSync(path.join(STACKS, 'acme'), { recursive: true });
  writeFileSync(path.join(STACKS, 'acme', 'filed.json'), JSON.stringify(RECIPE));
  saveProjects([
    { id: 'hfs', name: 'hfs', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: config.github.repo ?? null, assignee: config.github.assignee, reviewer: config.github.reviewer, overrides: {} },
    // The recipe lives only in the machine's own file.
    entry('filed', 'acme/filed'),
    // No recipe anywhere.
    entry('bare', 'acme/bare'),
  ]);
});

afterEach(() => {
  Object.assign(qaHooks, savedHooks);
  claudeHooks.query = savedQuery;
  localMachine().exec = savedExec;
  retryHooks.backoff = savedBackoff;
});

after(() => {
  if (savedStacksDir === undefined) delete process.env.HFSMON_STACKS_DIR;
  else process.env.HFSMON_STACKS_DIR = savedStacksDir;
  delete config.machines;
  registerRunnerClient();
  store.flush();
});

let n = 7700;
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

/**
 * git on the local machine, without a repository: HEAD is a fixed commit, the
 * worktree answers to the project's checkout (what `isProjectWorktree` asks),
 * and everything else is empty.
 */
const HEAD = 'abc1234';
function quietGit() {
  const gitOut = (args) => {
    if (args.includes('--git-common-dir')) return path.join(CHECKOUT, '.git');
    if (args.includes('rev-parse') && args.includes('HEAD')) return HEAD;
    return '';
  };
  localMachine().exec = async (_file, args = []) => ({ ok: true, code: 0, stdout: `${gitOut(args)}\n`, stderr: '' });
}

/** A fake SDK: `answer(prompt)` is what each session says; every prompt is kept. */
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

/** A session that ends in error at once: enough to read the triage prompt. */
function failingSdk() {
  const prompts = [];
  claudeHooks.query = ({ prompt }) => {
    let closed = false;
    (async () => { for await (const m of prompt) prompts.push(m.message?.content); closed = true; })();
    return (async function* stream() {
      await tick();
      yield { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-haiku-4-5' };
      yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: 's1', num_turns: 0, total_cost_usd: 0 };
      for (let i = 0; i < 500 && !closed; i += 1) await new Promise((r) => { setTimeout(r, 1); });
    })();
  };
  return prompts;
}

const RUNNING = { status: 'running', services: { web: { label: 'web', url: 'http://127.0.0.1:1', localUrl: 'http://127.0.0.1:1', healthy: true } } };
const NOTE = NO_QA_NOTE.trim().slice(0, 40);

// ---------------------------------------------------------------------------
// The single source

test('stackAvailability: the machine\'s recipe file counts, no recipe is «no»', async () => {
  const filed = await stackAvailability({ project: 'filed' });
  assert.equal(filed.state, 'yes');
  assert.deepEqual(Object.keys(filed.stack.services), ['web']);
  const bare = await stackAvailability({ project: 'bare' });
  assert.equal(bare.state, 'no');
  assert.match(bare.reason, /acme\/bare\.json/);
});

test('stackAvailability on a runner: waits for the recipe (empty cache); offline after a read, the last copy answers', async () => {
  let down = false;
  const box = {
    name: 'devbox', kind: 'runner', path: path.posix, home: null,
    async info() { this.home = '/home/runner'; return {}; },
    fs: {
      async exists(p) { if (down) throw new Error('runner unreachable'); return p.endsWith('/.config/live-monitor/stacks/acme/filed.json'); },
      async readFile() { return JSON.stringify(RECIPE); },
    },
  };
  config.machines = { devbox: { kind: 'runner', url: 'http://127.0.0.1:9', token: 't' } };
  registerRunnerClient(() => box);
  try {
    assert.equal((await stackAvailability({ project: 'filed', machine: 'devbox' })).state, 'yes');
    assert.equal((await stackAvailability({ project: 'bare', machine: 'devbox' })).state, 'no');
    down = true;
    const filed = await stackAvailability({ project: 'filed', machine: 'devbox' });
    assert.equal(filed.state, 'yes');
    assert.match(filed.stale, /devbox.*unreachable/);
    // Its absence was read too: still a known «no».
    assert.equal((await stackAvailability({ project: 'bare', machine: 'devbox' })).state, 'no');
  } finally {
    delete config.machines;
    registerRunnerClient();
  }
});

test('stackAvailability on a runner never read: unreachable is «unknown», never «no»', async () => {
  let down = false;
  const box = {
    name: 'devbox', kind: 'runner', path: path.posix, home: null,
    async info() { this.home = '/home/runner'; return {}; },
    fs: {
      async exists(p) { if (down) throw new Error('runner unreachable'); return p.endsWith('/.config/live-monitor/stacks/acme/filed.json'); },
      async readFile() { return JSON.stringify(RECIPE); },
    },
  };
  // Another runner, so no copy from the test above is in its cache.
  config.machines = { devbox2: { kind: 'runner', url: 'http://127.0.0.1:9', token: 't' } };
  registerRunnerClient(() => box);
  try {
    down = true;
    const off = await stackAvailability({ project: 'filed', machine: 'devbox2' });
    assert.equal(off.state, 'unknown');
    assert.match(off.reason, /devbox2.*unreachable/);
    // Once it answers, a fresh read with an empty cache waits for the file.
    down = false;
    assert.equal((await stackAvailability({ project: 'filed', machine: 'devbox2' })).state, 'yes');
  } finally {
    delete config.machines;
    registerRunnerClient();
  }
});

test('a broken recipe still declares servers: «yes», with the reason', async () => {
  writeFileSync(path.join(STACKS, 'acme', 'broken.json'), '{ nope');
  saveProjects([...[entry('filed', 'acme/filed'), entry('bare', 'acme/bare')], entry('broken', 'acme/broken'),
    { id: 'hfs', name: 'hfs', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: config.github.repo ?? null, assignee: config.github.assignee, reviewer: config.github.reviewer, overrides: {} }]);
  const r = await stackAvailability({ project: 'broken' });
  assert.equal(r.state, 'yes');
  assert.match(r.invalid, /broken\.json/);
});

test('a broken recipe: the pipeline skips with «invalid stack recipe» and no error; the button gets qa_invalid_recipe', async () => {
  quietGit();
  let started = false;
  qaHooks.ensureStackRunning = async () => { started = true; return RUNNING; };
  const task = taskOf('broken', { browserQa: 'on' });
  await PIPELINE_STEPS.browserQaPhase(task, issueOf(task));
  assert.ok(linesOf(task, 'qa').some((l) => /invalid stack recipe: .*broken\.json/.test(l)), JSON.stringify(linesOf(task, 'qa')));
  assert.equal(started, false);
  await assert.rejects(
    () => PIPELINE_STEPS.runQaOnce(task, issueOf(task), { manual: true }),
    (e) => e.code === 'qa_invalid_recipe' && e.status === 409,
  );
});

// ---------------------------------------------------------------------------
// Triage

test('triage: a recipe only on the machine (stack:null, qa:null in the board) gets no «no Browser QA» note', async () => {
  const task = taskOf('filed');
  const prompts = failingSdk();
  await assert.rejects(() => PIPELINE_STEPS.triagePhase(task, issueOf(task)), /Triage failed/);
  assert.ok(prompts[0], 'the session opened');
  assert.ok(!prompts[0].includes(NOTE));
});

test('triage: no recipe anywhere keeps the note (as before)', async () => {
  const task = taskOf('bare');
  const prompts = failingSdk();
  await assert.rejects(() => PIPELINE_STEPS.triagePhase(task, issueOf(task)), /Triage failed/);
  assert.ok(prompts[0]?.includes(NOTE));
});

test('triage: an unreadable recipe is not «no app» — no note, and the log says it could not check', async () => {
  qaHooks.stackAvailability = async () => ({ state: 'unknown', stack: null, reason: 'could not read the stack recipe on devbox: offline' });
  const task = taskOf('bare');
  const prompts = failingSdk();
  await assert.rejects(() => PIPELINE_STEPS.triagePhase(task, issueOf(task)), /Triage failed/);
  assert.ok(!prompts[0].includes(NOTE));
  assert.ok(linesOf(task, 'qa').some((l) => /could not check.*offline/.test(l)), JSON.stringify(linesOf(task, 'qa')));
});

// ---------------------------------------------------------------------------
// The pass

test('runQaOnce with a recipe on the machine goes on to start the stack', async () => {
  quietGit();
  let asked = null;
  qaHooks.ensureStackRunning = async (key) => { asked = key; throw new Error('STOP-HERE'); };
  const task = taskOf('filed');
  await assert.rejects(() => PIPELINE_STEPS.runQaOnce(task, issueOf(task)), /STOP-HERE/);
  assert.ok(asked, 'the stack was asked for');
  assert.ok(!linesOf(task, 'qa').some((l) => /does not apply/.test(l)));
});

test('the pipeline without a recipe skips quietly; the button gets a refusal with its code', async () => {
  const task = taskOf('bare', { browserQa: 'on' });
  assert.equal(await PIPELINE_STEPS.runQaOnce(task, issueOf(task)), null);
  // Forced and without servers: the task does not land in `error`.
  await PIPELINE_STEPS.browserQaPhase(task, issueOf(task));
  await assert.rejects(
    () => PIPELINE_STEPS.runQaOnce(task, issueOf(task), { manual: true }),
    (e) => e.code === 'qa_no_stack' && e.status === 409 && /no stack recipe/.test(e.message),
  );
});

test('an unreachable runner: the pipeline retries, then stops at the phase (resumable) instead of going on; the button gets qa_stack_unknown', async () => {
  retryHooks.backoff = [0, 0, 0];
  let asked = 0;
  qaHooks.stackAvailability = async () => { asked += 1; return { state: 'unknown', stack: null, reason: 'could not read the stack recipe on devbox: offline' }; };
  const task = taskOf('filed');
  await assert.rejects(() => PIPELINE_STEPS.browserQaPhase(task, issueOf(task)), (e) => e.code === 'qa_stack_unknown');
  assert.equal(asked, 4, 'one try and three retries, as the stack gets');
  const lines = linesOf(task, 'qa');
  assert.ok(lines.some((l) => /retry 3 of 3/.test(l)), JSON.stringify(lines));
  assert.ok(lines.some((l) => /could not check.*offline.*runs when the task is resumed/.test(l)), JSON.stringify(lines));
  assert.ok(!lines.some((l) => /does not apply/.test(l)));

  // It answers on the second try: the pass goes on.
  asked = 0;
  qaHooks.stackAvailability = async () => { asked += 1; return asked < 2 ? { state: 'unknown', stack: null, reason: 'offline' } : { state: 'yes', stack: RECIPE, reason: null }; };
  quietGit();
  qaHooks.ensureStackRunning = async () => { throw new Error('STOP-HERE'); };
  await assert.rejects(() => PIPELINE_STEPS.runQaOnce(taskOf('filed'), issueOf(task)), /STOP-HERE/);
  assert.equal(asked, 2);

  qaHooks.stackAvailability = async () => ({ state: 'unknown', stack: null, reason: 'offline' });
  await assert.rejects(
    () => PIPELINE_STEPS.runQaOnce(task, issueOf(task), { manual: true }),
    (e) => e.code === 'qa_stack_unknown' && e.status === 503,
  );
});

// ---------------------------------------------------------------------------
// Forcing it

const PLAN_UI = 'QA_PLAN: {"ui":true,"steps":[{"id":"q1","what":"abrir la portada","expect":"carga sin errores"}]}';
const PLAN_NO_UI = 'QA_PLAN: {"ui":false,"steps":[]}';

test('a stored «no UI» with QA forced: the refined plan is told, and the pass runs (the #379 case, without a new triage)', async () => {
  quietGit();
  qaHooks.ensureStackRunning = async () => RUNNING;
  const prompts = fakeSdk((asked) => (asked.includes('PLANIFICA') ? (asked.includes('FORZÓ BROWSER QA') ? PLAN_UI : PLAN_NO_UI) : 'sin resultados'));
  const task = taskOf('filed', { browserQa: 'on', qa: { ui: false, initial: { ui: false, steps: [] }, carry: null } });
  assert.equal(pipeline.qaWanted(task), true);
  await PIPELINE_STEPS.browserQaPhase(task, issueOf(task));
  assert.ok(prompts[0].includes(FORCED_QA_NOTE.trim().slice(0, 40)), 'the refined plan was told QA was forced');
  assert.ok(prompts.some((p) => !p.includes('PLANIFICA')), 'the QA session ran');
  assert.equal(task.qa.ui, true);
  assert.ok(linesOf(task, 'qa').some((l) => /Browser QA with/.test(l)));
});

test('forced, but the refined plan still says «no UI» and the triage left no steps: an error for the button, the stored plan untouched', async () => {
  quietGit();
  qaHooks.ensureStackRunning = async () => RUNNING;
  fakeSdk(() => PLAN_NO_UI);
  const stored = { ui: false, initial: { ui: false, steps: [] }, carry: null };
  const task = taskOf('filed', { browserQa: 'on', qa: { ...stored } });
  await assert.rejects(
    () => PIPELINE_STEPS.runQaOnce(task, issueOf(task), { manual: true }),
    (e) => e.code === 'qa_forced_no_steps',
  );
  assert.equal(task.qa.plan, undefined, 'no «no UI» plan written over what was there');
  assert.ok(linesOf(task, 'qa').some((l) => /forced/.test(l)));
});

test('forcedQaPlan: the refined plan if it has UI, else the triage\'s steps, else nothing', () => {
  const steps = [{ id: 'q1', what: 'a', expect: 'b' }];
  assert.deepEqual(forcedQaPlan({ ui: true, steps }, null), { ui: true, steps });
  assert.deepEqual(forcedQaPlan({ ui: false, steps: [] }, { ui: true, steps }), { ui: true, steps });
  assert.equal(forcedQaPlan({ ui: false, steps: [] }, { ui: false, steps: [] }), null);
});

test('not forced, «no UI» from the refined plan: the button says so (qa_no_ui); the pipeline still stores it', async () => {
  quietGit();
  qaHooks.ensureStackRunning = async () => RUNNING;
  fakeSdk(() => PLAN_NO_UI);
  const task = taskOf('filed');
  await assert.rejects(() => PIPELINE_STEPS.runQaOnce(task, issueOf(task), { manual: true }), (e) => e.code === 'qa_no_ui');
  assert.equal(task.qa.ui, false);
  const other = taskOf('filed');
  assert.equal(await PIPELINE_STEPS.runQaOnce(other, issueOf(other)), null);
});

// ---------------------------------------------------------------------------
// What the panel is told

test('triageCouldTell: what the triage knew decides; older plans follow the rule they were made under', () => {
  assert.equal(triageCouldTell(taskOf('filed', { qa: { ui: false, triageStack: 'no' } })), false);
  assert.equal(triageCouldTell(taskOf('filed', { qa: { ui: false, triageStack: 'unknown' } })), true);
  assert.equal(triageCouldTell(taskOf('filed', { qa: { ui: false, triageStack: 'yes' } })), true);
  // Saved before the field: stack:null and qa:null in the board meant «no Browser QA» to that triage.
  assert.equal(triageCouldTell(taskOf('filed', { qa: { ui: false } })), false);
  // And one whose board declares both was told there was an app: its «no UI» stands.
  const boarded = { ...entry('boarded', 'acme/boarded'), overrides: { e2e: null, stack: RECIPE, qa: {} } };
  saveProjects([entry('filed', 'acme/filed'), entry('bare', 'acme/bare'), entry('broken', 'acme/broken'), boarded,
    { id: 'hfs', name: 'hfs', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: config.github.repo ?? null, assignee: config.github.assignee, reviewer: config.github.reviewer, overrides: {} }]);
  assert.equal(triageCouldTell(taskOf('boarded', { qa: { ui: false } })), true);
  assert.equal(qaInfo(taskOf('filed', { qa: { ui: false } })).triageCouldTell, false);
});

// ---------------------------------------------------------------------------
// The triage stores what it knew

test('a triage that ends stores qa.triageStack with its plan', async () => {
  const verdict = 'TRIAGE_RESULT: {"complexity":"simple","reason":"una línea","summary":"A one line fix."}';
  fakeSdk(() => `${verdict}\n${PLAN_UI}`);
  const filed = taskOf('filed');
  await PIPELINE_STEPS.triagePhase(filed, issueOf(filed));
  assert.equal(filed.complexity, 'simple');
  assert.equal(filed.qa?.ui, true);
  assert.equal(filed.qa.triageStack, 'yes');

  fakeSdk(() => `${verdict}\n${PLAN_NO_UI}`);
  const bare = taskOf('bare');
  await PIPELINE_STEPS.triagePhase(bare, issueOf(bare));
  assert.equal(bare.qa?.ui, false);
  assert.equal(bare.qa.triageStack, 'no');
  assert.equal(triageCouldTell(bare), false);
});

// ---------------------------------------------------------------------------
// A forced pass the refined plan refuses, in the pipeline

test('forced, refused by the refined plan in the pipeline: told once in the chat, and a resume on the same commit does not start the stack again', async () => {
  quietGit();
  let starts = 0;
  qaHooks.ensureStackRunning = async () => { starts += 1; return RUNNING; };
  const prompts = fakeSdk(() => PLAN_NO_UI);
  const task = taskOf('filed', { browserQa: 'on', qa: { ui: false, initial: { ui: false, steps: [] }, carry: null } });
  await PIPELINE_STEPS.browserQaPhase(task, issueOf(task));
  assert.equal(starts, 1);
  assert.equal(task.qa.forcedNoUiAt, HEAD);
  assert.equal(task.qa.plan, undefined, 'the stored verdict is not overwritten');
  const said = () => JSON.stringify(task).split('Browser QA was forced, but did not run').length - 1;
  assert.equal(said(), 1, 'the chat says it once');
  const asked = prompts.length;
  await PIPELINE_STEPS.browserQaPhase(task, issueOf(task));
  assert.equal(starts, 1, 'no second stack start on the same commit');
  assert.equal(prompts.length, asked, 'no second plan session');
  assert.ok(linesOf(task, 'qa').some((l) => /on this commit the refined plan already said/.test(l)));
  assert.equal(said(), 1, 'and not again on the resume');
});

// ---------------------------------------------------------------------------
// The button, through runBrowserQa: real qaBusy, real refusals

test('runBrowserQa without servers: refused with qa_no_stack (its API body carries the code) and qaBusy back to false', async () => {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  const task = taskOf('bare');
  let refusal;
  await assert.rejects(() => runBrowserQa(keyOf(task)), (e) => { refusal = e; return true; });
  assert.equal(refusal.status, 409);
  assert.deepEqual(errorBody(refusal), { error: refusal.message, code: 'qa_no_stack' });
  assert.equal(task.qaBusy, false);
});

test('runBrowserQa on a task that is busy: refused before anything, and qaBusy is left as it was', async () => {
  quietGit();
  let asked = false;
  qaHooks.issueFor = async (task) => { asked = true; return issueOf(task); };
  const working = taskOf('filed', { state: 'fixing' });
  await assert.rejects(() => runBrowserQa(keyOf(working)), /The task is working/);
  const running = taskOf('filed', { qaBusy: true });
  await assert.rejects(() => runBrowserQa(keyOf(running)), /already in progress/);
  assert.equal(running.qaBusy, true);
  assert.equal(asked, false);
});
