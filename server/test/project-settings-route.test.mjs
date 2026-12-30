import './isolate.mjs';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { freePort } from './free-port.mjs';
import { removeTree } from './teardown.mjs';

/**
 * `POST /api/projects/:project/settings` and the `browserQaProjectOn` field of
 * the public task, against the real board in its own process (same scaffold as
 * `routes-wave2.test.mjs`).
 */

const ROOT = path.resolve(import.meta.dirname, '..', '..');
let dir;
let dataDir;
let port;
let child;

const url = (p) => `http://127.0.0.1:${port}${p}`;

async function call(method, p, body) {
  const res = await fetch(url(p), {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

const task = (issue, title) => ({
  issue, title, labels: [], url: `https://example.invalid/${issue}`,
  state: 'assigned', log: [{ ts: '2026-09-30T00:00:00.000Z', phase: 'estado', line: title }], chats: [],
});

const project = (id, base) => ({
  id, name: id, repoPath: base, worktreeRoot: `${base}-wt`,
  repo: null, assignee: 'nobody', overrides: {},
});

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'hfsmon-pset-'));
  dataDir = path.join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const one = path.join(dir, 'one');
  const two = path.join(dir, 'two');
  mkdirSync(one, { recursive: true });
  mkdirSync(two, { recursive: true });

  writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify({ 5: task(5, 'en hfs') }));
  writeFileSync(path.join(dataDir, 'tasks.docs.json'), JSON.stringify({
    5: task(5, 'en docs'),
    // A board that died while it took the phone captures of a Browser QA that passed.
    7: {
      ...task(7, 'phone'), state: 'done', worktreePath: path.join(dir, 'none'), qaBusy: true,
      qa: {
        ui: true, dir: path.join(dir, 'qa7'), machine: 'local', passedAt: 'abc', results: { verdict: 'pass', steps: [] },
        replay: { running: { trigger: 'manual', commit: 'abc', testedCommit: 'abc', startedAt: 'x', stepsDone: 1, stepsTotal: 2 }, error: null, result: { status: 'complete', id: 'old' } },
      },
    },
    6: { ...task(6, 'waits'), state: 'local_ready', branch: 'fix/6-waits', worktreePath: path.join(dir, 'none'), localReady: { at: '2026-12-01T00:00:00.000Z', publish: false } },
  }));
  writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([project('hfs', one), project('docs', two)]));

  port = await freePort();
  const configFile = path.join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    port,
    github: { repo: 'nobody/nothing-at-all', assignee: 'nobody' },
    poll: { intervalSeconds: 36000 },
    project: { repoPath: one, worktreeRoot: `${one}-wt` },
    stack: { command: 'npm start' },
    limits: { defaultMaxActiveTasks: 1, maxActiveTasksCeiling: 2, maxFixIterations: 1, completedShown: 5 },
    claude: {
      chatModel: 'sonnet', advisorModel: 'opus', fixModel: 'sonnet',
      available: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }],
    },
  }));

  child = spawn(process.execPath, [path.join('server', 'src', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, HFSMON_CONFIG: configFile, HFSMON_DATA_DIR: dataDir, HFSMON_NO_AUTOSTART: '1',
      GIT_CEILING_DIRECTORIES: [dir, tmpdir()].join(path.delimiter) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  child.stdout.on('data', (b) => log.push(String(b)));
  child.stderr.on('data', (b) => log.push(String(b)));
  child.once('exit', (code) => log.push(`[exit ${code}]`));

  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await call('GET', '/api/tasks')).status === 200) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`el tablero no levantó:\n${log.join('')}`);
    await new Promise((r) => { setTimeout(r, 150); });
  }
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((r) => child.once('exit', r));
  }
  await removeTree(dir);
});

const browserQaProjectOn = async (p) => {
  const { body } = await call('GET', '/api/tasks');
  return body.tasks.find((t) => t.project === p && t.issue === 5).browserQaProjectOn;
};

test('POST …/settings answers 200 with the snapshot carrying the project overlay', async () => {
  const res = await call('POST', '/api/projects/hfs/settings', { approvePlan: true, pollIntervalMinutes: 7 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.projects.hfs, { approvePlan: true, pollIntervalMinutes: 7 });
  assert.equal(typeof res.body.maxActiveTasks, 'number', 'the full settings snapshot, not just the overlay');
  assert.equal(res.body.approvePlan, false, 'the board-wide value is untouched');
  const again = await call('GET', '/api/settings');
  assert.deepEqual(again.body.projects.hfs, { approvePlan: true, pollIntervalMinutes: 7 });
});

test('POST …/settings with null removes the override', async () => {
  const res = await call('POST', '/api/projects/hfs/settings', { approvePlan: null });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.projects.hfs, { pollIntervalMinutes: 7 });
  const last = await call('POST', '/api/projects/hfs/settings', { pollIntervalMinutes: null });
  assert.equal(last.body.projects.hfs, undefined, 'an empty overlay is dropped');
});

test('POST …/settings refuses a board-wide key and an invalid value with 400, changing nothing', async () => {
  const wide = await call('POST', '/api/projects/hfs/settings', { maxActiveTasks: 2 });
  assert.equal(wide.status, 400);
  assert.match(wide.body.error, /maxActiveTasks/);
  const bad = await call('POST', '/api/projects/hfs/settings', { pollIntervalMinutes: 0 });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /pollIntervalMinutes/);
  const after = await call('GET', '/api/settings');
  assert.equal(after.body.projects.hfs, undefined);
});

test('POST …/settings answers 404 for a project that is not registered, and stores nothing', async () => {
  const res = await call('POST', '/api/projects/ghost/settings', { browserQa: false });
  assert.equal(res.status, 404);
  assert.match(res.body.error, /ghost/);
  const after = await call('GET', '/api/settings');
  assert.equal(after.body.projects.ghost, undefined);
});

test('the public task carries browserQaProjectOn, following the project and not the other projects', async () => {
  assert.equal(await browserQaProjectOn('hfs'), true);
  assert.equal(await browserQaProjectOn('docs'), true);

  await call('POST', '/api/projects/docs/settings', { browserQa: false });
  assert.equal(await browserQaProjectOn('docs'), false);
  assert.equal(await browserQaProjectOn('hfs'), true, 'no leak into the other project');

  await call('POST', '/api/projects/docs/settings', { browserQa: null });
  assert.equal(await browserQaProjectOn('docs'), true, 'back to the board value');
});

// The board polls once at startup, and that poll asks the real GitHub about
// the fake `nobody/nothing-at-all`: when `gh issue view #5` finally fails, the
// classification step writes a guard line on hfs#5 and touches it, which is a
// `task` broadcast of its own. How long GitHub takes to say no varies (seconds
// under load, or right after a burst of calls), so it can land inside any
// window below. Waiting for that poll to end keeps the count about settings.
async function startupPollDone() {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const poll = (await call('GET', '/api/tasks')).body?.poll;
    if (poll && !poll.running && poll.last) return;
    if (Date.now() > deadline) throw new Error(`the startup poll did not end: ${JSON.stringify(poll)}`);
    await new Promise((r) => { setTimeout(r, 100); });
  }
}

test('a project settings change re-broadcasts the tasks with the new browserQaProjectOn; an unrelated change does not', async () => {
  await startupPollDone();
  const { WebSocket } = await import('ws');
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const msgs = [];
  ws.on('message', (b) => { try { msgs.push(JSON.parse(String(b))); } catch { /* ignore */ } });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const until = async (what, ok) => {
    for (const end = Date.now() + 30_000; !ok(); await new Promise((r) => { setTimeout(r, 10); })) assert.ok(Date.now() < end, `never arrived: ${what}`);
  };
  // A change is announced as `settings`, and the cards it alters come right after it. So what
  // a change sent is what lies between its announcement and the next one's.
  const announced = () => msgs.flatMap((m, i) => (m.type === 'settings' ? [i] : []));
  const docsAfter = (i) => msgs.slice(i).filter((m) => m.type === 'task' && m.task.project === 'docs');
  try {
    await call('POST', '/api/projects/docs/settings', { browserQa: false });
    await until('the three tasks of docs again', () => announced().length === 1 && docsAfter(announced()[0]).length >= 3);
    assert.ok(docsAfter(announced()[0]).every((m) => m.task.browserQaProjectOn === false), 'carrying the new value');

    const wide = await call('POST', '/api/settings', { maxActiveTasks: 2 });
    assert.equal(wide.status, 200);
    await call('POST', '/api/projects/docs/settings', { browserQa: null });
    await until('the tasks of docs after the last change', () => announced().length === 3 && docsAfter(announced()[2]).length >= 3);
    const [, from, to] = announced();
    assert.equal(msgs[from].settings.maxActiveTasks, 2, 'the settings broadcast still goes out');
    assert.deepEqual(msgs.slice(from, to).filter((m) => m.type === 'task'), [], 'no task broadcast for a key the cards do not depend on');
  } finally {
    ws.close();
    await call('POST', '/api/projects/docs/settings', { browserQa: null });
    await call('POST', '/api/settings', { maxActiveTasks: 1 });
  }
});

test('localReady: off by default; turning it off with a task waiting needs the choice, at both levels', async () => {
  const get = async () => (await call('GET', '/api/settings')).body;
  assert.equal((await get()).localReady, false);
  await call('POST', '/api/projects/docs/settings', { localReady: true });

  for (const patch of [{ localReady: false }, { localReady: null }]) {
    const res = await call('POST', '/api/projects/docs/settings', patch);
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'LOCAL_READY_WAITING');
    assert.deepEqual(res.body.tasks, [{ project: 'docs', issue: 6, title: 'waits', stale: false }]);
  }
  assert.equal((await get()).projects.docs.localReady, true, 'still on');
  const stray = await call('POST', '/api/projects/docs/settings', { localReady: false, publishLocalReady: [{ project: 'docs', issue: 5 }] });
  assert.equal(stray.body.code, 'LOCAL_READY_CHANGED');

  const none = await call('POST', '/api/projects/docs/settings', { localReady: false, publishLocalReady: [] });
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.localReadyFailed, []);
  assert.equal(none.body.projects.docs.localReady, false);
  assert.equal('publishLocalReady' in none.body.projects.docs, false);

  // The board's value reaches the projects without one of their own.
  await call('POST', '/api/projects/docs/settings', { localReady: null });
  assert.equal((await call('POST', '/api/settings', { localReady: true })).status, 200);
  assert.equal((await call('POST', '/api/settings', { localReady: false })).body.code, 'LOCAL_READY_WAITING');
  assert.equal((await call('POST', '/api/settings', { localReady: false, publishLocalReady: [] })).status, 200);
});

test('the publish and push routes refuse, with a code, what cannot go', async () => {
  const other = await call('POST', '/api/projects/docs/tasks/5/publish', {});
  assert.equal(other.status, 409);
  const push = await call('POST', '/api/projects/docs/tasks/6/push', {});
  assert.ok(push.status >= 400);
  assert.match(push.body.error, /not published/);
  const { body } = await call('GET', '/api/tasks');
  const waiting = body.tasks.find((t) => t.project === 'docs' && t.issue === 6);
  assert.equal(waiting.state, 'local_ready');
  assert.equal(waiting.localReady.publish, false);
});

test('phone captures: a restart ends the run it cut and keeps the earlier result; the routes answer with their codes', async () => {
  const at = '/api/projects/docs/tasks/7/qa';
  const { body } = await call('GET', at);
  assert.deepEqual([body.busy, body.qa.runError, body.qa.results.verdict, body.qa.passedAt], [false, undefined, 'pass', 'abc']);
  const { running, error, result } = body.qa.replay;
  assert.deepEqual([running, error.code, error.trigger, result], [null, 'interrupted', 'manual', { status: 'complete', id: 'old' }]);
  assert.equal(body.phone.blocked, 'qa_no_spec');
  const refused = await call('POST', `${at}/phone`);
  assert.equal(refused.status, 409);
  assert.match(refused.body.code, /^qa_no_/);
  assert.equal((await call('POST', `${at}/stop`)).body.code, 'qa_not_running');
});

test('qaPhone: global, and a project says otherwise or follows again', async () => {
  const get = async () => (await call('GET', '/api/settings')).body;
  assert.equal((await get()).qaPhone, false);
  await call('POST', '/api/projects/docs/settings', { qaPhone: true });
  assert.deepEqual([(await get()).qaPhone, (await get()).projects.docs.qaPhone], [false, true]);
  await call('POST', '/api/projects/docs/settings', { qaPhone: null });
  assert.equal((await get()).projects?.docs?.qaPhone, undefined);
});

test('canvases: on by default; a project turns them off, and null follows the board again', async () => {
  const get = async () => (await call('GET', '/api/settings')).body;
  assert.equal((await get()).canvases, true);
  await call('POST', '/api/projects/docs/settings', { canvases: false });
  assert.deepEqual([(await get()).canvases, (await get()).projects.docs.canvases], [true, false]);
  await call('POST', '/api/projects/docs/settings', { canvases: null });
  assert.equal((await get()).projects?.docs?.canvases, undefined);
  await call('POST', '/api/settings', { canvases: false });
  assert.equal((await get()).canvases, false);
  await call('POST', '/api/settings', { canvases: true });
});
