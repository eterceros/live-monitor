import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { WebSocket } from 'ws';

import { createRunner } from '../src/runner/app.js';
import { readHosting } from '../src/runner/hosting.js';
import { tempDir } from './teardown.mjs';

const TOKEN = 'tok-hosting';
const headers = { 'x-hfsmon-token': TOKEN };

async function until(fn, what) {
  for (let i = 0; i < 200; i += 1) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('readHosting: a runner that does not say is unknown, never idle', () => {
  assert.equal(readHosting(null), null);
  assert.equal(readHosting({ pid: 1 }), null);
  assert.equal(readHosting({ hosting: { claude: [] } }), null);
  assert.equal(readHosting({ hosting: { claude: [], daemons: [], exec: [] } }).idle, true);
  assert.equal(readHosting({ hosting: { claude: [], daemons: [{ cwd: '/x' }], exec: [] } }).idle, false);
});

test('/info lists sessions, daemons and execs while they run, and drops them after', async (t) => {
  const root = tempDir('hfsmon-runner-hosting-');
  const work = path.join(root, 'work');
  mkdirSync(work);
  // `node` stands in for claude: the args of the start frame make it wait.
  const runner = createRunner({
    token: TOKEN, repoPath: path.join(root, 'repo'), worktreeRoot: path.join(root, 'wt'),
    attachmentsDir: path.join(root, 'att'), monitorDir: root, claudeCommand: process.execPath,
  });
  const { port } = await runner.listen(0, '127.0.0.1');
  t.after(() => runner.close());
  const base = `http://127.0.0.1:${port}`;
  const hosting = async () => readHosting(await (await fetch(`${base}/info`, { headers })).json());
  const wait = ['-e', 'setInterval(() => {}, 1000)'];
  const open = async (route, frame) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, { headers });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(JSON.stringify(frame));
    return ws;
  };

  assert.equal((await hosting()).idle, true);

  const claude = await open('/claude', { start: { args: wait, cwd: work } });
  const daemon = await open('/daemon', { spawn: { bin: process.execPath, args: wait, cwd: work } });
  const abort = new AbortController();
  const exec = await fetch(`${base}/exec`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ file: process.execPath, args: wait, cwd: work }),
    signal: abort.signal,
  });
  assert.equal(exec.status, 200);

  const busy = await until(async () => {
    const h = await hosting();
    return h.claude.length && h.daemons.length && h.exec.length ? h : null;
  }, 'all three');
  assert.equal(busy.claude[0].cwd, work);
  assert.equal(busy.daemons[0].cwd, work);
  assert.equal(busy.daemons[0].bin, path.basename(process.execPath));
  assert.deepEqual(busy.exec, [{ cwd: work }]);

  claude.close();
  daemon.close();
  abort.abort();
  await until(async () => (await hosting()).idle, 'idle again');
});

test('a claude that cannot be spawned leaves nothing behind', async (t) => {
  const root = tempDir('hfsmon-runner-hosting-bad-');
  const runner = createRunner({
    token: TOKEN, repoPath: path.join(root, 'repo'), worktreeRoot: path.join(root, 'wt'),
    attachmentsDir: path.join(root, 'att'), monitorDir: root, claudeCommand: path.join(root, 'no-such-claude'),
  });
  const { port } = await runner.listen(0, '127.0.0.1');
  t.after(() => runner.close());
  const ws = new WebSocket(`ws://127.0.0.1:${port}/claude`, { headers });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ start: { args: [], cwd: root } }));
  t.after(() => ws.terminate());
  await until(async () => readHosting(await (await fetch(`http://127.0.0.1:${port}/info`, { headers })).json()).idle, 'idle');
});

test('a command with no cwd runs in the home folder, not inside the runner\'s checkout', async (t) => {
  const root = tempDir('hfsmon-runner-cwd-');
  const runner = createRunner({
    token: TOKEN, repoPath: path.join(root, 'repo'), worktreeRoot: path.join(root, 'wt'),
    attachmentsDir: path.join(root, 'att'), monitorDir: root,
  });
  const { port } = await runner.listen(0, '127.0.0.1');
  t.after(() => runner.close());
  const res = await fetch(`http://127.0.0.1:${port}/exec`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ file: process.execPath, args: ['-e', 'process.stdout.write(process.cwd())'] }),
  });
  const result = (await res.text()).trim().split('\n').map((l) => JSON.parse(l)).find((l) => l.result).result;
  assert.equal(realpathSync(result.stdout), realpathSync(homedir()));
});
