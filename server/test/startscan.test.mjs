import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { removeTree, tempDir } from './teardown.mjs';
import { inWorker, scanProfile, scanStart } from '../src/startscan.js';
import { proposeStart } from '../src/webstart.js';

/** The look at a project never holds the board, and never outlives its time. */

const dirs = [];
after(() => Promise.all(dirs.map(removeTree)));
function repo(files) {
  const dir = tempDir('hfsmon-startscan-');
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), body);
  }
  return dir;
}
const VITE = { 'package.json': '{"scripts":{"dev":"vite"},"devDependencies":{"vite":"7"}}', 'package-lock.json': '{}', 'index.html': '' };
const EMPTY = { status: 'unknown', stack: null, apps: [], fronts: [], front: null, notes: [], unknown: [] };

test('the worker gives the same answer, the front end asked for and the profile', async () => {
  const dir = repo(VITE);
  assert.deepEqual(await scanStart(dir), await proposeStart(dir));
  assert.equal(await scanProfile(dir), 'node-web');
  const two = repo({ 'a/package.json': VITE['package.json'], 'a/index.html': '', 'b/package.json': VITE['package.json'], 'b/index.html': '' });
  assert.equal((await scanStart(two, { front: 'b' })).front, 'b');
  assert.equal((await scanStart(path.join(dir, 'nope'))).status, 'none');
});

test('the event loop goes on while a project is read', async () => {
  const body = 'http://localhost:3000 const a = process.env.A ?? 1;\n'.repeat(3000);
  const dir = repo({ ...VITE, ...Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`src/f${i}.ts`, body])) });
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 5);
  const p = await scanStart(dir);
  clearInterval(timer);
  assert.equal(p.front, '.');
  assert.ok(ticks >= 5, `${ticks} ticks`);
});

test('out of time: an honest answer', async () => {
  const dir = repo(VITE);
  assert.deepEqual(await scanStart(dir, { timeoutMs: 1 }), { ...EMPTY, cut: 'time' });
  // The profile: what the root says, without the look into the folders.
  const inFolder = Object.fromEntries(Object.entries(VITE).map(([f, v]) => [`web/${f}`, v]));
  for (const [files, whole, quick] of [[VITE, 'node-web', 'node-web'], [{ 'requirements.txt': '' }, 'python', 'python'], [{ 'README.md': '#', ...inFolder }, 'node-web', 'docs-research']]) {
    const at = repo(files);
    assert.deepEqual([await scanProfile(at), await scanProfile(at, { timeoutMs: 1 })], [whole, quick]);
  }
});

test('a thread in an endless loop is answered for at once and really ends', async () => {
  const file = path.join(repo({ 'loop.mjs': "import { workerData } from 'node:worker_threads';\nconst n = new Int32Array(workerData);\nfor (;;) Atomics.add(n, 0, 1);\n" }), 'loop.mjs');
  const shared = new SharedArrayBuffer(4);
  const count = new Int32Array(shared);
  const answer = inWorker(file, shared, 1500);
  while (!Atomics.load(count, 0)) await wait(10);
  const from = Date.now();
  assert.deepEqual(await answer, { cut: 'time' });
  assert.ok(Date.now() - from < 4000);
  for (let last = -1, tries = 0; last !== Atomics.load(count, 0); tries++) {
    assert.ok(tries < 50, 'the loop goes on');
    last = Atomics.load(count, 0);
    await wait(100);
  }
});

test('a thread that breaks or says nothing is an error, not a rejection', async () => {
  const dir = repo({ 'throws.mjs': "throw new Error('broken on purpose');", 'silent.mjs': '' });
  assert.deepEqual(await inWorker(path.join(dir, 'throws.mjs'), {}, 20_000), { cut: 'error' });
  assert.deepEqual(await inWorker(path.join(dir, 'silent.mjs'), {}, 20_000), { cut: 'error' });
});
