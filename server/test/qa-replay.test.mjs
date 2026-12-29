// Browser QA evidence on a phone, without a model: what is written for
// Playwright, what each way of ending leaves, and who may start it. No model,
// browser, stack or git: `replayHooks`, `qaHooks` and a quiet `exec`.
import './isolate.mjs';

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';

const { reasonIn, replayConfig, rewriteSpec, replayHooks } = await import('../src/qareplay.js');
const { CAPTURED, qaHelpers } = await import('../src/qa.js');
const { settings } = await import('../src/settings.js');
const { store } = await import('../src/store.js');
const { config } = await import('../src/config.js');
const { saveProjects } = await import('../src/projects.js');
const { localMachine } = await import('../src/machine.js');
const { keyOf } = await import('../src/keys.js');
const { gitBusyReason, qaHooks, qaInfo, qaPanelInfo, startPhoneReplay, stopQa, runBrowserQa, deleteWorktree, bringMain } = await import('../src/pipeline.js');

const DIR = tempDir('hfsmon-qa-replay-');
const CHECKOUT = path.join(DIR, 'app');
const WT_ROOT = path.join(DIR, 'app-wt');
const saved = { replay: { ...replayHooks }, qa: { ...qaHooks }, exec: localMachine().exec };

before(() => {
  mkdirSync(CHECKOUT, { recursive: true });
  saveProjects([
    { id: 'hfs', name: 'hfs', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: null, assignee: 'nobody', reviewer: null, overrides: {} },
    { id: 'app', name: 'app', repoPath: CHECKOUT, worktreeRoot: WT_ROOT, repo: 'acme/app', assignee: 'nobody', reviewer: null, overrides: { e2e: null, stack: null, qa: null } },
    { id: 'suite', name: 'suite', repoPath: CHECKOUT, worktreeRoot: WT_ROOT, repo: 'acme/suite', assignee: 'nobody', reviewer: null, overrides: { e2e: { relativeCwd: 'web/e2e' }, stack: null, qa: null } },
  ]);
});
afterEach(() => {
  Object.assign(replayHooks, saved.replay);
  Object.assign(qaHooks, saved.qa);
  localMachine().exec = saved.exec;
});
after(() => store.flush());

test('the setting is one boolean: off by default, global, and per project over it', () => {
  assert.equal(settings.qaPhoneFor('x'), false);
  settings.updateProject('x', { qaPhone: true });
  assert.deepEqual([settings.qaPhoneFor('x'), settings.qaPhoneFor('y')], [true, false]);
  settings.update({ qaPhone: true });
  settings.updateProject('x', { qaPhone: false });
  assert.deepEqual([settings.qaPhoneFor('x'), settings.qaPhoneFor('y')], [false, true]);
  settings.updateProject('x', { qaPhone: null });
  assert.equal(settings.qaPhoneFor('x'), true);
  settings.update({ qaPhone: false });
  assert.deepEqual(settings.projectValues('x'), {});
});

test('the config opens a phone Playwright knows, and Chrome only when asked', () => {
  const of = (over) => replayConfig({ baseURL: 'http://127.0.0.1:1', outputDir: 'o', ...over });
  assert.match(of(), /devices\["Pixel 5"\]/);
  assert.match(of(), /video: 'on'/);
  assert.doesNotMatch(of(), /channel/);
  assert.match(of({ channel: 'chrome' }), /channel: "chrome"/);
});

test('the spec copy gets its own folder, record names and helpers, and the servers where they are now', () => {
  const spec = `import { evidence } from './qa-helpers';
const dir = 'C:\\\\wt\\\\.qa\\\\5\\\\results'; const posix = 'C:/wt/.qa/5/results/x.png';
const name = 'informe qa-ab12-2'; const web = 'http://localhost:7001/'; const api = 'http://127.0.0.1:7002/api'; const other = 'http://127.0.0.1:70011';`;
  const moved = new Map([['http://localhost:7001', 'http://127.0.0.1:7002'], ['http://127.0.0.1:7001', 'http://127.0.0.1:7002'], ['http://127.0.0.1:7002', 'http://127.0.0.1:7003']]);
  const out = rewriteSpec(spec, { resultsDir: 'C:\\wt\\.qa\\5\\results', outputDir: 'C:\\wt\\out', recordedMark: 'qa-ab12', mark: 'qa-ffff', moved });
  assert.match(out, /const dir = 'C:\/wt\/out'; const posix = 'C:\/wt\/out\/x\.png'/);
  assert.match(out, /informe qa-ffff-2/);
  assert.match(out, /web = 'http:\/\/127\.0\.0\.1:7002\/'/, 'not moved twice');
  assert.match(out, /api = 'http:\/\/127\.0\.0\.1:7003\/api'/);
  assert.match(out, /:70011'/, 'a longer port is another server');
  assert.match(out, /from '\.\/board-phone\.helpers'/);
});

test('the reason says what kind it is, what it waited for and in which test', () => {
  const out = '  1) board-phone.spec.ts:9:5 › q1+q2 — filter ──────\n\n    \u001b[31mTimeoutError: locator.click: Timeout 15000ms exceeded.\u001b[39m\n    Call log:\n      - waiting for getByLabel(\'Menu\')\n';
  assert.deepEqual(reasonIn(out), { code: 'action_timeout', detail: "TimeoutError: locator.click: Timeout 15000ms exceeded. (getByLabel('Menu'))", title: 'q1+q2 — filter' });
  assert.equal(reasonIn('Error: expect(locator).toBeVisible() failed').code, 'check_failed');
  assert.equal(reasonIn('SyntaxError: no').code, 'replay_failed');
});

test('only a replay pauses around its captures and says each one', () => {
  const replay = qaHelpers({ resultsDir: 'r', paceMs: 900 });
  assert.equal((replay.match(/waitForTimeout\(900\)/g) ?? []).length, 2);
  assert.ok(replay.includes(`console.log('${CAPTURED}' + name)`));
  const own = qaHelpers({ resultsDir: 'r' }).split('async function evidence')[1];
  assert.doesNotMatch(own, /waitForTimeout|console\.log/);
});

// ---------------------------------------------------------------------------
// The button

const TESTED = 'aaaa111';
const STEPS = ['q1', 'q2', 'q3'].map((id) => ({ id, what: 'w', expect: 'e', longWait: false, scenario: '' }));
const RESULTS = { verdict: 'pass', steps: STEPS.map((s) => ({ id: s.id, status: 'pass' })), summary: 'ok', counts: { passed: 3, failed: 0, unverified: 0 } };
const RUNNING = { status: 'running', services: { web: { label: 'web', url: 'http://127.0.0.1:9002', localUrl: 'http://127.0.0.1:9002' } } };
const FAILS = '  1) board-phone.spec.ts:9:5 › q2+q3 — filter ───\n\n    TimeoutError: locator.click: Timeout 15000ms exceeded.\n';

let n = 9810;
/** A task whose Browser QA passed; q1 was carried, so the last spec only has q2 and q3. `shots` is what each run captures. */
function passed({ project = 'app', head = TESTED, shots = ['q2-list', 'q3-open'], result = { ok: true, stdout: '', stderr: '' } } = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: 't', labels: [], url: `https://x/${n}`, closed: false }, project);
  const qaDir = path.join(WT_ROOT, '.qa', String(n));
  mkdirSync(path.join(qaDir, 'results'), { recursive: true });
  writeFileSync(path.join(qaDir, 'qa.spec.ts'), "test('q2+q3 — filter', () => { evidence(page, 'q2-list'); page.goto('http://localhost:9001/'); });\n");
  Object.assign(task, {
    state: 'done', worktreePath: path.join(WT_ROOT, String(n)), branch: `fix/${n}`,
    qa: {
      ui: true, plan: { ui: true, steps: STEPS }, dir: qaDir, machine: 'local', runId: 'ab12ab12', results: structuredClone(RESULTS),
      servers: { web: { url: 'http://127.0.0.1:9001', localUrl: 'http://127.0.0.1:9001' } },
      evidence: [
        { path: 'explore/q2-list.png', name: 'q2-list.png', kind: 'image', steps: ['q2'] },
        { path: 'results/q2-list.png', name: 'q2-list.png', kind: 'image', steps: ['q2'] },
        { path: 'results/qa-q2-q3/video.webm', name: 'video.webm', kind: 'video', steps: ['q2', 'q3'] },
      ],
      passedAt: TESTED, ranAtHead: TESTED,
    },
  });
  mkdirSync(task.worktreePath, { recursive: true });
  const w = { task, qaDir, shots, result, runs: [], started: 0, asked: 0 };
  localMachine().exec = async (_file, args = []) => {
    w.asked += 1;
    return {
      ok: true, code: 0, stderr: '',
      stdout: `${args.includes('--git-common-dir') ? path.join(CHECKOUT, '.git') : args.includes('HEAD') ? head : ''}\n`,
    };
  };
  qaHooks.stackAvailability = async () => ({ state: 'yes', stack: {}, reason: null });
  qaHooks.ensureStackRunning = async () => { w.started += 1; return RUNNING; };
  replayHooks.resolve = async () => 'nm';
  replayHooks.run = async (_m, opts) => {
    const out = JSON.parse(/outputDir: (".*")/.exec(readFileSync(opts.config, 'utf8'))[1]);
    w.runs.push({ ...opts, text: readFileSync(opts.config, 'utf8'), spec: readFileSync(path.join(qaDir, 'board-phone.spec.ts'), 'utf8') });
    mkdirSync(path.join(out, 'board-phone-q2-q3'), { recursive: true });
    writeFileSync(path.join(out, 'board-phone-q2-q3', 'video.webm'), 'v');
    if (!w.result.ok) writeFileSync(path.join(out, 'board-phone-q2-q3', 'test-failed-1.png'), 'x');
    for (const s of w.shots) { writeFileSync(path.join(out, `${s}.png`), 'x'); opts.onLine(`${CAPTURED}${s}`); }
    await w.during?.();
    return w.result;
  };
  w.go = async () => { await (await startPhoneReplay(keyOf(task))).ended; return task.qa.replay; };
  w.folders = () => (existsSync(path.join(qaDir, 'replays')) ? readdirSync(path.join(qaDir, 'replays')) : []);
  return w;
}
const refusal = (task) => startPhoneReplay(keyOf(task)).then(() => null, (e) => [e.status, e.code]);

test('on demand: the last passed spec runs on the servers of now, with the setting off, and leaves the verdict alone', async () => {
  const w = passed({ head: 'bbbb222' });
  const marks = structuredClone({ ...w.task.qa, replay: undefined });
  let during;
  w.during = async () => { during = { replay: w.task.qa.replay, info: qaInfo(w.task), busy: gitBusyReason(w.task), again: await refusal(w.task) }; };
  const { result, error, running } = await w.go();

  assert.equal(w.started, 1, 'the app is brought up as for Browser QA');
  assert.match(w.runs[0].text, /baseURL: "http:\/\/127\.0\.0\.1:9002"/);
  assert.match(w.runs[0].spec, /goto\('http:\/\/127\.0\.0\.1:9002\/'\)/, 'an address the spec wrote down is followed');
  assert.deepEqual([during.replay.running.stepsDone, during.replay.running.stepsTotal, during.replay.running.trigger], [2, 2, 'manual']);
  assert.deepEqual([during.info.busy, during.info.stoppable, during.info.stopsTask, during.busy], [true, true, false, 'Browser QA is running']);
  assert.deepEqual(during.again, [409, 'qa_busy']);

  assert.deepEqual([running, error, result.status, result.commit, result.testedCommit], [null, null, 'complete', 'bbbb222', TESTED]);
  assert.deepEqual([result.stepsDone, result.stepsTotal, result.missing], [2, 2, ['q1']]);
  const root = `replays/${result.id}`;
  assert.deepEqual(result.shots, [
    { steps: ['q2'], name: 'q2-list.png', phone: `${root}/q2-list.png`, desktop: 'results/q2-list.png' },
    { steps: ['q3'], name: 'q3-open.png', phone: `${root}/q3-open.png`, desktop: null },
  ]);
  assert.deepEqual(result.videos, [{ steps: ['q2', 'q3'], name: 'video.webm', phone: `${root}/board-phone-q2-q3/video.webm`, desktop: 'results/qa-q2-q3/video.webm' }]);
  assert.deepEqual({ ...w.task.qa, replay: undefined }, marks);
  assert.equal(w.task.qaBusy, false);
  assert.deepEqual(readdirSync(w.qaDir).sort(), ['qa.spec.ts', 'replays', 'results'], 'nothing of its own is left beside the spec');
});

test('a walk that stops is partial: the step, the reason and how far it got', async () => {
  const { result } = await passed({ shots: ['q2-list'], result: { ok: false, stdout: FAILS, stderr: '' } }).go();
  assert.deepEqual([result.status, result.stoppedAt, result.code, result.stepsDone, result.stepsTotal], ['partial', 'q3', 'action_timeout', 1, 2]);
  assert.match(result.detail, /locator\.click/);
  assert.match(result.stoppedShot, /test-failed-1\.png$/);
  assert.equal(result.shots.length, 1, 'the screenshot of the failure is no capture of a step');
});

test('a run without captures keeps the last good ones; a good one takes their place', async () => {
  const w = passed();
  const { result: good } = await w.go();
  Object.assign(w, { shots: [], result: { ok: false, stdout: FAILS, stderr: '' } });
  const failed = await w.go();
  assert.deepEqual([failed.result, failed.error.code, failed.error.commit], [good, 'action_timeout', TESTED]);
  assert.deepEqual(w.folders(), [good.id]);

  qaHooks.ensureStackRunning = async () => { throw new Error('boom'); };
  assert.deepEqual((({ code, detail }) => [code, detail])((await w.go()).error), ['stack_failed', 'boom']);
  qaHooks.ensureStackRunning = async () => RUNNING;
  replayHooks.resolve = async () => null;
  assert.equal((await w.go()).error.code, 'no_playwright');
  replayHooks.resolve = async () => 'nm';

  // What a restart cut left on disk goes too.
  mkdirSync(path.join(w.qaDir, 'replays', 'cutcut'));
  writeFileSync(path.join(w.qaDir, 'replays', 'cutcut', 'q2.png'), 'x');
  Object.assign(w, { shots: ['q2-list'], result: { ok: true, stdout: '', stderr: '' } });
  const next = await w.go();
  assert.notEqual(next.result.id, good.id);
  assert.equal(next.error, null);
  assert.deepEqual(w.folders(), [next.result.id]);
});

test('a browser that is not installed falls back to Chrome, then says so', async () => {
  const w = passed({ shots: [], result: { ok: false, stdout: "Error: browserType.launch: Executable doesn't exist at x", stderr: '' } });
  w.during = () => new Promise((r) => { setTimeout(r, 30); });
  assert.equal((await w.go()).error.code, 'no_browser');
  assert.deepEqual(w.runs.map((r) => /channel: "chrome"/.test(r.text)), [false, true]);
  const [first, second] = w.runs.map((r) => ({ killed: r.timeoutMs, own: Number(/globalTimeout: (\d+)/.exec(r.text)[1]) }));
  assert.ok(first.killed <= 60 * 60_000 && second.killed < first.killed, 'the second try only has what the first left');
  assert.ok(first.own < first.killed && second.own < second.killed, 'Playwright ends by itself before it is killed');
});

test('it runs where the session ran it: the folder of the suite', async () => {
  const w = passed({ project: 'suite' });
  await w.go();
  assert.equal(w.runs[0].cwd, path.join(w.task.worktreePath, 'web', 'e2e'));
});

test('a pass from before its servers were recorded is played only when its spec writes no address down', async () => {
  const w = passed();
  delete w.task.qa.servers;
  assert.deepEqual(await refusal(w.task), [409, 'qa_no_spec']);
  const { phone } = await qaPanelInfo(w.task);
  assert.deepEqual([phone.hasSpec, phone.blocked], [false, 'qa_no_spec']);
  assert.deepEqual([w.started, w.runs.length], [0, 0]);
  writeFileSync(path.join(w.qaDir, 'qa.spec.ts'), "test('q2+q3', () => { page.goto('/'); page.goto('https://example.com/a'); });\n");
  assert.equal((await w.go()).result.status, 'complete');
});

test('«Stop» ends it, shows «stopping» meanwhile, and keeps the earlier captures', async () => {
  const w = passed();
  const { result: good } = await w.go();
  let info;
  w.during = async () => { stopQa(keyOf(w.task)); info = qaInfo(w.task); };
  const { result, error } = await w.go();
  assert.equal(w.runs.at(-1).signal.aborted, true);
  assert.deepEqual([info.stopping, info.stopsTask], [true, false]);
  assert.deepEqual([result, error.code], [good, 'stopped']);
  assert.equal(w.task.qa.runError, undefined, 'the Browser QA itself was not stopped');
  assert.throws(() => stopQa(keyOf(w.task)), (e) => e.code === 'qa_not_running');
});

test('refused, each with its code, without touching anything', async () => {
  const cases = {
    qa_not_passed: (w) => { w.task.qa.results.verdict = 'fail'; },
    qa_no_spec: (w) => { rmSync(path.join(w.qaDir, 'qa.spec.ts')); },
    task_busy: (w) => { w.task.state = 'fixing'; },
    task_moving: (w) => { w.task.moving = { to: 'box' }; },
    qa_busy: (w) => { w.task.qaBusy = true; },
    qa_no_worktree: (w) => { w.task.worktreePath = null; },
    qa_no_stack: () => { qaHooks.stackAvailability = async () => ({ state: 'no', stack: null, reason: 'none' }); },
  };
  for (const [code, arrange] of Object.entries(cases)) {
    const w = passed();
    arrange(w);
    const was = structuredClone({ qa: w.task.qa, busy: w.task.qaBusy });
    assert.deepEqual(await refusal(w.task), [409, code]);
    assert.deepEqual({ qa: w.task.qa, busy: w.task.qaBusy }, was, code);
    assert.equal(w.runs.length, 0);
    if (code !== 'qa_no_stack') assert.equal((await qaPanelInfo(w.task)).phone.blocked, code);
    Object.assign(w.task, { state: 'done', moving: null, qaBusy: false });
  }
  const w = passed();
  w.task.qa.machine = 'box';
  assert.deepEqual(await refusal(w.task), [409, 'qa_no_spec'], 'recorded on another machine');
  qaHooks.stackAvailability = async () => ({ state: 'unknown', stack: null, reason: 'offline' });
  assert.deepEqual(await refusal(w.task), [503, 'qa_stack_unknown']);
});

test('while it runs the worktree is not deleted, main is not merged into it and Browser QA does not start', async () => {
  const w = passed();
  let seen;
  w.during = async () => {
    seen = await Promise.all([deleteWorktree(keyOf(w.task)), runBrowserQa(keyOf(w.task))].map((p) => p.then(() => 'ran', (e) => e.message)));
    seen.push((await bringMain(w.task)).blocked);
  };
  await w.go();
  assert.match(seen[0], /Browser QA is running/);
  assert.match(seen[1], /phone captures are being taken/);
  assert.equal(seen[2], 'Browser QA is running');
  assert.ok(existsSync(w.task.worktreePath));
});

test('the panel knows before any run: the tested commit, whether the code moved on, the spec and the app', async () => {
  const w = passed({ head: 'bbbb222' });
  assert.deepEqual((await qaPanelInfo(w.task)).phone, { auto: false, blocked: null, hasSpec: true, testedCommit: TESTED, head: 'bbbb222', codeChanged: true, appRunning: false });
  w.task.stack = { status: 'running' };
  w.task.qa.passedAt = 'bbbb222';
  const { phone } = await qaPanelInfo(w.task);
  assert.deepEqual([phone.codeChanged, phone.appRunning], [false, true]);
});

test('polling does not ask the machine each time, and does not wait for a silent one', async (t) => {
  const w = passed();
  await qaPanelInfo(w.task);
  const { asked } = w;
  assert.ok(asked > 0);
  for (let i = 0; i < 5; i += 1) assert.equal((await qaPanelInfo(w.task)).phone.head, TESTED);
  assert.equal(w.asked, asked);

  const silent = passed();
  let answer;
  localMachine().exec = () => new Promise((resolve) => { answer = () => resolve({ ok: true, code: 0, stdout: `${TESTED}\n`, stderr: '' }); });
  // The wait passes when the test says so.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pass = async (ms, poll) => {
    t.mock.timers.tick(ms);
    return Promise.race([poll, new Promise((r) => { setImmediate(r, 'waiting'); })]);
  };
  const first = qaPanelInfo(silent.task);
  assert.equal(await pass(1499, first), 'waiting', 'it gives the machine a moment');
  const { phone } = await pass(1, first);
  assert.deepEqual([phone.head, phone.hasSpec, phone.codeChanged, phone.blocked], [null, null, null, null]);
  assert.notEqual(await pass(1, qaPanelInfo(silent.task)), 'waiting', 'the next poll does not wait again');
  answer();
  await new Promise((r) => { setImmediate(r); });
  assert.deepEqual([(await qaPanelInfo(silent.task)).phone.head], [TESTED]);
});
