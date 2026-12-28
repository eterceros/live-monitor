// Browser QA evidence on other devices and before/after pairs: what is chosen,
// what is written, what a side that cannot run leaves, and how the panel pairs
// it. No model, browser, stack or git: `replayHooks` and a fake machine.
import './isolate.mjs';

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

const { reasonIn, replayVariants, replayConfig, rewriteSpec, replayQa, replayHooks } = await import('../src/qareplay.js');
const { qaHelpers, listEvidence, replayPlace, carriedReplays } = await import('../src/qa.js');
const { settings } = await import('../src/settings.js');
const { localMachine } = await import('../src/machine.js');
const { openSide, closeSide, store: sideStore } = await import('../src/stack-side.js');
const { store } = await import('../src/store.js');
const { replayRows, variantsOf, ownEvidence } = await import('../../web/src/components/qaReplay.js');

const { LOCALES, applyLocale, resetLocaleState, strings } = await import('../../web/src/i18n/index.js');

const saved = { ...replayHooks };
afterEach(() => { Object.assign(replayHooks, saved); });

test('nothing chosen replays nothing; the desktop-light one is the session\'s own unless it is compared', () => {
  assert.deepEqual(replayVariants(), []);
  assert.deepEqual(replayVariants({ devices: ['desktop'], themes: ['light'] }), []);
  assert.deepEqual(replayVariants({ devices: ['phone', 'desktop'], themes: ['light', 'dark'] }).map((v) => v.id), ['phone-light', 'phone-dark', 'desktop-dark']);
  assert.deepEqual(replayVariants({ themes: ['dark'] }).map((v) => v.id), ['desktop-dark']);
  assert.deepEqual(replayVariants({ compare: true }).map((v) => v.id), ['desktop-light']);
});

test('the settings are off by default, per project, and refuse unknown names', () => {
  assert.deepEqual([settings.qaDevicesFor('x'), settings.qaThemesFor('x'), settings.qaCompareFor('x')], [[], [], false]);
  settings.updateProject('x', { qaDevices: ['desktop', 'phone', 'phone'], qaThemes: ['dark'], qaCompare: true });
  assert.deepEqual([settings.qaDevicesFor('x'), settings.qaThemesFor('x'), settings.qaCompareFor('x')], [['phone', 'desktop'], ['dark'], true]);
  assert.deepEqual(settings.qaDevicesFor('y'), []);
  assert.throws(() => settings.updateProject('x', { qaDevices: ['watch'] }), /qaDevices must be a list of/);
  assert.throws(() => settings.updateProject('x', { qaThemes: 'dark' }), /qaThemes must be a list of/);
  settings.updateProject('x', { qaDevices: null, qaThemes: null, qaCompare: null });
  assert.deepEqual(settings.projectValues('x'), {});
});

test('the before/after setting warns in every language about a database both versions share', () => {
  const words = { es: /base de datos externa fija.*mismos datos/, en: /fixed external database.*same data/, fr: /base de données externe fixe.*mêmes données/, de: /feste externe Datenbank.*denselben Daten/ };
  for (const lang of LOCALES) {
    applyLocale(lang);
    assert.match(strings().topbar.settings.rows.qaCompare.title, words[lang]);
  }
  resetLocaleState();
});

test('the config names a device Playwright knows, the appearance and the side\'s patience', () => {
  const of = (over) => replayConfig({ variant: { device: 'phone', theme: 'dark' }, side: 'after', baseURL: 'http://127.0.0.1:1', testFile: 'a.spec.ts', outputDir: 'o', ...over });
  assert.match(of(), /devices\["Pixel 5"\]/);
  assert.match(of(), /colorScheme: "dark"/);
  assert.match(of(), /video: 'on'/);
  assert.doesNotMatch(of(), /channel/);
  assert.match(of({ channel: 'chrome' }), /channel: "chrome"/);
  assert.match(of({ side: 'before' }), /timeout: 180000/);
});

test('the spec copy gets its own folder, record names, servers and helpers', () => {
  const spec = `import { test } from "@playwright/test";
import { evidence } from './qa-helpers';
const dir = 'C:\\\\wt\\\\.qa\\\\5\\\\results'; const posix = 'C:/wt/.qa/5/results/x.png';
const name = 'informe qa-ab12-2'; const api = 'http://localhost:7001/api';`;
  const args = { resultsDir: 'C:\\wt\\.qa\\5\\results', outputDir: 'C:\\wt\\out', runMark: 'qa-ab12', variant: { id: 'phone-dark' }, urls: [['http://127.0.0.1:7001', 'http://127.0.0.1:7002']], helpers: 'h' };
  const out = rewriteSpec(spec, args);
  assert.match(out, /const dir = 'C:\/wt\/out'; const posix = 'C:\/wt\/out\/x\.png'/);
  assert.match(out, /informe qa-ab12-phone-dark-2/);
  assert.match(out, /http:\/\/127\.0\.0\.1:7002\/api/);
  assert.match(out, /from '\.\/h'/);
  assert.match(out, /from "@playwright\/test"/, 'the task\'s side keeps the strict expect');
  assert.match(rewriteSpec(spec, { ...args, playwright: 'soft' }), /from '\.\/soft'/);
});

test('the reason is the action that stopped the walk, with what it waited for', () => {
  const out = 'Error: expect(locator).toHaveText(expected) failed\n\u001b[31mTimeoutError: locator.selectOption: Timeout 5000ms exceeded.\u001b[39m\nCall log:\n  - waiting for getByLabel(\'Priority\')\n';
  const said = "TimeoutError: locator.selectOption: Timeout 5000ms exceeded. (getByLabel('Priority'))";
  assert.equal(reasonIn(out), said);
  assert.equal(reasonIn(out, { soft: true }), said);
  assert.equal(reasonIn('Error: expect(x) failed', { soft: true }), '');
  assert.equal(reasonIn('Error: expect(x) failed'), 'Error: expect(x) failed');
});

test('only a replay pauses around its captures, so its video can be watched', () => {
  assert.equal((qaHelpers({ resultsDir: 'r', paceMs: 900 }).match(/waitForTimeout\(900\)/g) ?? []).length, 2);
  assert.doesNotMatch(qaHelpers({ resultsDir: 'r' }).split('async function evidence')[1], /waitForTimeout/);
});

test('a replayed file says its device, appearance and side; the session\'s own files say none', () => {
  const [own, replayed] = listEvidence(['results/q1-a.png', 'replays/ab/before/phone-dark/q1-a.png'], { steps: [{ id: 'q1' }] })
    .sort((a, b) => b.path.localeCompare(a.path));
  assert.deepEqual(own, { path: 'results/q1-a.png', name: 'q1-a.png', kind: 'image', steps: ['q1'] });
  assert.deepEqual({ side: replayed.side, device: replayed.device, theme: replayed.theme, steps: replayed.steps }, { side: 'before', device: 'phone', theme: 'dark', steps: ['q1'] });
  assert.deepEqual(replayPlace('replays/ab/other/phone-dark/x.png'), {});
  assert.deepEqual(carriedReplays([own, replayed, { ...replayed, path: 'z', steps: ['q1', 'q2'] }], [{ step: { id: 'q1' } }]), [replayed.path]);
});

test('a side copy of a task is never saved nor announced, and its log goes to the task', () => {
  const task = store.addTask({ number: 9801, title: 't', labels: [], url: 'https://x/1', closed: false }, 'hfs');
  const { side, key } = openSide(task, { worktreePath: 'w', label: 'side' });
  let events = 0;
  store.on('task', () => { events += 1; });
  assert.equal(sideStore.get(key), side);
  assert.equal(store.get(key), undefined);
  sideStore.touch(side);
  assert.equal(events, 0);
  sideStore.addLog(side, 'stack', 'hello');
  assert.equal(task.log.at(-1).line, '[side] hello');
  assert.throws(() => openSide(task, { worktreePath: 'w', label: 'side' }), /still closing/);
  closeSide(key);
  assert.equal(sideStore.get(key), undefined);
});

// ---------------------------------------------------------------------------

let n = 9810;
function world({ git = {}, run } = {}) {
  n += 1;
  const root = tempDir('hfsmon-qa-replay-');
  const qaDir = path.join(root, '.qa', String(n));
  mkdirSync(qaDir, { recursive: true });
  writeFileSync(path.join(qaDir, 'qa.spec.ts'), "import { test } from '@playwright/test';\n");
  const base = localMachine();
  const machine = Object.assign(Object.create(base), {
    worktreeRoot: root, repoPath: root,
    exec: async (_file, args) => {
      calls.push(args.join(' '));
      return { ok: true, code: 0, stdout: `${git[args[0]] ?? ''}\n`, stderr: '' };
    },
  });
  const calls = [];
  const runs = [];
  Object.assign(replayHooks, {
    resolve: async () => 'nm',
    removeWorktree: async () => { calls.push('remove'); },
    ensureStackRunning: async (key) => {
      calls.push('start');
      const side = sideStore.get(key);
      side.stack = { status: 'running', services: { web: { label: 'Web', localUrl: 'http://127.0.0.1:2' } } };
      return side.stack;
    },
    stopStack: async (key) => { calls.push('stop'); sideStore.get(key).stack = null; },
    run: async (_m, { config }) => {
      const text = readFileSync(config, 'utf8');
      const out = JSON.parse(/outputDir: (".*")/.exec(text)[1]);
      writeFileSync(path.join(out, 'q1-a.png'), 'x');
      runs.push({ name: path.basename(config), url: /baseURL: "(.*)"/.exec(text)[1] });
      return run?.(path.basename(config)) ?? { ok: true, stdout: '', stderr: '' };
    },
  });
  const task = { project: 'hfs', issue: n, machine: 'local', worktreePath: root, log: [] };
  const go = (over = {}) => replayQa(task, {
    machine, qaDir, e2eDir: root, runId: 'ab12', compare: false, variants: replayVariants({ devices: ['phone'] }),
    services: { web: { label: 'Web', localUrl: 'http://127.0.0.1:1' } }, head: 'head', baseBranch: 'main', ...over,
  });
  return { go, calls, runs, qaDir };
}

test('devices alone replay on the task\'s own servers and leave no file of theirs behind', async () => {
  const w = world();
  const r = await w.go();
  assert.deepEqual(r.variants, [{ id: 'phone-light', device: 'phone', theme: 'light', after: { status: 'ok' }, before: null }]);
  assert.deepEqual(w.runs, [{ name: 'board-phone-light-after.config.ts', url: 'http://127.0.0.1:1' }]);
  assert.ok(existsSync(path.join(w.qaDir, 'replays', 'ab12', 'after', 'phone-light', 'q1-a.png')));
  for (const f of ['board-phone-light-after.config.ts', 'board-phone-light-after.spec.ts', 'package.json']) assert.equal(existsSync(path.join(w.qaDir, f)), false, f);
  assert.equal(w.calls.includes('start'), false);
});

test('steps that cannot go on are «partial»; assertions the base fails are not', async () => {
  const fail = { ok: false, stdout: '  Error: locator.click: Test timeout\n', stderr: '' };
  const after = await world({ run: () => fail }).go();
  assert.deepEqual(after.variants[0].after, { status: 'partial', detail: 'Error: locator.click: Test timeout' });
  const both = await world({ git: { 'merge-base': 'base' }, run: (name) => (name.includes('before') ? fail : null) }).go({ compare: true });
  assert.deepEqual([both.variants[0].before.status, both.variants[0].after], ['partial', { status: 'ok' }]);
  const asserted = { ok: false, stdout: '  Error: expect(locator).toHaveText(expected) failed\n', stderr: '' };
  const soft = await world({ git: { 'merge-base': 'base' }, run: (name) => (name.includes('before') ? asserted : null) }).go({ compare: true });
  assert.deepEqual(soft.variants[0].before, { status: 'ok' }, 'the base failing the new assertions is no problem to report');
});

test('a browser that is not installed falls back to Chrome, then says so', async () => {
  const w = world({ run: () => ({ ok: false, stdout: "Error: browserType.launch: Executable doesn't exist at x", stderr: '' }) });
  assert.deepEqual((await w.go()).variants[0].after, { status: 'error', code: 'no_browser', detail: null });
  assert.equal(w.runs.length, 2);
});

test('before/after: base then task, each from a clean copy on the same second servers, all taken away', async () => {
  const w = world({ git: { 'merge-base': 'base' } });
  const r = await w.go({ compare: true });
  assert.deepEqual(r.base, { branch: 'main', sha: 'base' });
  assert.equal(r.problem, null);
  assert.deepEqual(w.runs.map((x) => x.name), ['board-phone-light-before.config.ts', 'board-phone-light-after.config.ts']);
  assert.ok(w.runs.every((x) => x.url === 'http://127.0.0.1:2'));
  const order = w.calls.map((c) => c.split(' ')[0]);
  assert.deepEqual(order, ['merge-base', 'worktree', 'worktree', 'start', 'stop', 'checkout', 'clean', 'start', 'stop', 'remove']);
});

test('a folder of that name this board did not make stops the comparison and is not deleted', async () => {
  const w = world({ git: { 'merge-base': 'base' } });
  const dir = path.join(path.dirname(path.dirname(w.qaDir)), `qa-compare-${path.basename(w.qaDir)}`);
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'theirs.txt'), 'x');
  const r = await w.go({ compare: true });
  assert.equal(r.problem.code, 'side_failed');
  assert.match(r.problem.detail, /already there: nothing proves that this board made it/);
  assert.ok(existsSync(path.join(dir, 'theirs.txt')));
  assert.equal(w.calls.includes('remove'), false);
  assert.deepEqual(r.variants[0].after, { status: 'ok' }, 'the task is still captured on its own servers');
  assert.equal((await w.go({ compare: true })).problem.code, 'side_failed', 'and it is not left as «still closing»');
});

test('a base that does not start leaves the reason, and the task is still captured on its own servers', async () => {
  const w = world({ git: { 'merge-base': 'base' } });
  replayHooks.ensureStackRunning = async () => { throw new Error('the stack did not start: boom'); };
  const r = await w.go({ compare: true });
  assert.deepEqual(r.problem, { code: 'side_failed', detail: 'the stack did not start: boom' });
  assert.equal(r.variants[0].before, null);
  assert.deepEqual(w.runs.map((x) => [x.name, x.url]), [['board-phone-light-after.config.ts', 'http://127.0.0.1:1']]);
  assert.equal(w.calls.at(-1), 'remove');
});

test('no commits over the base, no recorded spec, no Playwright: each says its own', async () => {
  assert.equal((await world({ git: { 'merge-base': 'head' } }).go({ compare: true })).problem.code, 'no_changes');
  const noPw = world();
  replayHooks.resolve = async () => null;
  assert.equal((await noPw.go()).problem.code, 'no_playwright');
  const w = world();
  assert.equal((await w.go({ qaDir: path.join(w.qaDir, 'empty') })).problem.code, 'no_spec');
});

test('«Stop» ends the captures without an error', async () => {
  const ctl = new AbortController();
  const w = world({ run: () => { ctl.abort(); return { ok: false, stdout: '', stderr: '' }; } });
  const r = await w.go({ signal: ctl.signal, variants: replayVariants({ devices: ['phone', 'tablet'] }) });
  assert.equal(r.problem.code, 'stopped');
  assert.deepEqual(r.variants.map((v) => v.after.status), ['stopped', 'stopped']);
  assert.equal(w.runs.length, 1);
});

// ---------------------------------------------------------------------------
// The panel's arrangement

const STEPS = [{ id: 'q1' }, { id: 'q2' }];
const ev = (p) => listEvidence([p], { steps: STEPS })[0];

test('the panel pairs by step and name, and says which side is missing', () => {
  const evidence = ['results/q1-a.png', 'replays/r/before/phone-light/q1-a.png', 'replays/r/after/phone-light/q1-a.png',
    'replays/r/after/phone-light/q2-b.png', 'replays/r/after/phone-light/q2-wait-01.png', 'replays/r/after/phone-light/dir-q2/test-failed-1.png',
    'replays/r/before/phone-light/x-q1-q2/video.webm', 'replays/r/after/phone-light/y-q1-q2/video.webm', 'replays/r/after/tablet-dark/q1-a.png'].map(ev);
  assert.deepEqual(ownEvidence(evidence).map((e) => e.path), ['results/q1-a.png']);
  assert.deepEqual(variantsOf(evidence, { variants: [{ id: 'phone-light' }] }).map((v) => v.id), ['phone-light', 'tablet-dark']);
  const { rows, videos } = replayRows(evidence, 'phone-light', STEPS, { compare: true });
  assert.deepEqual(rows.map((r) => [r.step.id, r.shots.map((s) => [Boolean(s.before), Boolean(s.after), s.missing])]), [
    ['q1', [[true, true, null]]],
    ['q2', [[false, true, 'before'], [false, true, null], [false, true, null]]],
  ]);
  assert.equal(videos.length, 1);
  assert.ok(videos[0].before && videos[0].after);
  assert.ok(replayRows(evidence, 'phone-light', STEPS).rows.every((r) => r.shots.every((s) => s.missing === null)), 'nothing is missing when nothing was compared');
});
