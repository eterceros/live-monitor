import './isolate.mjs';
// What the runner relies on from express (json/raw parsers, query parsing)
// and ws (noServer + manual upgrade), pinned so a dependency bump is checkable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { WebSocket } from 'ws';

import { createRunner } from '../src/runner/app.js';
import { tempDir } from './teardown.mjs';

const TOKEN = 'tok-contract';
let runner;
let base;
let port;
let root;

before(async () => {
  root = tempDir('hfsmon-contract-');
  runner = createRunner({
    token: TOKEN, repoPath: path.join(root, 'repo'), worktreeRoot: path.join(root, 'wt'),
    attachmentsDir: path.join(root, 'att'), monitorDir: root,
  });
  ({ port } = await runner.listen(0, '127.0.0.1'));
  base = `http://127.0.0.1:${port}`;
});
after(async () => { await runner?.close(); });

const post = (route, body, headers = {}) => fetch(`${base}${route}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-hfsmon-token': TOKEN, ...headers },
  body,
});
// /port/free ignores unknown fields, so padding only exercises the parser.
const padded = (bytes) => JSON.stringify({ port: 1, pad: 'x'.repeat(bytes) });

test('json: ~1.5 MB is parsed and reaches the handler; over 2 MB is 413', async () => {
  const ok = await post('/port/free', padded(1.5 * 1024 * 1024));
  assert.equal(ok.status, 200);
  assert.equal(typeof (await ok.json()).value, 'boolean');

  const big = await post('/port/free', padded(2.2 * 1024 * 1024));
  assert.equal(big.status, 413);
  await big.arrayBuffer();
});

test('json: malformed body is 400 and the server keeps answering', async () => {
  const bad = await post('/port/free', '{"port": 1,');
  assert.equal(bad.status, 400);
  await bad.arrayBuffer();
  const after = await fetch(`${base}/info`, { headers: { 'x-hfsmon-token': TOKEN } });
  assert.equal(after.status, 200);
  assert.equal((await after.json()).pid, process.pid);
});

test('token: missing or wrong is 401 before any body parsing', async () => {
  for (const headers of [{ 'x-hfsmon-token': '' }, { 'x-hfsmon-token': 'nope' }]) {
    // malformed and oversized bodies: a parser running first would give 400/413
    for (const body of ['{"broken', padded(3 * 1024 * 1024)]) {
      const r = await post('/port/free', body, headers);
      assert.equal(r.status, 401);
      assert.deepEqual(await r.json(), { error: 'token' });
    }
  }
  const noHeader = await fetch(`${base}/info`);
  assert.equal(noHeader.status, 401);
  await noHeader.arrayBuffer();
});

test('raw + query: /fs/upload reads issue/name from the query as plain strings', async () => {
  const put = (qs, body = Buffer.from('hola')) => fetch(`${base}/fs/upload?${qs}`, {
    method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'x-hfsmon-token': TOKEN }, body,
  });
  const ok = await put('issue=7&name=a%20b.txt');
  assert.equal(ok.status, 200);
  const { path: saved, bytes } = await ok.json();
  assert.equal(bytes, 4);
  assert.equal(path.basename(path.dirname(saved)), '7');
  assert.match(path.basename(saved), /^\d+-a_b\.txt$/);

  // a repeated key is not a string, nor is bracket syntax turned into a string
  for (const qs of ['issue=7&issue=8', 'issue[a]=7']) {
    const r = await put(qs);
    assert.equal(r.status, 400, qs);
    await r.arrayBuffer();
  }
  // raw limit is 25 MB
  const big = await put('issue=7', Buffer.alloc(26 * 1024 * 1024));
  assert.equal(big.status, 413);
  await big.arrayBuffer();
});

/** Resolves 'open' or 'refused', never hangs. */
const tryWs = (url, opts) => new Promise((resolve) => {
  const ws = new WebSocket(url, opts);
  let done = false;
  const end = (v) => { if (!done) { done = true; resolve({ v, ws }); } };
  ws.on('open', () => end('open'));
  ws.on('unexpected-response', (_req, res) => { end(`refused:${res.statusCode}`); ws.terminate(); });
  ws.on('error', () => end('refused'));
  ws.on('close', () => end('refused'));
});

test('ws: /daemon with a valid token (query or header) opens and round-trips a spawn', { timeout: 15_000 }, async () => {
  const viaHeader = await tryWs(`ws://127.0.0.1:${port}/daemon`, { headers: { 'x-hfsmon-token': TOKEN } });
  assert.equal(viaHeader.v, 'open');
  viaHeader.ws.close();

  const { v, ws } = await tryWs(`ws://127.0.0.1:${port}/daemon?token=${TOKEN}`);
  assert.equal(v, 'open');
  const frames = [];
  const closed = new Promise((resolve) => ws.on('close', resolve));
  ws.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
  ws.send(JSON.stringify({
    spawn: { bin: process.execPath, cwd: root, env: {}, // the pause lets stdout drain before the child exits: the runner sends `exit`
    // on the child's exit event, which can otherwise beat the last line
    args: ['-e', 'console.log("ping"); setTimeout(() => {}, 200)'] },
  }));
  await closed;
  assert.equal(typeof frames[0]?.pid, 'number');
  assert.ok(frames.some((f) => f.line === 'ping'), JSON.stringify(frames));
  assert.deepEqual(frames.at(-1), { exit: { code: 0 } });
});

test('ws: bad token and unknown path are refused without opening', { timeout: 15_000 }, async () => {
  const bad = await tryWs(`ws://127.0.0.1:${port}/daemon?token=nope`);
  assert.equal(bad.v, 'refused:401');
  const none = await tryWs(`ws://127.0.0.1:${port}/daemon`);
  assert.equal(none.v, 'refused:401');
  const unknown = await tryWs(`ws://127.0.0.1:${port}/other?token=${TOKEN}`);
  assert.equal(unknown.v, 'refused');
  for (const r of [bad, none, unknown]) r.ws.terminate();
  // refused by the runner, not because it went down
  const alive = await fetch(`${base}/info`, { headers: { 'x-hfsmon-token': TOKEN } });
  assert.equal(alive.status, 200);
});
