// The ports of the tests that start a server (`free-port.mjs`).
import './tmp-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { COUNT, FIRST, claimsDir, freePort } from './free-port.mjs';

const listen = (port, host = '127.0.0.1') => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(port, host, () => resolve(s));
});
const close = (s) => new Promise((resolve) => { s.close(resolve); });
const inRange = (port) => port >= FIRST && port < FIRST + COUNT;

test('a port is in the range, can be used, and is never given twice', async () => {
  const ports = [];
  for (let i = 0; i < 200; i += 1) ports.push(await freePort());
  assert.ok(ports.every(inRange), ports.join(' '));
  assert.equal(new Set(ports).size, 200);
  await close(await listen(ports[0]));
  await close(await listen(ports[1], '0.0.0.0'));
});

test('processes that ask at the same time never share one, and return them when they end', async () => {
  const lib = new URL('./free-port.mjs', import.meta.url).href;
  // Each one keeps its claims until its input ends.
  const code = `import { freePort } from ${JSON.stringify(lib)};
    const ports = [];
    for (let i = 0; i < 150; i += 1) ports.push(await freePort());
    process.stdin.on('end', () => process.exit(0)).resume();
    console.log(JSON.stringify(ports));`;
  const children = [1, 2, 3, 4].map(() => spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['pipe', 'pipe', 'inherit'] }));
  const lists = await Promise.all(children.map((c) => new Promise((resolve, reject) => {
    let out = '';
    c.stdout.on('data', (d) => { out += d; if (out.includes('\n')) resolve(JSON.parse(out)); });
    c.once('exit', (exit) => reject(new Error(`a child ended with code ${exit} before it answered`)));
  })));
  const ended = children.map((c) => new Promise((resolve) => { c.once('exit', resolve); }));
  for (const c of children) c.stdin.end();
  assert.deepEqual(await Promise.all(ended), [0, 0, 0, 0]);
  assert.equal(new Set(lists.flat()).size, 600);
  const kept = lists.flatMap((ports, i) => ports.filter((p) => {
    try { return readFileSync(path.join(claimsDir(), String(p)), 'utf8') === String(children[i].pid); } catch { return false; }
  }));
  assert.deepEqual(kept, [], 'no claim outlives its process');
});

/** Claims a row of ports by hand in the name of `pid`, and returns those that were not claimed already. */
function claimRow(pid) {
  mkdirSync(claimsDir(), { recursive: true });
  const row = [];
  for (let port = FIRST; port < FIRST + COUNT && row.length < 20; port += 1) {
    try {
      writeFileSync(path.join(claimsDir(), String(port)), String(pid), { flag: 'wx' });
      row.push(port);
    } catch { /* another test's */ }
  }
  return { row, drop: () => { for (const p of row) dropClaim(p, pid); } };
}
function dropClaim(port, pid) {
  const file = path.join(claimsDir(), String(port));
  try { if (readFileSync(file, 'utf8') === String(pid)) rmSync(file); } catch { /* taken over */ }
}

test('the claim of a process that is gone is taken over; that of one that runs is not', async () => {
  const gone = claimRow(2 ** 31 - 2); // no system gives a pid this high
  try {
    assert.ok(gone.row.includes(await freePort({ from: gone.row[0] })));
  } finally { gone.drop(); }
  const held = claimRow(process.ppid);
  try {
    assert.ok(!held.row.includes(await freePort({ from: held.row[0] })));
  } finally { held.drop(); }
});

test('a port that something else listens on is skipped', async () => {
  const port = await freePort();
  const other = await listen(port);
  try {
    dropClaim(port, process.pid); // only the listener is in the way now
    for (let i = 0; i < 3; i += 1) assert.notEqual(await freePort({ from: port }), port);
  } finally {
    await close(other);
  }
});
