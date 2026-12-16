// Run records for Browser QA and the demo steps (`server/src/runs.js`): one
// record per execution on `task.runs` (failed, skipped and refused ones too),
// every log line written inside it tagged with its id, the records cut by a
// restart marked interrupted, and each new piece of evidence stamped with the
// time it was captured (`takenAt`, from the file's mtime) while a carried one
// keeps the time of the attempt that recorded it. Plus the web's pure helpers
// for the history and the log filtered to one run.
// No real model and no real stack: `claudeHooks.query` is a fake.
import './isolate.mjs';

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';

const DIR = tempDir('hfsmon-runs-');
const STACKS = path.join(DIR, 'stacks');
const CHECKOUT = path.join(DIR, 'app');
const WT_ROOT = path.join(DIR, 'app-wt');
const RECIPE = { services: { web: { command: 'node srv.cjs {port}' } } };
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { saveProjects } = await import('../src/projects.js');
const { localMachine } = await import('../src/machine.js');
const { claudeHooks } = await import('../src/claude.js');
const { keyOf } = await import('../src/keys.js');
const runs = await import('../src/runs.js');
const { evidenceTakenAt, withTakenAt } = await import('../src/qa.js');
const pipeline = await import('../src/pipeline.js');
const { linesOfRun, runLogTrimmed, runDurationMs, shortCommit, outcomeTone } = await import('../../web/src/runLog.js');
const { hhmmss } = await import('../../web/src/time.js');

const { PIPELINE_STEPS, qaHooks, runBrowserQa, generateDemoSteps } = pipeline;
const { MAX_RUNS, MAX_IDLE_RUNS, openRun, closeRun, withRun, currentRunId, interruptOpenRuns, runsOf, trimRuns } = runs;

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

let n = 8300;
function taskOf(project, fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, project);
  task.worktreePath = path.join(WT_ROOT, String(n));
  task.branch = `fix/${n}`;
  mkdirSync(task.worktreePath, { recursive: true });
  return Object.assign(task, fields);
}
const issueOf = (task) => ({ number: task.issue, title: 'Titulo', labels: [], body: 'cuerpo' });
const tick = () => new Promise((r) => { setImmediate(r); });
const qaDirOf = (task) => path.join(WT_ROOT, '.qa', String(task.issue));

const HEAD = 'abc1234def5678';
function quietGit() {
  const gitOut = (args) => {
    if (args.includes('--git-common-dir')) return path.join(CHECKOUT, '.git');
    if (args.includes('rev-parse') && args.includes('HEAD')) return HEAD;
    return '';
  };
  localMachine().exec = async (_file, args = []) => ({ ok: true, code: 0, stdout: `${gitOut(args)}\n`, stderr: '' });
}

function fakeSdk(answer) {
  claudeHooks.query = ({ prompt }) => {
    const sent = [];
    let closed = false;
    (async () => { for await (const m of prompt) sent.push(m); closed = true; })();
    return (async function* stream() {
      await tick();
      const asked = String(sent[0]?.message?.content ?? '');
      const text = answer(asked);
      const uuid = sent[0]?.uuid;
      yield { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-haiku-4-5' };
      yield { type: 'assistant', user_message_uuid: uuid, session_id: 's1', message: { role: 'assistant', content: [{ type: 'text', text }] } };
      yield { type: 'result', subtype: 'success', result: text, num_turns: 1, total_cost_usd: 0, session_id: 's1', user_message_uuid: uuid, user_message_uuids: [uuid] };
      for (let i = 0; i < 500 && !closed; i += 1) await new Promise((r) => { setTimeout(r, 1); });
    })();
  };
}

const RUNNING = { status: 'running', services: { web: { label: 'web', url: 'http://127.0.0.1:1', localUrl: 'http://127.0.0.1:1', healthy: true } } };
const STEP_Q1 = { id: 'q1', what: 'abrir la portada', expect: 'carga sin errores', longWait: false, scenario: '' };
const STEP_Q2 = { id: 'q2', what: 'abrir el listado', expect: 'aparece la tabla', longWait: false, scenario: '' };
const PLAN_CARRYING = `QA_PLAN: ${JSON.stringify({ ui: true, steps: [{ ...STEP_Q1, carried: true }, STEP_Q2] })}`;
const RESULTS_FAIL_Q2 = `QA_RESULTS: ${JSON.stringify({ steps: [{ id: 'q2', status: 'fail', note: 'no carga', evidence: [] }], verdict: 'fail', summary: 'It fails.' })}`;
const isPlanPrompt = (p) => p.startsWith('PLANIFICA') || p.includes('PLANIFICA (no ejecutes)');

const CARRIED_AT = '2026-12-01T10:00:00.000Z';
const NEW_SHOT_AT = new Date('2026-12-14T08:30:15.000Z');

/** A failed earlier attempt with q1 passed (its screenshot on disk, stamped) and q2 failed. */
function failedAttempt(fields = {}, project = 'filed') {
  const task = taskOf(project, fields);
  const qaDir = qaDirOf(task);
  mkdirSync(path.join(qaDir, 'results'), { recursive: true });
  writeFileSync(path.join(qaDir, 'results', 'q1-portada.png'), 'png');
  task.qa = {
    ui: true,
    triageStack: 'yes',
    initial: { ui: true, steps: [STEP_Q1, STEP_Q2] },
    plan: { ui: true, steps: [STEP_Q1, STEP_Q2] },
    dir: qaDir,
    machine: localMachine().name,
    runId: 'old0run0',
    results: { verdict: 'fail', steps: [], summary: 'old', counts: { passed: 1, failed: 1, unverified: 0 } },
    evidence: [{ path: 'results/q1-portada.png', name: 'q1-portada.png', kind: 'image', steps: ['q1'], takenAt: CARRIED_AT }],
    videos: {},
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
// runs.js on its own

test('openRun keeps the newest MAX_RUNS records; closeRun stamps the end and keeps what the pass wrote', () => {
  const task = {};
  for (let i = 0; i < MAX_RUNS + 5; i += 1) {
    const rec = openRun(task, { kind: 'qa', id: `r${i}` });
    rec.started = true;
    closeRun(rec, { outcome: 'pass' });
  }
  assert.equal(task.runs.length, MAX_RUNS);
  assert.equal(task.runs[0].id, 'r5', 'the oldest ones go first');
  const r = openRun(task, { kind: 'demo', trigger: 'button', machine: 'm1', now: new Date('2026-12-15T10:00:00Z') });
  assert.match(r.id, /^[0-9a-f]{8}$/);
  assert.deepEqual({ ...r, id: null }, {
    id: null, kind: 'demo', trigger: 'button', startedAt: '2026-12-15T10:00:00.000Z', endedAt: null,
    outcome: 'running', code: null, message: null, head: null, machine: 'm1', counts: null, started: false,
  });
  r.head = 'h1';
  r.code = 'qa_no_plan';
  closeRun(r, { outcome: 'skipped' }, new Date('2026-12-15T10:01:00Z'));
  assert.equal(r.endedAt, '2026-12-15T10:01:00.000Z');
  assert.equal(r.outcome, 'skipped');
  assert.equal(r.head, 'h1');
  assert.equal(r.code, 'qa_no_plan', 'a field left out keeps its value');
  closeRun(r, { outcome: 'error' });
  assert.equal(r.outcome, 'skipped', 'a closed record is not closed again');
  assert.equal(closeRun(openRun(task, { kind: 'qa' }), { outcome: 'bogus' }).outcome, 'error', 'an unknown outcome is an error, never «running»');
});

test('runsOf: newest first, one kind on request', () => {
  const task = { runs: [{ id: 'a', kind: 'qa' }, { id: 'b', kind: 'demo' }, { id: 'c', kind: 'qa' }] };
  assert.deepEqual(runsOf(task).map((r) => r.id), ['c', 'b', 'a']);
  assert.deepEqual(runsOf(task, 'qa').map((r) => r.id), ['c', 'a']);
  assert.deepEqual(runsOf({}, 'qa'), []);
  assert.equal(task.runs[0].id, 'a', 'the stored order is untouched');
});

test('interruptOpenRuns: a record the restart cut ends as interrupted; ended ones stay as they were', () => {
  const task = { runs: [
    { id: 'a', outcome: 'pass', endedAt: '2026-12-01T00:00:00.000Z', code: null, message: null },
    { id: 'b', outcome: 'running', endedAt: null, code: null, message: null },
  ] };
  assert.deepEqual(interruptOpenRuns(task, new Date('2026-12-15T12:00:00Z')).map((r) => r.id), ['b']);
  assert.equal(task.runs[0].outcome, 'pass');
  assert.deepEqual(task.runs[1], {
    id: 'b', outcome: 'interrupted', endedAt: '2026-12-15T12:00:00.000Z', code: 'board_restarted',
    message: 'the board restarted while this run was in progress',
  });
  assert.deepEqual(interruptOpenRuns({}), []);
});

test('store.addLog tags a line with the run only inside it, only for its task, only while it is open', async () => {
  const task = taskOf('filed');
  const other = taskOf('filed');
  let outlived;
  const value = await withRun(task, { kind: 'qa', id: 'run00001' }, async (rec) => {
    assert.equal(currentRunId(task), 'run00001');
    store.addLog(task, 'qa', 'inside');
    store.addLog(other, 'qa', 'another task, inside the run');
    await tick();
    store.addLog(task, 'qa', 'inside, after an await');
    outlived = new Promise((r) => { setTimeout(() => { store.addLog(task, 'qa', 'after the run'); r(); }, 20); });
    assert.equal(rec.outcome, 'running');
    return 42;
  }, { classify: ({ value: v }) => ({ outcome: v === 42 ? 'pass' : 'error' }) });
  assert.equal(value, 42);
  store.addLog(task, 'qa', 'outside');
  await outlived;
  const tagOf = (t, line) => t.log.find((l) => l.line === line)?.run;
  assert.equal(tagOf(task, 'inside'), 'run00001');
  assert.equal(tagOf(task, 'inside, after an await'), 'run00001');
  assert.equal(tagOf(other, 'another task, inside the run'), undefined);
  assert.equal(tagOf(task, 'outside'), undefined);
  assert.equal(tagOf(task, 'after the run'), undefined, 'a promise that outlives the run writes untagged lines');
  assert.equal(task.runs.at(-1).outcome, 'pass');
  assert.equal(currentRunId(task), null);
});

test('withRun: an error closes the record through classify and is rethrown untouched', async () => {
  const task = {};
  const boom = Object.assign(new Error('boom'), { code: 'x' });
  await assert.rejects(() => withRun(task, { kind: 'demo' }, async () => { throw boom; }, {
    classify: ({ error }) => ({ outcome: 'error', code: error.code, message: error.message }),
  }), (e) => e === boom);
  assert.equal(task.runs[0].outcome, 'error');
  assert.equal(task.runs[0].code, 'x');
  assert.equal(task.runs[0].message, 'boom');
  assert.ok(task.runs[0].endedAt);
});

// ---------------------------------------------------------------------------
// Browser QA and the demo, through the real pipeline

test('a refused click (no servers) is in the history: skipped, from the button, with its code and tagged line', async () => {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  const task = failedAttempt({}, 'bare');
  await assert.rejects(() => runBrowserQa(keyOf(task)), (e) => e.code === 'qa_no_stack');
  const [rec] = runsOf(task, 'qa');
  assert.equal(rec.kind, 'qa');
  assert.equal(rec.trigger, 'button');
  assert.equal(rec.outcome, 'skipped');
  assert.equal(rec.code, 'qa_no_stack');
  assert.match(rec.message, /Browser QA does not apply/);
  assert.ok(rec.endedAt);
  const line = task.log.find((l) => /Browser QA does not apply/.test(l.line));
  assert.equal(line.run, rec.id);
});

test('a manual pass whose stack fails: the record says error with the reason, and its id is the pass\'s runId', async () => {
  quietGit();
  qaHooks.issueFor = async (task) => issueOf(task);
  qaHooks.ensureStackRunning = async () => { throw Object.assign(new Error('the stack did not come up'), { status: 500 }); };
  const task = failedAttempt();
  await assert.rejects(() => runBrowserQa(keyOf(task)), /the stack did not come up/);
  const [rec] = runsOf(task, 'qa');
  assert.equal(rec.outcome, 'error');
  assert.equal(rec.message, 'the stack did not come up');
  assert.equal(rec.id, task.qa.runId, 'one id: the record, the evidence URLs and the session mark');
  assert.equal(rec.head, HEAD);
  assert.equal(rec.machine, localMachine().name);
  assert.ok(task.log.some((l) => l.run === rec.id && /starting the task stack/.test(l.line)));
});

test('a pipeline pass: fail with counts and head; new evidence stamped from its mtime, the carried one keeps its time', async () => {
  quietGit();
  qaHooks.ensureStackRunning = async () => RUNNING;
  let task;
  fakeSdk((asked) => {
    if (isPlanPrompt(asked)) return PLAN_CARRYING;
    // The session records a screenshot while it runs.
    const shot = path.join(qaDirOf(task), 'results', 'q2-listado.png');
    writeFileSync(shot, 'png');
    utimesSync(shot, NEW_SHOT_AT, NEW_SHOT_AT);
    return RESULTS_FAIL_Q2;
  });
  task = failedAttempt();
  const outcome = await PIPELINE_STEPS.runQaOnce(task, issueOf(task));
  assert.equal(outcome.verdict, 'fail');

  const [rec] = runsOf(task, 'qa');
  assert.equal(rec.trigger, 'pipeline');
  assert.equal(rec.outcome, 'fail');
  assert.equal(rec.id, task.qa.runId);
  assert.equal(rec.head, HEAD);
  assert.deepEqual(rec.counts, task.qa.results.counts);
  assert.match(rec.message, /q2/);
  assert.ok(task.log.some((l) => l.run === rec.id && /^Browser QA: fail/.test(l.line)), 'the summary line belongs to the run');

  const byPath = Object.fromEntries(task.qa.evidence.map((e) => [e.path, e]));
  assert.equal(byPath['results/q2-listado.png'].takenAt, NEW_SHOT_AT.toISOString());
  assert.equal(byPath['results/q1-portada.png'].takenAt, CARRIED_AT, 'the carried screenshot keeps the earlier capture time');
});

test('the demo steps: a refused generation is recorded with its trigger and the reason', async () => {
  const task = taskOf('filed');
  task.worktreePath = path.join(DIR, 'nowhere', String(task.issue));
  await assert.rejects(() => generateDemoSteps(task, null, { trigger: 'button' }), /no worktree/);
  const [rec] = runsOf(task, 'demo');
  assert.equal(rec.kind, 'demo');
  assert.equal(rec.trigger, 'button');
  assert.equal(rec.outcome, 'error');
  assert.match(rec.message, /no worktree/);
  assert.deepEqual(runsOf(task, 'qa'), []);
});

test('the evidence helpers: times by path, attached only where known', () => {
  const prev = [{ path: 'a.png', takenAt: 't1' }, { path: 'b.png' }, null];
  assert.deepEqual(evidenceTakenAt(prev), { 'a.png': 't1' });
  assert.deepEqual(withTakenAt([{ path: 'a.png' }, { path: 'c.png' }], { 'a.png': 't1' }), [{ path: 'a.png', takenAt: 't1' }, { path: 'c.png' }]);
});

test('the broadcast task carries no runs, and the route serves them', () => {
  const src = readFileSync(path.join(SRC, 'index.js'), 'utf8');
  assert.match(src, /\n\s+runs: undefined,/, 'publicTask strips task.runs');
  assert.match(src, /app\.get\('\/api\/projects\/:project\/tasks\/:issue\/runs'/);
});

// ---------------------------------------------------------------------------
// The web's pure helpers

test('linesOfRun and runLogTrimmed: the run\'s own lines, and whether the cap ate its start', () => {
  const log = [
    { ts: '2026-12-15T10:00:05.000Z', phase: 'qa', line: 'a', run: 'r1' },
    { ts: '2026-12-15T10:00:06.000Z', phase: 'qa', line: 'b' },
    { ts: '2026-12-15T10:00:07.000Z', phase: 'qa', line: 'c', run: 'r2' },
  ];
  assert.deepEqual(linesOfRun(log, 'r1').map((l) => l.line), ['a']);
  assert.equal(linesOfRun(log, null), log);
  assert.deepEqual(linesOfRun(null, 'r1'), []);
  assert.equal(runLogTrimmed(log, { startedAt: '2026-12-15T10:00:00.000Z' }), true, 'the run started before the oldest line kept');
  assert.equal(runLogTrimmed(log, { startedAt: '2026-12-15T10:00:05.000Z' }), false);
  assert.equal(runLogTrimmed(log, null), false);
  assert.equal(runLogTrimmed([], { startedAt: '2026-12-15T10:00:00.000Z' }), false);
});

test('runDurationMs, shortCommit, outcomeTone and hhmmss', () => {
  assert.equal(runDurationMs({ startedAt: '2026-12-15T10:00:00Z', endedAt: '2026-12-15T10:02:30Z' }), 150000);
  assert.equal(runDurationMs({ startedAt: '2026-12-15T10:00:00Z', endedAt: null }, Date.parse('2026-12-15T10:00:10Z')), 10000);
  assert.equal(runDurationMs({}), null);
  assert.equal(shortCommit('abc1234def'), 'abc1234');
  assert.equal(shortCommit(null), null);
  assert.equal(outcomeTone('pass'), 'ok');
  assert.equal(outcomeTone('done'), 'ok');
  assert.equal(outcomeTone('error'), 'bad');
  assert.equal(outcomeTone('interrupted'), 'warn');
  assert.equal(outcomeTone('skipped'), 'muted');
  const d = new Date(2026, 11, 15, 9, 5, 7);
  assert.equal(hhmmss(d.toISOString()), '09:05:07', 'local time, with seconds');
  assert.equal(hhmmss('nope'), null);
});

test('refused and skipped records that never got to work cannot push the real runs out of the history', () => {
  const task = {};
  for (let i = 0; i < 5; i += 1) {
    const rec = openRun(task, { kind: 'qa', id: `real${i}` });
    rec.started = true;
    closeRun(rec, { outcome: 'fail' });
  }
  for (let i = 0; i < 200; i += 1) {
    closeRun(openRun(task, { kind: 'qa', id: `idle${i}` }), { outcome: 'skipped', code: 'qa_no_stack' });
    trimRuns(task);
  }
  assert.deepEqual(task.runs.filter((r) => r.id.startsWith('real')).map((r) => r.id), ['real0', 'real1', 'real2', 'real3', 'real4'], 'every real run is still there');
  const idleKept = task.runs.filter((r) => r.id.startsWith('idle')).map((r) => r.id);
  assert.equal(idleKept.length, MAX_IDLE_RUNS);
  assert.equal(idleKept.at(-1), 'idle199', 'the newest refusals are the ones kept');
  // An open record is never idle, nor is one from before `started` existed.
  const legacy = { runs: [{ id: 'old', endedAt: 'x', outcome: 'skipped' }] };
  trimRuns(legacy);
  assert.equal(legacy.runs.length, 1);
});

test('withRun: onEnd writes inside the run, so its line is tagged even when the pass wrote nothing at the end', async () => {
  const task = taskOf('filed');
  await assert.rejects(() => withRun(task, { kind: 'demo', id: 'end00001' }, async () => { throw new Error('refused'); }, {
    classify: ({ error }) => ({ outcome: 'error', message: error.message }),
    onEnd: (t, rec, verdict) => store.addLog(t, 'demo', `ended ${rec.id}: ${verdict.outcome}`),
  }), /refused/);
  const line = task.log.find((l) => l.line === 'ended end00001: error');
  assert.equal(line.run, 'end00001');
  assert.ok(task.runs.at(-1).endedAt);
});

test('a refused demo generation ends with its own tagged line, which an open history hears', async () => {
  const task = taskOf('filed');
  task.worktreePath = path.join(DIR, 'nowhere', String(task.issue));
  await assert.rejects(() => generateDemoSteps(task, null, { trigger: 'button' }), /no worktree/);
  const [rec] = runsOf(task, 'demo');
  const last = task.log.filter((l) => l.run === rec.id).at(-1);
  assert.match(last.line, new RegExp(`^demo steps run ${rec.id} ended: error`));
  assert.equal(rec.started, false, 'refused before any work: an idle record');
});

test('RunHistory: a request token guards the list, and a running record is asked again while open', () => {
  const src = readFileSync(path.join(SRC, '..', '..', 'web', 'src', 'components', 'RunHistory.jsx'), 'utf8');
  assert.match(src, /latest\.current === mine/, 'only the newest request writes the list');
  assert.match(src, /useEffect\(\(\) => \{ latest\.current \+= 1; setRuns\(null\)/, 'a task change voids answers on their way');
  assert.match(src, /setInterval\(load, RUNNING_POLL_MS\)/);
});
