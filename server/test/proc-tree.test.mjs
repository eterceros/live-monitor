import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { tempDir } from './teardown.mjs';
import { classifyHolders, treeOf, captureTree, endCaptured, endHolders } from '../src/holders.js';
import { ChatSession, sessionHooks } from '../src/session.js';

const p = (pid, ppid, name, inside = false, start = pid) => ({ pid, ppid, name, what: name, inside, start });
const pids = (list) => list.map((x) => x.pid).sort((a, b) => a - b);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid) {
  for (let i = 0; i < 200 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 50));
  return !alive(pid);
}

test('the person\'s terminal and editor are spared; orphans and the board\'s own are not', () => {
  const procs = [
    p(1, 0, 'explorer.exe'),
    p(2, 1, 'WindowsTerminal.exe'), p(3, 2, 'pwsh.exe', true), p(4, 3, 'node.exe'),
    p(5, 1, 'cmd.exe', true),
    p(6, 1, 'Code.exe'), p(7, 6, 'node.exe', true),
    p(10, 2, 'node.exe'),                                   // the board, started from a terminal
    p(11, 10, 'claude.exe'), p(12, 11, 'pnpm.exe', true), p(13, 12, 'node.exe'),
    p(20, 999, 'node.exe', true),                           // orphan
  ];
  const { end, spare } = classifyHolders(procs, 10);
  assert.deepEqual(pids(end), [12, 13, 20]);
  assert.deepEqual(pids(spare), [3, 4, 5, 7]);
});

test('the board and its ancestors are in neither list, and a reused parent pid is not a parent', () => {
  const procs = [p(2, 0, 'bash', true), p(10, 2, 'node', true), p(30, 40, 'node', true), p(40, 0, 'tmux: server', false, 99)];
  const { end, spare } = classifyHolders(procs, 10);
  assert.deepEqual(pids(end), [30]);
  assert.deepEqual(spare, []);
  assert.deepEqual(treeOf(procs, 2, 10), []);
  assert.deepEqual(pids(treeOf(procs, 40, 10)), [40]);
});

/** A parent that starts a child, standing in `cwd`; both are ours. */
async function family(t, cwd) {
  const script = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });"
    + "process.stdout.write(String(c.pid)); setInterval(() => {}, 1000)";
  const parent = spawn(process.execPath, ['-e', script], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
  const child = await new Promise((r) => parent.stdout.once('data', (d) => r(Number(d))));
  t.after(() => { for (const pid of [parent.pid, child]) { try { process.kill(pid); } catch { /* gone */ } } });
  return { parent: parent.pid, child };
}

test('a captured tree is ended even after its parent has gone', async (t) => {
  const f = await family(t, tempDir('hfsmon-tree-'));
  const tree = await captureTree(f.parent);
  assert.ok(pids(tree).includes(f.child));
  process.kill(f.parent);
  assert.ok(await gone(f.parent));
  await endCaptured(tree);
  assert.ok(await gone(f.child));
});

test('endHolders ends what stands inside a folder, with its children, and logs each', async (t) => {
  const dir = path.join(tempDir('hfsmon-inside-'), 'wt');
  mkdirSync(dir);
  const f = await family(t, dir);
  const lines = [];
  assert.deepEqual(await endHolders(dir, { onLine: (l) => lines.push(l) }), []);
  assert.ok(await gone(f.parent));
  assert.ok(await gone(f.child));
  for (const pid of [f.parent, f.child]) assert.ok(lines.some((l) => l.startsWith(`ending pid ${pid},`)), lines.join('\n'));
  assert.ok(existsSync(dir));
});

test('closing a session reads the tree before letting the CLI go, then ends what is left', async (t) => {
  const saved = { ...sessionHooks };
  t.after(() => Object.assign(sessionHooks, saved));
  const order = [];
  sessionHooks.graceMs = 0;
  sessionHooks.captureTree = async (pid) => { order.push(`capture ${pid}`); return [{ pid, start: 1 }]; };
  sessionHooks.endCaptured = async () => { order.push('end'); };
  const queryFn = ({ options }) => {
    options.onProcessSpawned(4242);
    let release;
    const gen = (async function* run() { await new Promise((r) => { release = r; }); }());
    gen.supportedCommands = async () => [];
    gen.close = () => { order.push('close'); release?.(); };
    return gen;
  };
  const s = new ChatSession({ cwd: '.', model: 'm', idleMs: 0, queryFn });
  await s.commands();
  s.close();
  assert.equal(s.alive, false);
  await ChatSession.settled();
  assert.deepEqual(order, ['capture 4242', 'close', 'end']);
});
