import './isolate.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { removeTreeReported } from './teardown.mjs';

/**
 * The boot wiring of the cold store with snapshots on (`index.js`): the
 * cooling has no timer of its own then (`startProjectChatCooling({every: 0})`)
 * and runs as the hourly snapshot's `after` hook. Here the «hourly» snapshot
 * runs every 1.2 s and activity counts as old after 1.5 s: an agent warmed by
 * a backfill after boot goes cold again only through that hook.
 */

const KEY = 'hfs@local';
const H = '/api/projects/hfs/project-chats/local';
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
let dir;
let port;
let child;
const boardLog = [];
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

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port: p } = srv.address(); srv.close(() => resolve(p)); });
});

async function until(fn, what, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${boardLog.join('')}`);
    await new Promise((r) => { setTimeout(r, 100); });
  }
}

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const OLD = Date.now() - 3 * DAY;
const snapDir = () => path.join(dir, 'snapshots');

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'hfsmon-coldboot-'));
  const dataDir = path.join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const repo = path.join(dir, 'hfs');
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([{
    id: 'hfs', name: 'hfs', repoPath: repo, worktreeRoot: `${repo}-wt`, repo: null, assignee: 'nobody', reviewer: 'nobody', overrides: {},
  }]));
  const turn = {
    role: 'activity', id: 'm1', ts: iso(OLD - 60_000), dropped: 0,
    items: [{
      id: 'toolu_agent', kind: 'agent', name: 'Agent', summary: 'look', status: 'done', startedAt: iso(OLD - 60_000), endedAt: iso(OLD),
      output: 'the agent report', text: 'narrative',
      children: [{ id: 'toolu_read', kind: 'tool', name: 'Read', summary: 'a.js', status: 'done', startedAt: iso(OLD - 50_000), endedAt: iso(OLD - 40_000), output: 'x' }],
    }],
  };
  writeFileSync(path.join(dataDir, 'projectchats.json'), JSON.stringify({
    version: 1,
    holders: { [KEY]: { kind: 'project', project: 'hfs', machine: 'local', log: [], chats: [{ id: 'main', title: 'Main', sessionId: null, messages: [turn] }] } },
  }));
  port = await freePort();
  const configFile = path.join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    port,
    github: { repo: 'nobody/nothing-at-all', assignee: 'nobody', reviewer: 'nobody' },
    poll: { intervalSeconds: 36000 },
    project: { repoPath: repo, worktreeRoot: `${repo}-wt` },
    limits: { defaultMaxActiveTasks: 1, maxActiveTasksCeiling: 2, maxFixIterations: 1, completedShown: 5 },
    claude: { chatModel: 'sonnet', available: ['sonnet'] },
    backup: { everyMinutes: 0.02 },
  }));
  child = spawn(process.execPath, [path.join('server', 'src', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env, HFSMON_CONFIG: configFile, HFSMON_DATA_DIR: dataDir, HFSMON_NO_AUTOSTART: '1', HFSMON_SNAPSHOT_DIR: snapDir(),
      HFSMON_PERSIST_DELAY_MS: '50', HFSMON_SWEEP_INTERVAL_MS: '100',
      HFSMON_COLD_AFTER_MS: '1500', HFSMON_COLD_INTERVAL_MS: '600000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (b) => boardLog.push(String(b)));
  child.stderr.on('data', (b) => boardLog.push(String(b)));
  child.once('exit', (code) => boardLog.push(`[exit ${code}]`));
  await until(async () => { try { return (await call('GET', '/api/tasks')).status === 200; } catch { return false; } }, 'the board to start', 30_000);
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((r) => child.once('exit', r));
  }
  await removeTreeReported('project-chat-cold-boot', dir);
});

const agentOf = async () => (await call('GET', `${H}/chat?chatId=main`)).body.chat?.[0]?.items?.[0];

test('board with snapshots: the boot cools, and later coolings run after the hourly snapshot (its `after` hook)', async () => {
  await until(async () => (await agentOf())?.cold === true, 'the boot cooling');
  const r = await call('POST', `${H}/chats/main/agents/toolu_agent/backfill`, {});
  assert.equal(r.status, 400, 'no transcript here; the agent is warmed all the same');
  const warm = await agentOf();
  assert.equal(warm.cold, undefined);
  assert.equal(warm.children.length, 1);
  // Its own cooling timer is an hour away: only the snapshot's hook can cool it again.
  await until(async () => (await agentOf())?.cold === true, 'the cooling after an hourly snapshot');
  assert.ok(readdirSync(snapDir()).some((n) => n.includes('-hourly')), 'hourly snapshots ran');
  assert.match(boardLog.join(''), /actividad fría: 1 elemento/);
});
