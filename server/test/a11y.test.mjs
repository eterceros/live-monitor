// The accessibility check without AI (`a11y.js`): which pages it may open, how
// the findings become a report compared with the one before, and the run itself
// against a fake machine shell — no browser and no network here.
import './isolate.mjs';

import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

const DIR = tempDir('hfsmon-a11y-');
const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { saveProjects } = await import('../src/projects.js');
const { localMachine } = await import('../src/machine.js');
const { buildReport, criteriaOf, mainService, publicReport, targetsOf, visitedPages, MAX_PAGES, MAX_PLACES } = await import('../src/a11yreport.js');
const { a11yInfo, a11yShot, checkCommand, startA11y, AXE_VERSION } = await import('../src/a11y.js');

saveProjects([
  { id: 'hfs', name: 'hfs', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: null, assignee: 'nobody', reviewer: null, overrides: {} },
  { id: 'app', name: 'app', repoPath: path.join(DIR, 'app'), worktreeRoot: path.join(DIR, 'app-wt'), repo: null, assignee: 'nobody', reviewer: null, overrides: { e2e: null, qa: null, stack: null } },
]);
const savedShell = localMachine().shell;
afterEach(() => { localMachine().shell = savedShell; });
after(() => store.flush());

const api = { label: 'api', port: 18300, host: '127.0.0.1', url: 'http://127.0.0.1:18300', localUrl: 'http://127.0.0.1:18300', healthy: true };
const web = { label: 'web', port: 18301, host: '127.0.0.1', url: 'http://127.0.0.1:18301', localUrl: 'http://127.0.0.1:18301', healthy: true };

// ---------------------------------------------------------------------------
// The pages

test('a path belongs to the service that serves pages, and a hash route is another page', () => {
  assert.equal(mainService([api, web]), web);
  assert.equal(mainService([api]), api);
  assert.deepEqual(targetsOf(['/', ' ajustes?x=1 ', '/#/asistente', '/#top', ''], [api, web]), [
    { page: '/', url: 'http://127.0.0.1:18301/' },
    { page: '/ajustes?x=1', url: 'http://127.0.0.1:18301/ajustes?x=1' },
    { page: '/#/asistente', url: 'http://127.0.0.1:18301/#/asistente' },
  ]);
});

test('a full address is matched by its port, and opened from the machine of the task', () => {
  assert.deepEqual(targetsOf(['http://my-laptop:18301/a', 'http://localhost:18300/docs'], [api, web]), [
    { page: '/a', url: 'http://127.0.0.1:18301/a' },
    { page: 'api: /docs', url: 'http://127.0.0.1:18300/docs' },
  ]);
});

test('another site, an empty list and too many pages are refused with their code', () => {
  const code = (lines) => { try { targetsOf(lines, [web]); return null; } catch (e) { return e.code; } };
  assert.equal(code(['https://example.com/']), 'a11y_foreign_page');
  assert.equal(code(['http://127.0.0.1:7420/']), 'a11y_foreign_page');
  assert.equal(code(['http://']), 'a11y_bad_page');
  assert.equal(code([' ']), 'a11y_no_pages');
  assert.equal(code(undefined), 'a11y_no_pages');
  assert.equal(code(Array.from({ length: MAX_PAGES + 1 }, (_, i) => `/p${i}`)), 'a11y_too_many_pages');
  // A path cannot leave the service either.
  assert.equal(targetsOf(['//evil.example/x'], [web])[0].url, 'http://127.0.0.1:18301/evil.example/x');
});

test('no form of slashes takes a page to another site', () => {
  const base = web.localUrl;
  const forms = ['/\\example.com/x', '\\\\example.com/x', '///example.com/x', '/\\/example.com/x', '/\t/example.com/x', '/.//example.com/x',
    `${base}//example.com/x`, `${base}/\\example.com/x`, `${base}\\\\example.com/x`, `${base}/.//example.com/x`];
  for (const form of forms) {
    assert.deepEqual(targetsOf([form], [web]), [{ page: '/example.com/x', url: `${base}/example.com/x` }], form);
  }
  // `%2F` and `%5C` stay as they are written: a path of the service.
  assert.equal(new URL(targetsOf(['/%5Cexample.com/x'], [web])[0].url).origin, base);
  assert.equal(targetsOf([`${api.localUrl}//example.com/x`], [api, web])[0].url, `${api.localUrl}/example.com/x`);
  const spec = "goto('/a'); page.goto('/\\example.com/x'); page.goto('http://127.0.0.1:18300//example.com/y')";
  assert.deepEqual(visitedPages({ spec, services: [api, web] }), ['/example.com/x', `${api.localUrl}/example.com/y`]);
});

/** Runs the real check script against a page that goes where its address says; `shots` are the captures left. */
function checkWith(urls) {
  const dir = tempDir('hfsmon-a11y-check-');
  const put = (file, text) => { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), text); };
  put('node_modules/.bin/x', '');
  put('node_modules/axe-core/package.json', '{ "version": "1.0.0", "main": "axe.js" }');
  put('node_modules/axe-core/axe.js', 'exports.getRules = () => [];');
  // A browser that goes where each page's `to` says: at once, or (`late`) while it is examined.
  put('node_modules/playwright-core/index.js', `exports.chromium = { launch: async () => ({ version: () => '1', close: async () => {}, newContext: async () => {
    let at; let next; let away;
    const go = async (url) => { const u = new URL(url); const to = u.searchParams.get('to'); at = to ?? url; next = u.searchParams.get('late'); away = u.searchParams.get('away'); return { status: () => 200 }; };
    const page = { on() {}, goto: go, url: () => at, waitForLoadState: async () => {}, waitForTimeout: async () => {}, frames: () => [],
      viewportSize: () => ({ width: 100, height: 100 }),
      screenshot: async ({ path: file }) => { require('node:fs').writeFileSync(file, 'png'); if (away) at = away; },
      locator: () => ({ count: async () => 0, first: () => ({ scrollIntoViewIfNeeded: async () => {}, boundingBox: async () => ({ x: 1, y: 1, width: 9, height: 9 }), evaluate: async () => null }) }),
      evaluate: async () => { if (next) at = next; return { violations: ['r', 's'].map((id) => ({ id, tags: [], nodes: [{ target: ['i'], html: '', any: [], all: [], none: [] }] })), incomplete: [] }; } };
    return { newPage: async () => page, close: async () => {} };
  } }) };`);
  put('job.json', JSON.stringify({ targets: Object.entries(urls).map(([page, url]) => ({ page, url })), sizes: ['desktop'], language: 'en', timeoutMs: 60_000 }));
  copyFileSync(new URL('../src/a11ycheck.mjs', import.meta.url), path.join(dir, 'a11ycheck.mjs'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^path$/i.test(k)));
  execFileSync(process.execPath, ['a11ycheck.mjs'], { cwd: dir, windowsHide: true, env: { ...env, PATH: path.join(dir, 'node_modules', '.bin') } });
  const { pages } = JSON.parse(readFileSync(path.join(dir, 'raw.json'), 'utf8'));
  return { pages, shots: readdirSync(dir).filter((n) => n.startsWith('shot-')) };
}

test('the check does not examine another site a page redirects to, whatever its path', () => {
  const own = 'http://127.0.0.1:18301';
  const urls = { stays: `${own}/a`, same: `${own}/a?to=${encodeURIComponent('https://example.com/a')}`, port: `${own}/a?to=${encodeURIComponent('http://127.0.0.1:7420/a')}`,
    login: `${own}/a?to=${encodeURIComponent('https://example.com/login')}`, late: `${own}/a?late=${encodeURIComponent('https://example.com/a')}` };
  const { pages } = checkWith(urls);
  assert.deepEqual(pages.map((p) => [p.page, p.outcome, Boolean(p.violations)]), [
    ['stays', 'ok', true], ['same', 'outside', false], ['port', 'outside', false], ['login', 'login', false], ['late', 'outside', false],
  ]);
});

test('a page that leaves while it is captured keeps what was found, with no picture of the other site', () => {
  const own = 'http://127.0.0.1:18301/a';
  const { pages: [stays, leaves], shots } = checkWith({ stays: own, leaves: `${own}?away=${encodeURIComponent('https://example.com/a')}` });
  assert.deepEqual(stays.violations.map((v) => v.nodes[0].shot), ['shot-1.png', 'shot-2.png']);
  assert.deepEqual([leaves.outcome, leaves.violations.map((v) => v.nodes[0].shot)], ['ok', [undefined, undefined]]);
  assert.deepEqual(shots.sort(), ['shot-1.png', 'shot-2.png']);
});

test('the pages Browser QA visited come from its spec and its live browser', () => {
  const spec = "await page.goto('/lista');\nawait page.goto(`/x/${id}`);\nawait page.goto(\"http://127.0.0.1:18300/docs\");";
  const log = ['🔧 mcp__playwright__browser_navigate: http://127.0.0.1:19999/#/asistente', '🔧 mcp__playwright__browser_navigate: https://example.com/', '🔧 Bash: curl http://127.0.0.1:18301/no'];
  assert.deepEqual(visitedPages({ spec, log, services: [api, web] }), ['/lista', 'http://127.0.0.1:18300/docs', '/#/asistente']);
  assert.deepEqual(visitedPages({}), []);
});

// ---------------------------------------------------------------------------
// The report

const node = (selector, over = {}) => ({ selector, html: `<i class="${selector}">`, messages: ['m'], ...over });
const rule = (id, impact, nodes, tags = ['wcag2a', 'wcag412']) => ({ id, impact, tags, helpUrl: `https://x/${id}`, nodes });
const page = (name, size, violations = [], over = {}) => ({ page: name, size, outcome: 'ok', violations, incomplete: [], ...over });
const both = (name, violations) => [page(name, 'phone', violations), page(name, 'desktop', violations)];
const raw = (pages) => ({ ok: true, axe: '1', browser: '2', helps: {}, pages });
const report = (pages, previous = null, id = 'r') => buildReport({ id, at: '2026-12-27T10:00:00.000Z', raw: raw(pages), previous });

test('causes: one per rule and colour pair, the worst first, the two sizes in one place', () => {
  const grey = { fg: '#aaa', bg: '#fff', ratio: 2.3, needed: 4.5 };
  const r = report([
    page('/', 'phone', [
      rule('region', 'moderate', [node('a')], ['best-practice']),
      rule('color-contrast', 'serious', [node('p', { contrast: grey }), node('q', { contrast: { ...grey, fg: '#bbb' } })], ['wcag2aa', 'wcag143']),
      rule('button-name', 'critical', [node('button', { shot: 'shot-1.png' })]),
    ]),
    page('/', 'desktop', [rule('button-name', 'critical', [node('button')])]),
  ]);
  assert.deepEqual(r.causes.map((c) => c.key), ['button-name|', 'color-contrast|#aaa/#fff', 'color-contrast|#bbb/#fff', 'region|']);
  assert.deepEqual(r.causes[0].places[0].sizes, ['phone', 'desktop']);
  assert.equal(r.causes[0].places[0].shot, 'shot-1.png');
  assert.deepEqual(r.causes[1].criteria, ['1.4.3']);
  assert.equal(r.causes[3].bestPractice, true);
  assert.equal(r.comparison, null);
  assert.ok(!('score' in r) && !('verdict' in r), 'a list to read, never a mark');
  assert.deepEqual(criteriaOf(['wcag2a', 'wcag2411', 'cat.color']), ['2.4.11']);
});

test('comparison: new, solved and same, only on the pages both runs checked in full', () => {
  const first = report([
    ...both('/', [rule('button-name', 'critical', [node('b1'), node('b2')])]),
    ...both('/gone', [rule('list', 'serious', [node('ul')])]),
  ]);
  const second = report([
    ...both('/', [rule('button-name', 'critical', [node('b1'), node('b3')])]),
    ...both('/first-time', [rule('label', 'critical', [node('input')])]),
    page('/gone', 'phone'), page('/gone', 'desktop', [], { outcome: 'error', detail: 'x' }),
  ], first);
  const { new: fresh, same, solved, pages } = second.comparison;
  assert.deepEqual({ fresh, same, solved, pages }, { fresh: 1, same: 1, solved: 1, pages: ['/'] });
  assert.deepEqual(second.solved, [{ rule: 'button-name', places: [{ page: '/', selector: 'b2' }] }], '/gone was not checked in full: nothing on it is solved');
  assert.equal(second.causes.find((c) => c.rule === 'label').places[0].status, null, 'a page checked for the first time has nothing new');
});

test('comparison: an element moved by something added above is still the same problem', () => {
  const at = (i, html) => node(`p:nth-child(${i})`, { html });
  const first = report(both('/', [rule('label', 'critical', [at(1, 'one'), at(2, 'two')])]));
  const second = report(both('/', [rule('label', 'critical', [at(1, 'added'), at(2, 'one'), at(3, 'two')])]), first);
  assert.deepEqual([second.comparison.new, second.comparison.same, second.comparison.solved], [1, 2, 0]);
  assert.equal(second.causes[0].places.find((p) => p.html === 'added').status, 'new');
  const rewritten = report(both('/', [rule('label', 'critical', [at(1, 'one!'), at(2, 'two')])]), first);
  assert.deepEqual([rewritten.comparison.new, rewritten.comparison.same, rewritten.comparison.solved], [0, 2, 0], 'rewritten in place, still wrong');
});

test('what travels is capped, with the whole number kept', () => {
  const many = Array.from({ length: MAX_PLACES + 5 }, (_, i) => node(`n${i}`));
  const out = publicReport(report(both('/', [rule('label', 'critical', many)])));
  assert.equal(out.causes[0].places.length, MAX_PLACES);
  assert.equal(out.causes[0].total, MAX_PLACES + 5);
  assert.equal(publicReport(null), null);
});

// ---------------------------------------------------------------------------
// The run

let n = 600;
function taskOf(stack = { status: 'running', services: { api, web } }) {
  n += 1;
  const task = store.addTask({ number: n, title: 't', labels: [], url: 'https://x/1', closed: false }, 'app');
  mkdirSync(path.join(DIR, 'app-wt'), { recursive: true });
  return Object.assign(task, { state: 'fixing', stack });
}
/** A machine shell that answers like the check script. */
function answerWith(result, seen = {}) {
  localMachine().shell = async (command, { cwd, onLine }) => {
    Object.assign(seen, { command, cwd, job: JSON.parse(readFileSync(path.join(cwd, 'job.json'), 'utf8')) });
    onLine?.('A11Y 1/2');
    await seen.wait?.();
    if (result) {
      writeFileSync(path.join(cwd, 'raw.json'), JSON.stringify(result));
      writeFileSync(path.join(cwd, 'shot-1.png'), 'png');
    }
    return { ok: Boolean(result), code: result ? 0 : 1, stdout: '', stderr: 'npm error network' };
  };
}

test('refused when the app is down or a check is already running; the task is left alone', async () => {
  assert.throws(() => startA11y(taskOf(null), { pages: ['/'] }), { code: 'a11y_app_down', status: 409 });
  const task = taskOf();
  let go;
  answerWith(raw(both('/', [])), { wait: () => new Promise((r) => { go = r; }) });
  const { ended } = startA11y(task, { pages: ['/'], language: 'es' });
  assert.throws(() => startA11y(task, { pages: ['/'] }), { code: 'a11y_busy', status: 409 });
  while (!go) await new Promise((r) => { setImmediate(r); });
  const info = await a11yInfo(task);
  assert.equal(info.busy, true);
  assert.deepEqual(info.progress, { done: 1, total: 2 });
  assert.equal(task.state, 'fixing', 'the state of the task does not move');
  go();
  await ended;
  assert.equal(task.state, 'fixing');
  assert.equal((await a11yInfo(task)).busy, false);
});

test('a run keeps its report and captures, and the next is compared with it', async () => {
  const task = taskOf();
  const seen = {};
  answerWith(raw(both('/', [rule('label', 'critical', [node('a')])])), seen);
  await startA11y(task, { pages: ['/'], language: 'xx' }).ended;
  assert.equal(seen.job.language, 'en', 'a language the board does not speak falls back');
  assert.match(seen.command, new RegExp(`axe-core@${AXE_VERSION.replaceAll('.', '\\.')} node a11ycheck\\.mjs$`));
  const first = task.a11y.last;
  assert.equal(String(await a11yShot(task, first, 'shot-1.png')), 'png');
  await assert.rejects(a11yShot(task, first, '../report.json'));
  await assert.rejects(a11yShot(task, '..', 'shot-1.png'));

  // A run that opened nothing becomes the last one, never the base.
  answerWith(raw([page('/', 'phone', [], { outcome: 'login' }), page('/', 'desktop', [], { outcome: 'login' })]));
  await startA11y(task, { pages: ['/'] }).ended;
  answerWith(raw(both('/', [])));
  await startA11y(task, { pages: ['/'] }).ended;
  const { report: last, pages } = await a11yInfo(task);
  assert.deepEqual([last.comparison.with, last.comparison.solved], [first, 1]);
  assert.deepEqual(pages, ['/']);
  assert.deepEqual(readdirSync(task.a11y.dir).sort(), [first, task.a11y.last].sort(), 'older runs are deleted');
});

test('a run that fails says why, keeps the last report and leaves no folder', async () => {
  const task = taskOf();
  answerWith(raw(both('/', [])));
  await startA11y(task, { pages: ['/'] }).ended;
  const kept = task.a11y.last;
  answerWith({ ok: false, code: 'a11y_no_browser', message: 'no chrome' });
  await startA11y(task, { pages: ['/'] }).ended;
  assert.equal(task.a11y.error.code, 'a11y_no_browser');
  answerWith(null);
  await startA11y(task, { pages: ['/'] }).ended;
  assert.equal(task.a11y.error.code, 'a11y_tools');
  assert.match(task.a11y.error.message, /network/);
  assert.equal((await a11yInfo(task)).report.id, kept);
  assert.deepEqual(readdirSync(task.a11y.dir), [kept]);
  assert.ok(existsSync(task.a11y.dir));
});

test('the command takes no text that a shell would read', () => {
  assert.throws(() => checkCommand('0.0.80 & del'));
});
