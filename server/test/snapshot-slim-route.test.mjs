// Who gets finished tasks reduced and who gets them whole, against the real
// board: `GET /api/tasks` and the sockets that said `?snap=0` get them reduced;
// an older tab (plain `/ws`) cannot ask for the rest, so it never does.
import './isolate.mjs';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { removeTreeReported, tempDir } from './teardown.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

let dir;
let port;
let child;

const url = (p) => `http://127.0.0.1:${port}${p}`;

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port: p } = srv.address();
    srv.close(() => resolve(p));
  });
});

/** Raw bytes and headers: `fetch` would undo the gzip and hide it. */
const rawGet = (p, headers = {}) => new Promise((resolve, reject) => {
  http.get(url(p), { headers }, (res) => {
    const parts = [];
    res.on('data', (b) => parts.push(b));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    res.on('error', reject);
  }).on('error', reject);
});

const getJson = async (p) => {
  const res = await fetch(url(p));
  return { status: res.status, body: await res.json() };
};

const task = (issue, state) => ({
  issue, title: `task ${issue}`, labels: [], url: `https://example.invalid/${issue}`,
  state, log: [{ ts: '2026-09-24T00:00:00.000Z', phase: 'estado', line: `log of ${issue}` }], chats: [],
});

/** An open socket that keeps every message; `next` waits for the first one that matches. */
async function connect(p) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${p}`);
  const seen = [];
  const waiting = new Set();
  ws.on('message', (raw) => {
    seen.push(JSON.parse(String(raw)));
    for (const check of waiting) check();
  });
  const next = (match, from = 0) => new Promise((resolve, reject) => {
    const check = () => {
      const hit = seen.slice(from).find(match);
      if (!hit) return;
      clearTimeout(timer);
      waiting.delete(check);
      resolve(hit);
    };
    const timer = setTimeout(() => {
      waiting.delete(check);
      reject(new Error(`${p}: nothing matched; got ${seen.map((m) => m.type).join(', ')}`));
    }, 10_000);
    waiting.add(check);
    check();
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return { ws, seen, next };
}

const isSnapshot = (m) => m.type === 'snapshot';
const find = (tasks, issue) => tasks.find((t) => t.project === 'hfs' && t.issue === issue);

function assertSlim(tasks) {
  const done = find(tasks, 21);
  assert.equal(done.slim, true);
  assert.equal('logLength' in done, false);
  const open = find(tasks, 20);
  assert.equal('slim' in open, false, 'an unfinished task is never reduced');
  assert.equal('logLength' in open, true);
}

function assertWhole(tasks) {
  for (const issue of [20, 21]) {
    const t = find(tasks, issue);
    assert.equal('slim' in t, false, `#${issue}`);
    assert.equal('logLength' in t, true, `#${issue}`);
    assert.equal(typeof t.lastLine, 'string', `#${issue}`);
  }
}

before(async () => {
  dir = tempDir('hfsmon-slim-');
  const dataDir = path.join(dir, 'data');
  const repoPath = path.join(dir, 'hfs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoPath, { recursive: true });
  writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify({
    20: task(20, 'assigned'),
    21: { ...task(21, 'done'), doneAt: '2026-09-24T01:00:00.000Z' },
  }));
  writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([{
    id: 'hfs', name: 'hfs', repoPath, worktreeRoot: `${repoPath}-wt`,
    repo: null, assignee: 'nobody', reviewer: 'nobody', overrides: {},
  }]));

  port = await freePort();
  const configFile = path.join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    port,
    github: { repo: 'nobody/nothing-at-all', assignee: 'nobody', reviewer: 'nobody' },
    poll: { intervalSeconds: 36000 },
    project: { repoPath, worktreeRoot: `${repoPath}-wt` },
    limits: { defaultMaxActiveTasks: 1, maxActiveTasksCeiling: 2, maxFixIterations: 1, completedShown: 5 },
    claude: { chatModel: 'sonnet', available: ['sonnet'] },
  }));

  child = spawn(process.execPath, [path.join('server', 'src', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, HFSMON_CONFIG: configFile, HFSMON_DATA_DIR: dataDir, HFSMON_NO_AUTOSTART: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  child.stdout.on('data', (b) => log.push(String(b)));
  child.stderr.on('data', (b) => log.push(String(b)));
  child.once('exit', (code) => log.push(`[exit ${code}]`));

  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await getJson('/api/tasks')).status === 200) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`the board did not start:\n${log.join('')}`);
    await new Promise((r) => { setTimeout(r, 150); });
  }
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((r) => child.once('exit', r));
  }
  await removeTreeReported('snapshot-slim-route', dir);
});

test('GET /api/tasks reduces finished tasks, gzipped only for a client that takes it', async () => {
  const zipped = await rawGet('/api/tasks', { 'accept-encoding': 'gzip' });
  assert.equal(zipped.status, 200);
  assert.equal(zipped.headers['content-encoding'], 'gzip');
  assert.equal(zipped.headers['cache-control'], 'no-store');
  const body = JSON.parse(zlib.gunzipSync(zipped.body));
  assert.ok(Number.isInteger(body.seq));
  assertSlim(body.tasks);

  const plain = await rawGet('/api/tasks', { 'accept-encoding': 'identity' });
  assert.equal(plain.headers['content-encoding'], undefined);
  const again = JSON.parse(plain.body);
  assertSlim(again.tasks);
  assert.ok(again.seq > body.seq, 'a later answer carries a higher seq');
});

test('GET …/tasks/:issue answers the whole finished task with a newer seq', async () => {
  const { body: list } = await getJson('/api/tasks');
  const { status, body } = await getJson('/api/projects/hfs/tasks/21');
  assert.equal(status, 200);
  assertWhole([body.task, find(list.tasks, 20)]);
  assert.equal(body.task.state, 'done');
  assert.ok(body.seq > list.seq);
});

test('GET …/tasks/:issue is a 404 for an unknown task or project', async () => {
  for (const p of ['/api/projects/hfs/tasks/999', '/api/projects/nope/tasks/21']) {
    const { status, body } = await getJson(p);
    assert.equal(status, 404, p);
    assert.ok(body.error, p);
  }
});

test('an older tab gets whole tasks on connecting and in broadcasts; ?snap=0 gets reduced ones, in broadcasts only', async (t) => {
  const older = await connect('/ws');
  t.after(() => older.ws.close());
  const current = await connect('/ws?snap=0');
  t.after(() => current.ws.close());

  const first = await older.next(isSnapshot);
  assertWhole(first.tasks);

  // Both sockets are open, so this broadcast reaches both. It is also what
  // proves the silence before it: messages of one socket keep their order.
  const from = older.seen.length;
  const res = await fetch(url('/api/projects/hfs/restricted'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ restricted: true }),
  });
  assert.equal(res.status, 200, await res.text());
  const [whole, slim] = await Promise.all([older.next(isSnapshot, from), current.next(isSnapshot)]);
  for (const snap of [whole, slim]) assert.equal(snap.projects[0].restricted, true, 'the broadcast, not one sent on connecting');
  assertWhole(whole.tasks);
  assertSlim(slim.tasks);
  assert.equal(whole.seq, slim.seq, 'one snapshot in two forms');
  assert.ok(whole.seq > first.seq);
  assert.equal(current.seen.filter(isSnapshot).length, 1);
});
