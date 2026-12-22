import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * A stack the board believes is running, against real sockets: one server
 * that answers its health path, one port nothing listens on. What is being
 * proved is that `running` gets checked instead of trusted.
 */
const DIR = mkdtempSync(path.join(tmpdir(), 'hfsmon-health-'));
process.env.HFSMON_DATA_DIR = DIR;
const { store } = await import('../src/store.js');
const { config } = await import('../src/config.js');
const { refreshStackHealth, ensureStackRunning } = await import('../src/stack.js');

const listen = (handler) => new Promise((resolve) => {
  const srv = createServer(handler);
  srv.listen(0, '127.0.0.1', () => resolve(srv));
});
// Answers the health path the loaded config declares for its services (plus the
// historical `/metadata`), so the test does not depend on which one that is.
const healthPaths = new Set(['/metadata', ...Object.values(config.stack.services).map((s) => s.healthPath)]);
const up = await listen((req, res) => { res.statusCode = healthPaths.has(req.url) ? 200 : 404; res.end('{}'); });
// A port that was free a moment ago and has nothing on it now.
const gone = await listen(() => {});
const deadPort = gone.address().port;
await new Promise((r) => gone.close(r));

after(async () => {
  await new Promise((r) => up.close(r));
  store.flush();
  rmSync(DIR, { recursive: true, force: true });
});

const svc = (label, port) => ({ label, port, host: '127.0.0.1', url: `http://127.0.0.1:${port}`, localUrl: `http://127.0.0.1:${port}`, healthy: true });
const stackWith = (hfsPort, htsPort) => ({
  status: 'running', error: null, host: '127.0.0.1',
  services: { hfs: svc('HFS', hfsPort), hts: svc('HTS', htsPort) },
});
let n = 500;
const taskWith = (stack) => {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: 'x', closed: false }, 'hfs');
  task.stack = stack;
  return task;
};

test('todo responde: sigue en marcha, y lo confirma', async () => {
  const t = taskWith(stackWith(up.address().port, up.address().port));
  assert.equal(await refreshStackHealth(t), true);
  assert.equal(t.stack.status, 'running');
  assert.deepEqual(Object.values(t.stack.services).map((s) => s.healthy), [true, true]);
});

test('uno caído: el enlace se apaga, el stack sigue, y no cuenta como sano', async () => {
  const t = taskWith(stackWith(up.address().port, deadPort));
  assert.equal(await refreshStackHealth(t), false);
  assert.equal(t.stack.status, 'running', 'HFS sigue respondiendo');
  assert.equal(t.stack.services.hfs.healthy, true);
  assert.equal(t.stack.services.hts.healthy, false);
});

test('ninguno responde: el stack pasa a error y queda en el log', async () => {
  const t = taskWith(stackWith(deadPort, deadPort));
  assert.equal(await refreshStackHealth(t), false);
  assert.equal(t.stack.status, 'error');
  assert.match(t.stack.error, /stopped responding/);
  assert.ok(t.log.some((l) => /stopped responding/.test(l.line)));
});

test('after a failed check the stack is asked again: in error while nothing answers, running once it does', async () => {
  const t = taskWith(stackWith(deadPort, deadPort));
  assert.equal(await refreshStackHealth(t), false);
  assert.equal(t.stack.status, 'error');
  assert.equal(t.stack.lost, true, 'marked so the poller keeps asking');
  assert.equal(await refreshStackHealth(t), false);
  assert.equal(t.stack.status, 'error', 'still down: stays in error');
  assert.equal(t.stack.lost, true);
  const port = up.address().port;
  for (const s of Object.values(t.stack.services)) Object.assign(s, { port, url: `http://127.0.0.1:${port}`, localUrl: `http://127.0.0.1:${port}` });
  assert.equal(await refreshStackHealth(t), true);
  assert.equal(t.stack.status, 'running');
  assert.equal(t.stack.lost, undefined);
  assert.equal(t.stack.error, null);
  assert.ok(t.log.some((l) => /answer again: taken back as running/.test(l.line)));
});

// A server that holds each request until the test lets it go: a health check
// that is "in flight" while something else happens to the stack.
const held = [];
let holding = false;
let mode = 200;
const slow = await listen((_req, res) => {
  if (holding) { held.push(res); return; }
  res.statusCode = mode; res.end('{}');
});
after(() => { release(); slow.closeAllConnections?.(); return new Promise((r) => slow.close(r)); });
// The first look at a task loads its project's stack recipe; do it before the race starts.
const warm = () => refreshStackHealth(taskWith(stackWith(up.address().port, up.address().port)));
const hold = () => { holding = true; };
const release = (code = 200) => { holding = false; mode = code; for (const res of held.splice(0)) { res.statusCode = code; res.end('{}'); } };
const arrived = async () => { for (let i = 0; i < 200 && !held.length; i += 1) await new Promise((r) => setTimeout(r, 10)); assert.ok(held.length, 'the check reached the server'); };
const toSlow = (stack) => {
  const port = slow.address().port;
  for (const s of Object.values(stack.services)) Object.assign(s, { port, url: `http://127.0.0.1:${port}`, localUrl: `http://127.0.0.1:${port}` });
  return stack;
};

test('a stack that is not running is not probed or touched: not running, no stack, no services', async () => {
  for (const stack of [null, { status: 'stopping', error: null, services: {} }, { status: 'starting', error: null, services: {} }]) {
    const t = taskWith(stack);
    assert.equal(await refreshStackHealth(t), false);
    assert.deepEqual(t.stack, stack);
  }
  // Running with no services: nothing can be unhealthy, so it is never an error.
  const none = taskWith({ status: 'running', error: null, services: {} });
  assert.equal(await refreshStackHealth(none), false);
  assert.equal(none.stack.status, 'running');
  assert.equal(none.stack.lost, undefined);
  // In error with the mark but no services: nothing to ask, stays as it is.
  const empty = taskWith({ status: 'error', error: 'x', lost: true, services: {} });
  assert.equal(await refreshStackHealth(empty), false);
  assert.equal(empty.stack.status, 'error');
});

test('an error without the mark (a start that failed) is never taken back as running', async () => {
  const t = taskWith({ ...stackWith(up.address().port, up.address().port), status: 'error', error: 'the build failed' });
  assert.equal(await refreshStackHealth(t), false);
  assert.equal(t.stack.status, 'error');
  assert.equal(t.stack.error, 'the build failed');
});

test('a stop that failed halfway is not undone by servers that still answer', async () => {
  const port = up.address().port;
  const t = taskWith({ ...stackWith(port, port), status: 'error', error: 'could not stop everything', stopFailed: true, lost: true });
  assert.equal(await refreshStackHealth(t), false);
  assert.equal(t.stack.status, 'error');
  assert.equal(t.stack.stopFailed, true);
});

test('stopping the stack drops the mark, and a stopped stack is never asked again', async () => {
  const { stopStack } = await import('../src/stack.js');
  const t = taskWith({ ...stackWith(deadPort, deadPort), status: 'error', error: 'the task servers stopped responding', lost: true });
  await stopStack(t.issue);
  assert.equal(t.stack, null);
  assert.equal(await refreshStackHealth(t), false);
  assert.equal(t.stack, null);
});

test('while a lost stack is being asked, a fresh start replaces it: the new one is not turned into running', async () => {
  const t = taskWith(toSlow({ ...stackWith(deadPort, deadPort), status: 'error', error: 'x', lost: true }));
  await warm();
  hold();
  const check = refreshStackHealth(t);
  await arrived();
  // The new start already knows the same services (and they answer): only the
  // identity of the stack tells it apart from the one that was being asked.
  const fresh = toSlow({ status: 'starting', error: null, services: { hfs: svc('HFS', 0), hts: svc('HTS', 0) } });
  t.stack = fresh;
  release(200);
  assert.equal(await check, false);
  assert.equal(t.stack, fresh);
  assert.equal(t.stack.status, 'starting');
  assert.equal(t.log.some((l) => /taken back as running/.test(l.line)), false);
});

test('while a lost stack is being asked, a stop begins: it stays in the stop', async () => {
  const t = taskWith(toSlow({ ...stackWith(deadPort, deadPort), status: 'error', error: 'x', lost: true }));
  await warm();
  hold();
  const check = refreshStackHealth(t);
  await arrived();
  t.stack.status = 'stopping';
  delete t.stack.lost;
  release(200);
  assert.equal(await check, false);
  assert.equal(t.stack.status, 'stopping');
});

test('while a running stack is being asked, it is stopped or stopping: no error is written over it', async () => {
  for (const mutate of [
    (t) => { t.stack = null; },
    (t) => { t.stack.status = 'stopping'; },
    (t) => { t.stack = { status: 'starting', services: {}, error: null }; },
  ]) {
    const t = taskWith(toSlow(stackWith(deadPort, deadPort)));
    await warm();
    hold();
    const check = refreshStackHealth(t);
    await arrived();
    mutate(t);
    const after = t.stack && t.stack.status;
    release(500); // nothing answers ok
    assert.equal(await check, false);
    assert.equal(t.stack?.status ?? null, after ?? null);
    assert.equal(t.stack?.lost, undefined);
    assert.equal(t.stack?.error ?? null, null);
  }
});

test('un stack que no está en marcha no se pregunta', async () => {
  const t = taskWith({ status: 'starting', services: {}, error: null });
  assert.equal(await refreshStackHealth(t), false);
  assert.equal(t.stack.status, 'starting');
});

test('ensureStackRunning no se fía de «running»: lo detecta caído y lo relanza', async () => {
  // A build that fails at once stands in for cargo: what matters is that the
  // dead stack was noticed, cleared and started again — not the compile.
  const before = config.stack.buildCommand;
  config.stack.buildCommand = 'node -e "process.exit(3)"';
  try {
    const t = taskWith(stackWith(deadPort, deadPort));
    t.worktreePath = DIR;
    t.state = 'pr_draft';
    await assert.rejects(() => ensureStackRunning(t.issue, { timeoutMs: 60_000 }), /the stack did not start/);
    assert.ok(t.log.some((l) => /stopping the servers/.test(l.line)), 'se limpió el stack muerto');
    assert.ok(t.log.some((l) => /building/.test(l.line)), 'y se volvió a arrancar');
  } finally {
    config.stack.buildCommand = before;
  }
});

test('tras un reinicio del tablero, si todo responde se recuperan; si no, siguen caídos', async () => {
  const lost = (stack) => ({ ...stack, status: 'error', error: 'restarted', lost: true });
  const ok = taskWith(lost(stackWith(up.address().port, up.address().port)));
  assert.equal(await refreshStackHealth(ok), true);
  assert.equal(ok.stack.status, 'running');
  assert.equal(ok.stack.lost, undefined);
  assert.equal(ok.stack.error, null);
  const partial = taskWith(lost(stackWith(up.address().port, deadPort)));
  assert.equal(await refreshStackHealth(partial), false);
  assert.equal(partial.stack.status, 'error');
  assert.equal(partial.stack.lost, true);
});
