import './isolate.mjs';   // first: it isolates the data folder
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { freePort } from './free-port.mjs';

/**
 * The end of a kill is not the end of a port: Windows closes the sockets of a
 * process after `taskkill` returned, and a runner's `kill` only sends the order.
 * Here the servers live in this process and let go of their port only once the
 * board has asked for it, so a stop that does not ask always finds it open.
 */
const { store } = await import('../src/store.js');
const { config } = await import('../src/config.js');
const { ensureStackRunning, stopStack, stackHooks } = await import('../src/stack.js');
const { localMachine } = await import('../src/machine.js');

const machine = localMachine();
stackHooks.pollMs = 20;
const port = await freePort();
const wt = path.join(process.env.HFSMON_DATA_DIR, 'wt-ports');
mkdirSync(wt, { recursive: true });
config.stack = { healthTimeoutMinutes: 1, portRange: { from: port, to: port }, services: { app: { label: 'App', command: 'serve {port}' } } };

let server = null;
let handle = null;
const listen = () => new Promise((resolve, reject) => {
  server = http.createServer((_q, r) => r.end('ok'));
  server.once('error', reject);
  server.listen(port, '127.0.0.1', resolve);
});
const letGo = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
machine.daemon.spawn = async () => {
  await listen();
  handle = new EventEmitter();
  handle.kill = () => { handle.emit('exit', null); };   // returns at once; the port is still held
  return handle;
};

/** Counts what the board asks about the port from now on; `then` runs after the first answer. */
const ask = machine.portFree.bind(machine);
let asked = 0;
const watch = (then = () => {}) => {
  asked = 0;
  machine.portFree = async (p) => {
    const free = await ask(p);
    asked += 1;
    if (asked === 1) await then();
    return free;
  };
};
afterEach(async () => { delete machine.portFree; if (server?.listening) await letGo(); });

let n = 0;
const newTask = () => {
  n += 1;
  const task = store.addTask({ number: 900 + n, title: `t${n}`, labels: [], url: 'x', closed: false }, 'hfs');
  task.worktreePath = wt;
  task.state = 'pr_draft';
  return task;
};
const warned = (task) => task.log.some((l) => /App: port \d+ is still in use after stopping it/.test(l.line));

test('a stop is over when the ports are free, not when the kill is', async () => {
  const task = newTask();
  await ensureStackRunning(task.issue, { timeoutMs: 60_000 });
  stackHooks.portGoneMs = 60_000;
  watch(letGo);
  await stopStack(task.issue);
  assert.equal(await ask(port), true, 'the port is free when stopStack returns');
  assert.equal(asked, 2, 'taken, then free');
  assert.equal(warned(task), false);
  assert.equal(task.stack, null);
});

test('the same for a server left by an earlier board', async () => {
  const task = newTask();
  await listen();
  const { startedAt, kill } = machine.daemon;
  machine.daemon.startedAt = async () => 'then';
  machine.daemon.kill = async () => {};
  try {
    task.stack = { status: 'error', error: 'x', services: { app: { label: 'App', port, process: { pid: 1, startedAt: 'then' } } } };
    watch(letGo);
    await stopStack(task.issue);
    assert.equal(await ask(port), true, 'the port is free when stopStack returns');
  } finally {
    Object.assign(machine.daemon, { startedAt, kill });
  }
});

test('a port that is never let go does not hold the stop for ever, and is said', async () => {
  const task = newTask();
  watch();
  await ensureStackRunning(task.issue, { timeoutMs: 60_000 });
  stackHooks.portGoneMs = 100;
  await stopStack(task.issue);
  assert.equal(task.stack, null, 'stopped all the same');
  assert.ok(warned(task));
});

test('a service that had already ended is not waited for: its port may be somebody else\'s', async () => {
  const task = newTask();
  await ensureStackRunning(task.issue, { timeoutMs: 60_000 });
  handle.emit('exit', 1);
  watch();
  await stopStack(task.issue);
  assert.equal(asked, 0);
  assert.equal(warned(task), false);
});
