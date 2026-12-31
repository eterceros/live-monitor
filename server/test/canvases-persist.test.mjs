import './isolate.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { freePort } from './free-port.mjs';
import { removeTreeReported, tempDir } from './teardown.mjs';

/**
 * Design canvases on disk and on the wire: `canvasWarning` is kept and served,
 * and the old per-task `design` mark is dropped on load.
 */
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CHILD = path.join(import.meta.dirname, 'persist-child.mjs');
const DIR = tempDir('hfsmon-canvases-');
after(() => removeTreeReported('canvases-persist', DIR));

const warning = { stage: 'plan', tool: 'DesignSync', reason: 'not offered', at: '2026-09-30T00:00:00.000Z' };
const task = (issue, over = {}) => ({
  issue, title: `task ${issue}`, labels: [], url: `https://example.invalid/${issue}`,
  state: 'assigned', log: [], chats: [], ...over,
});

/** Boots a real store on `dataDir` in another process and returns the default project's tasks as loaded. */
function reload(dataDir, name) {
  const out = path.join(DIR, name);
  execFileSync(process.execPath, [CHILD, 'dump', out], {
    env: { ...process.env, HFSMON_DATA_DIR: dataDir }, stdio: 'pipe',
  });
  return JSON.parse(readFileSync(path.join(out, 'mem.hfs.json'), 'utf8'));
}

test('canvasWarning survives a flush and a reload from disk', async () => {
  const dataDir = path.join(DIR, 'flush');
  process.env.HFSMON_DATA_DIR = dataDir;
  const { store } = await import('../src/store.js');
  const created = store.addTask({ number: 1, title: 'canvas', labels: [], url: 'x', closed: false }, 'hfs');
  created.canvasWarning = warning;
  store.touch(created);
  await store.flushAsync();
  store.flush();
  assert.deepEqual(reload(dataDir, 'flush-out')['1'].canvasWarning, warning);
});

test('a stored design mark, true or false, is gone once loaded', () => {
  const dataDir = path.join(DIR, 'design');
  mkdirSync(dataDir);
  writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify({ 2: task(2, { design: true }), 3: task(3, { design: false }) }));
  const loaded = reload(dataDir, 'design-out');
  for (const n of ['2', '3']) {
    assert.ok(loaded[n], `task ${n} loaded`);
    assert.equal('design' in loaded[n], false, `task ${n}`);
  }
});

test('GET /api/tasks carries canvasWarning, done tasks too, and no design field', async (t) => {
  const dataDir = path.join(DIR, 'api');
  const repo = path.join(DIR, 'repo');
  mkdirSync(dataDir);
  mkdirSync(repo);
  writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify({
    4: task(4, { canvasWarning: warning, design: true }),
    5: task(5, { state: 'done', doneAt: '2026-09-30T00:00:00.000Z', canvasWarning: warning, design: false }),
  }));
  writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([
    { id: 'hfs', name: 'hfs', repoPath: repo, worktreeRoot: `${repo}-wt`, repo: null, assignee: 'nobody', overrides: {} },
  ]));
  const port = await freePort();
  const configFile = path.join(DIR, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    port,
    github: { repo: 'nobody/nothing-at-all', assignee: 'nobody' },
    poll: { intervalSeconds: 36000 },
    project: { repoPath: repo, worktreeRoot: `${repo}-wt` },
    limits: { defaultMaxActiveTasks: 1, maxActiveTasksCeiling: 2, maxFixIterations: 1, completedShown: 5 },
    claude: { chatModel: 'sonnet', advisorModel: 'opus', fixModel: 'sonnet', available: [{ id: 'sonnet', label: 'Sonnet' }] },
  }));

  const child = spawn(process.execPath, [path.join('server', 'src', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, HFSMON_CONFIG: configFile, HFSMON_DATA_DIR: dataDir, HFSMON_NO_AUTOSTART: '1',
      GIT_CEILING_DIRECTORIES: [DIR, tmpdir()].join(path.delimiter) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  child.stdout.on('data', (b) => log.push(String(b)));
  child.stderr.on('data', (b) => log.push(String(b)));
  t.after(async () => {
    if (child.exitCode !== null) return;
    const gone = new Promise((r) => child.once('exit', r));
    child.kill();
    await gone;
  });

  let body;
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/tasks`);
      if (res.status === 200) { body = await res.json(); break; }
    } catch { /* not listening yet */ }
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`the board did not start:\n${log.join('')}`);
    await new Promise((r) => { setTimeout(r, 150); }); // flaky-ok: polling until the server answers, under a deadline
  }

  for (const [n, state] of [[4, 'assigned'], [5, 'done']]) {
    const served = body.tasks.find((x) => x.issue === n);
    assert.ok(served, `task ${n} served`);
    assert.equal(served.state, state);
    assert.deepEqual(served.canvasWarning, warning, `task ${n}`);
    assert.equal('design' in served, false, `task ${n}`);
  }
});
