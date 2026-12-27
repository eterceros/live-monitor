// The HTTP routes of «On the phone», against the real board in its own process:
// a board that has just started and has no share, so nothing here opens a port
// to the network. Opening and relaying is in `phoneshare.test.mjs`.
import './isolate.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { removeTree, tempDir } from './teardown.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const PHONE = '/api/projects/hfs/tasks/5/phone';
let dir;
let port;
let child;

const url = (p) => `http://127.0.0.1:${port}${p}`;
const post = (p, body, headers = {}) => fetch(url(p), { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) });

before(async () => {
  dir = tempDir('hfsmon-phoneroutes-');
  const dataDir = path.join(dir, 'data');
  const one = path.join(dir, 'one');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(one, { recursive: true });
  writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify({ 5: { issue: 5, title: 't', labels: [], url: 'x', state: 'done', log: [], chats: [] } }));
  writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([{ id: 'hfs', name: 'hfs', repoPath: one, worktreeRoot: `${one}-wt`, repo: null, assignee: 'nobody', overrides: {} }]));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  port = probe.address().port;
  await new Promise((r) => { probe.close(r); });
  const configFile = path.join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    port,
    github: { repo: 'nobody/nothing-at-all', assignee: 'nobody' },
    poll: { intervalSeconds: 36000 },
    project: { repoPath: one, worktreeRoot: `${one}-wt` },
    stack: { command: 'npm start' },
    limits: { defaultMaxActiveTasks: 1, maxActiveTasksCeiling: 2, maxFixIterations: 1, completedShown: 5 },
    claude: { chatModel: 'sonnet', advisorModel: 'opus', fixModel: 'sonnet', available: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }] },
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
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { if ((await fetch(url('/api/tasks'))).status === 200) break; } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`the board did not start:\n${log.join('')}`);
    await new Promise((r) => { setTimeout(r, 150); });
  }
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await once(child, 'exit');
  }
  await removeTree(dir);
});

test('GET says what can be opened, uncached; with ?wait=1 the class of every network is settled', async () => {
  const res = await fetch(url(PHONE));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const state = await res.json();
  assert.deepEqual([state.running, state.share, state.services], [false, null, []]);
  const settled = await (await fetch(url(`${PHONE}?wait=1`))).json();
  for (const a of settled.addresses) assert.ok([null, 'public', 'private', 'unknown'].includes(a.network), a.network);
});

test('POST refuses with a status and a code; stopping nothing is fine; no such task is a 404', async () => {
  const bad = await post(PHONE, { service: 'web', address: '127.0.0.1', minutes: 7 });
  assert.deepEqual([bad.status, (await bad.json()).code], [400, 'bad_minutes']);
  const gone = await post(PHONE, { service: 'web', address: '0.0.0.0', minutes: 15 });
  assert.deepEqual([gone.status, (await gone.json()).code], [400, 'address_gone']);
  const stop = await post(`${PHONE}/stop`);
  assert.deepEqual([stop.status, (await stop.json()).share], [200, null]);
  assert.equal((await fetch(url(PHONE.replace('/5/', '/6/')))).status, 404);
});

test('a page left from a share before the restart gets neither a write nor the WebSocket', async () => {
  const origin = 'http://127.0.0.1:18150';
  assert.equal((await post(`${PHONE}/stop`, {}, { origin })).status, 403);
  assert.equal((await post(`${PHONE}/stop`, {}, { origin: `http://127.0.0.1:${port}` })).status, 200);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin });
  const [code] = await once(ws, 'close');
  assert.equal(code, 4403);
});
