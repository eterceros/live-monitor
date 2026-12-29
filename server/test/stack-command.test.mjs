import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { removeTreeReported } from './teardown.mjs';

/**
 * Command-based stack services, for real: small node servers started through
 * the local machine, so the cmd.exe / sh wrapper, `{port}` substitution and the
 * process-tree kill are exercised rather than assumed. The processes are only
 * ever ended by the pids they wrote down.
 */
const DIR = mkdtempSync(path.join(tmpdir(), 'hfsmon-stackcmd-'));
process.env.HFSMON_DATA_DIR = DIR;
process.env.HFSMON_STACKS_DIR = path.join(DIR, 'stacks');
const { store } = await import('../src/store.js');
const { config } = await import('../src/config.js');
const { ensureStackRunning, startStack, stopStack, stackProblem, stackHooks, publicStack, refreshStackHealth } = await import('../src/stack.js');
const { serviceEnv } = await import('../src/stack-env.js');
const { localMachine, procTools } = await import('../src/machine.js');
const net = await import('node:net');

const SERVER = `
const http = require('http'), fs = require('fs'), path = require('path');
const name = process.argv[2];
const port = Number(process.argv[3] || process.env.MOCK_PORT);
http.createServer((q, r) => r.end('ok')).listen(port, '127.0.0.1', () => {
  fs.writeFileSync(path.join(__dirname, 'rec-' + name + '.json'), JSON.stringify({
    pid: process.pid, cwd: process.cwd(), port, argv: process.argv.slice(3), seen: process.env.SEEN_PORT,
  }));
});
`;

/**
 * A stop command: `node stop.cjs <name> <mode> ...`. Every run appends a line to
 * `stop-<name>.log` beside the script (cwd, the SEEN_PORT it got, its argv, and
 * whether the panel server was still alive: the order the board promises).
 * `fail` exits 3, `slow` ends after a moment, `hang` writes its pid and never ends.
 */
const STOP = `
const fs = require('fs'), path = require('path');
const [name, mode] = process.argv.slice(2);
let panelAlive = null;
try {
  const pid = JSON.parse(fs.readFileSync(path.join(__dirname, 'rec-panel.json'), 'utf8')).pid;
  try { process.kill(pid, 0); panelAlive = true; } catch { panelAlive = false; }
} catch { /* no panel record */ }
fs.appendFileSync(path.join(__dirname, 'stop-' + name + '.log'), JSON.stringify({
  cwd: process.cwd(), seen: process.env.SEEN_PORT, argv: process.argv.slice(2), panelAlive,
}) + '\\n');
if (mode === 'fail') process.exit(3);
if (mode === 'slow') setTimeout(() => process.exit(0), 800);
else if (mode === 'hang') {
  fs.writeFileSync(path.join(__dirname, 'hang-' + name + '.pid'), String(process.pid));
  setInterval(() => {}, 1000);
}
`;

/** pid -> the last moment (epoch ms) at which it was known to be our process. */
const pids = new Map();
// The latest moment wins: a pid written down again is a newer process of ours that was handed it.
const note = (pid, at = Date.now()) => { if (pid > 0) pids.set(pid, Math.max(at, pids.get(pid) ?? 0)); };
const real = (p) => realpathSync.native(p).toLowerCase();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/**
 * The pids of these `[pid, at]` pairs that are still our processes. Windows hands a
 * freed pid out again within seconds, so it must also have been created before it was
 * written down (2 s of slack). When in doubt, none: nothing is killed.
 */
/** When a Linux process started (epoch ms, within a second); undefined where /proc does not say. */
const procStart = (pid) => {
  try {
    // After the name, which may hold spaces: state is field 3, starttime field 22, in 1/100 s since boot.
    const ticks = Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[19]);
    const boot = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))[1]);
    const at = boot * 1000 + ticks * 10;
    return Number.isFinite(at) ? at : undefined;
  } catch { return undefined; }
};
const ours = (list) => {
  const live = list.filter(([pid]) => alive(pid));
  if (!live.length) return [];
  if (process.platform !== 'win32') {
    // Linux says when a process started in /proc; elsewhere a live pid is taken as ours.
    const started = live.map(([pid]) => procStart(pid));
    return live.filter(([, at], i) => started[i] === undefined || started[i] <= at + 2000).map(([pid]) => pid);
  }
  const query = `Get-CimInstance Win32_Process -Filter '${live.map(([pid]) => `ProcessId=${pid}`).join(' OR ')}' | Where-Object { $_.CreationDate } | ForEach-Object { [string]::Format([cultureinfo]::InvariantCulture, '{0} {1}', $_.ProcessId, [DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()) }`;
  let out = '';
  try { out = execFileSync('powershell.exe', ['-NoProfile', '-Command', query], { encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return []; }
  const created = new Map([...out.matchAll(/^(\d+) (\d+)\r?$/gm)].map((m) => [Number(m[1]), Number(m[2])]));
  return live.filter(([pid, at]) => created.get(pid) <= at + 2000).map(([pid]) => pid);
};
/** Ends the ones of these noted pids that are still our processes. */
const endOurs = (...ps) => {
  for (const pid of ours(ps.filter(Boolean).map((p) => [p, pids.get(p)]))) {
    // flaky-ok: only a process created before its pid was written down
    try { process.kill(pid); } catch { /* gone */ }
  }
};
const until = async (fn, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return false;
};

/** A git repo with the test server and an `app/` + `app/svc/` folder: the "worktree". */
function worktree(label) {
  const wt = path.join(DIR, label);
  mkdirSync(path.join(wt, 'app', 'svc'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: wt });
  writeFileSync(path.join(wt, 'srv.cjs'), SERVER);
  writeFileSync(path.join(wt, 'stop.cjs'), STOP);
  return wt;
}
let n = 700;
const tasks = [];
function taskIn(wt) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: 'x', closed: false }, 'hfs');
  task.worktreePath = wt;
  task.state = 'pr_draft';
  tasks.push(task);
  return task;
}
/** Writes down every pid a test server recorded in this worktree, so cleanup can reach it. */
const collect = (wt) => {
  let names = [];
  try { names = readdirSync(wt).filter((f) => /^rec-.*\.json$/.test(f)); } catch { /* no worktree */ }
  for (const f of names) {
    try {
      const at = statSync(path.join(wt, f)).mtimeMs;
      note(JSON.parse(readFileSync(path.join(wt, f), 'utf8')).pid, at);
    } catch { /* half-written */ }
  }
};
// A service without a health path counts as up as soon as its port answers, which can be a
// moment before the process finished writing its record: wait for a readable one.
const rec = async (wt, name) => {
  const file = path.join(wt, `rec-${name}.json`);
  let rec = null;
  let at = 0;
  assert.ok(await until(() => {
    try { at = statSync(file).mtimeMs; rec = JSON.parse(readFileSync(file, 'utf8')); return true; } catch { return false; }
  }, 10_000), `the ${name} service wrote its record`);
  note(rec.pid, at);
  return rec;
};
/** True when nothing listens on the port any more: one connection attempt, no polling. */
const closed = (port) => new Promise((resolve) => {
  const s = net.connect({ port, host: '127.0.0.1' });
  s.once('connect', () => { s.destroy(); resolve(false); });
  s.once('error', () => resolve(true));
});

const hfsStack = config.stack;
// Look often instead of every 3 s: the services answer within a second, and the
// fixed sleeps made the test mostly waiting (and slow enough to trip under load).
stackHooks.pollMs = 200;
// A slice of the range per process, so two suites running at once do not fight
// for the same ports between `portFree` (0.0.0.0) and the service's bind.
const SLICE = 29100 + (process.pid % 8) * 10;
const PORTS = { from: SLICE, to: SLICE + 9 };
// Above the 60 s health deadline of `base()`, so a slow start reports the health
// warning rather than the start loop giving up first.
const START_MS = 120_000;
const NODE_INSTALL = `node -e "require('fs').appendFileSync('installs.txt','x')"`;
const base = () => ({
  cwd: 'app',
  installCommand: NODE_INSTALL,
  healthTimeoutMinutes: 1,
  portRange: PORTS,
  primary: 'panel',
  services: {
    mock: { label: 'Mock', command: 'node ../../srv.cjs mock', cwd: 'svc', portEnv: 'MOCK_PORT', env: { SEEN_PORT: '{port}' }, healthPath: '/health' },
    panel: { label: 'Panel', command: 'node ../srv.cjs panel "{port}"' },
  },
});
/** `base()` where the panel service also declares a stop command (`mode` per `STOP`). */
const withStop = (mode = 'ok', over = {}) => {
  const stack = base();
  stack.services.panel = {
    ...stack.services.panel,
    env: { SEEN_PORT: '{port}' },
    stopCommand: `node ../stop.cjs panel ${mode} {port}`,
    ...over,
  };
  return stack;
};
const stopLog = (wt, name) => {
  try { return readFileSync(path.join(wt, `stop-${name}.log`), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
/** What `task.stack` looks like after a board restart: no handles, a stop record per service. */
const restarted = (stop) => ({
  status: 'error', error: 'The board restarted', host: '127.0.0.1',
  services: { panel: { label: 'Panel', port: PORTS.to, healthy: false, stop: { cwd: DIR, env: {}, timeoutMs: 20_000, machine: 'local', ...stop } } },
});
const withStack = async (stack, fn) => {
  config.stack = stack;
  try { return await fn(); } finally { config.stack = hfsStack; }
};

after(async () => {
  config.stack = hfsStack;
  // Stop what the board still holds first, with the stack each task ran under.
  for (const t of tasks) {
    if (t.stack) await stopStack(t.issue).catch(() => {});
  }
  // Then the recorded pids, after a moment for trees that are still ending. One that is
  // alive may be another process by now (Windows hands a freed pid out again within
  // seconds), so only one created before it was written down is ended.
  await until(() => [...pids.keys()].every((pid) => !alive(pid)), 1500);
  endOurs(...pids.keys());
  store.flush();
  // Daemons ran with their cwd inside DIR; a tree that is still ending holds it on Windows.
  await removeTreeReported('stack-command', DIR, { tolerate: true, timeoutMs: 3000 });
});

test('servicios por comando: shell, cwd, {port}, primary primero, sin build, instala una vez', async () => {
  const wt = worktree('wt-a');
  const t = taskIn(wt);
  try { await withStack(base(), async () => {
    await ensureStackRunning(t.issue, { timeoutMs: START_MS });
    collect(wt);
    assert.deepEqual(Object.keys(t.stack.services), ['panel', 'mock'], 'primary primero');
    assert.equal(t.stack.status, 'running');
    assert.ok(!t.log.some((l) => /building/.test(l.line)), 'sin buildCommand no hay build');

    const panel = await rec(wt, 'panel');
    const mock = await rec(wt, 'mock');
    assert.equal(panel.port, t.stack.services.panel.port);
    assert.deepEqual(panel.argv, [String(panel.port)], '{port} sustituido en el comando, comillas incluidas');
    assert.equal(real(panel.cwd), real(path.join(wt, 'app')), 'cwd del stack');
    assert.equal(real(mock.cwd), real(path.join(wt, 'app', 'svc')), 'cwd del servicio');
    assert.equal(mock.port, t.stack.services.mock.port, 'portEnv entrega el puerto');
    assert.equal(mock.seen, String(mock.port), '{port} sustituido en env');
    assert.equal(readFileSync(path.join(wt, 'app', 'installs.txt'), 'utf8'), 'x');

    // Stopping ends the whole tree: node is a grandchild of cmd.exe / sh.
    const ports = [panel.port, mock.port];
    await stopStack(t.issue);
    // stopStack waits for the trees: no polling, one look.
    assert.deepEqual(await Promise.all(ports.map(closed)), [true, true], 'los puertos quedan cerrados al volver stopStack');
    assert.ok(await until(() => !alive(panel.pid) && !alive(mock.pid)), 'los procesos hijos murieron');

    // Same lockfile (none): the marker skips the install.
    await ensureStackRunning(t.issue, { timeoutMs: START_MS });
    assert.equal(readFileSync(path.join(wt, 'app', 'installs.txt'), 'utf8'), 'x', 'no se reinstala');
    assert.ok(t.log.some((l) => /skipping the install/.test(l.line)));
    assert.ok(!existsSync(path.join(wt, 'app', '.board-stack-installed')), 'la marca no ensucia el árbol');
    const again = [await rec(wt, 'panel'), await rec(wt, 'mock')];
    await stopStack(t.issue);
    assert.ok(await until(() => again.every((r) => !alive(r.pid))));

    // A changed lockfile installs again.
    writeFileSync(path.join(wt, 'app', 'package-lock.json'), '{"v":1}');
    await ensureStackRunning(t.issue, { timeoutMs: START_MS });
    assert.equal(readFileSync(path.join(wt, 'app', 'installs.txt'), 'utf8'), 'xx');
    const last = [await rec(wt, 'panel'), await rec(wt, 'mock')];
    await stopStack(t.issue);
    assert.ok(await until(() => last.every((r) => !alive(r.pid))));
  }); } finally { collect(wt); }
});

test('la instalación que falla da un error claro con el final de la salida', async () => {
  const wt = worktree('wt-b');
  const t = taskIn(wt);
  const stack = { ...base(), installCommand: `node -e "console.log('out-qrs');console.error('boom-xyz');process.exit(2)"` };
  await withStack(stack, async () => {
    await assert.rejects(() => ensureStackRunning(t.issue, { timeoutMs: START_MS }), /the stack did not start: dependency install failed: [\s\S]*out-qrs[\s\S]*boom-xyz/);
    assert.ok(!existsSync(path.join(wt, 'rec-panel.json')), 'ningún servicio llegó a arrancar');
  });
});

test('un stack con forma hfs sigue igual: compila y pide el binario', async () => {
  const wt = worktree('wt-c');
  const t = taskIn(wt);
  const stack = {
    buildCommand: `node -e "console.log('built')"`, profile: 'debug', healthTimeoutMinutes: 1,
    portRange: PORTS,
    services: { hfs: { label: 'HFS', binName: 'hfs', portEnv: 'HFS_SERVER_PORT', healthPath: '/metadata' } },
  };
  assert.equal(stackProblem(stack), null);
  await withStack(stack, async () => {
    await assert.rejects(() => ensureStackRunning(t.issue, { timeoutMs: START_MS }), /not found after building/);
    assert.ok(t.log.some((l) => /building \(debug\)/.test(l.line)));
  });
});

test('la configuración real de hfs pasa la validación', () => {
  assert.equal(stackProblem(config.stack), null);
});

test('la validación rechaza lo que no se puede ejecutar', () => {
  const svc = { label: 'S', command: 'x' };
  const ok = (extra, services = { a: svc }) => ({ services, ...extra });
  assert.equal(stackProblem(ok({})), null);
  for (const cwd of ['/abs', 'C:\\x', 'C:x', '\\\\srv\\share', '../up', 'a/../..', 'a\\..\\b', '']) {
    assert.match(stackProblem(ok({ cwd })), /^cwd /, `cwd ${JSON.stringify(cwd)}`);
  }
  assert.match(stackProblem(ok({}, { a: { ...svc, cwd: '../x' } })), /«a»: cwd/);
  assert.match(stackProblem(ok({}, { a: { ...svc, cwd: '/x' } })), /«a»: cwd/);
  assert.match(stackProblem(ok({}, { a: { label: 'S', command: 'x', binName: 'y' } })), /exactamente uno/);
  assert.match(stackProblem(ok({}, { a: { label: 'S' } })), /exactamente uno/);
  assert.match(stackProblem(ok({ primary: 'zzz' })), /primary «zzz»/);
  assert.match(stackProblem(ok({}, { a: { ...svc, healthPath: 'health' } })), /«a»: healthPath debe empezar por «\/»/);
  assert.equal(stackProblem(ok({}, { a: { ...svc, healthPath: '/health' } })), null);
  assert.match(stackProblem(ok({}, { 1: svc })), /solo con dígitos/);
  assert.match(stackProblem(ok({ portRange: { from: 5, to: 1 } })), /portRange/);
  assert.match(stackProblem({ services: {} }), /al menos un servicio/);
});

test('un cwd inválido es un 409 con el motivo al arrancar', async () => {
  const t = taskIn(worktree('wt-d'));
  await withStack({ ...base(), cwd: '../fuera' }, async () => {
    await assert.rejects(
      async () => ensureStackRunning(t.issue, { timeoutMs: 5_000 }),
      (e) => e.status === 409 && /invalid config\.stack: cwd/.test(e.message),
    );
  });
});

test('matar un handle ya terminado no lanza taskkill ni señales (pid reutilizable)', async () => {
  const daemon = localMachine().daemon;
  const win = localMachine().platform === 'win32';
  const calls = [];
  const realSpawn = procTools.spawn;
  const realKill = process.kill;
  procTools.spawn = (...a) => { calls.push(a[0]); return realSpawn(...a); };
  const handle = daemon.spawn(process.execPath, { cwd: DIR, args: ['-e', ''] });
  note(handle.pid);
  try {
    await new Promise((r) => handle.on('exit', r));
    if (!win) process.kill = (...a) => { calls.push(`kill:${a[0]}`); return realKill(...a); };
    await handle.kill();
    assert.deepEqual(calls, [], 'no se tocó ningún pid');
  } finally {
    procTools.spawn = realSpawn;
    process.kill = realKill;
  }
  // A live one does go through the tree kill, and kill() settles once it is dead.
  procTools.spawn = (...a) => { calls.push(a[0]); return realSpawn(...a); };
  const live = daemon.spawn(process.execPath, { cwd: DIR, args: ['-e', 'setInterval(()=>{},1000)'] });
  note(live.pid);
  try {
    assert.ok(await until(() => alive(live.pid), 5000));
    await live.kill();
    assert.equal(alive(live.pid), false, 'muerto al volver kill()');
    if (win) assert.deepEqual(calls, ['taskkill']);
  } finally {
    procTools.spawn = realSpawn;
  }
});

// The tree kill is `taskkill /T` on Windows: a grandchild must go with its parent.
// (`run` in exec.js does not do this, see exec.js; machine.test.mjs skips its POSIX twins.)
test('kill() de un daemon mata también al nieto (Windows)', { skip: process.platform !== 'win32' && 'solo Windows: en POSIX lo cubre machine.test.mjs', timeout: 20_000 }, async () => {
  const grandchildFile = path.join(DIR, 'grandchild.pid');
  const parent = `
    const { spawn } = require('child_process');
    const fs = require('fs');
    // detached: without it the grandchild also dies on a plain kill of the parent
    // (measured), and the test could not tell \`/T\` from its absence.
    const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: true });
    fs.writeFileSync(${JSON.stringify(grandchildFile)}, String(g.pid));
    setInterval(() => {}, 1000);
  `;
  const handle = localMachine().daemon.spawn(process.execPath, { cwd: DIR, args: ['-e', parent] });
  note(handle.pid);
  let grandchild = null;
  try {
    assert.ok(await until(() => existsSync(grandchildFile), 10_000), 'the parent started its child');
    grandchild = Number(readFileSync(grandchildFile, 'utf8'));
    note(grandchild, statSync(grandchildFile).mtimeMs);
    assert.ok(alive(grandchild), 'the grandchild is running before the kill');
    await handle.kill();
    assert.ok(await until(() => !alive(grandchild), 5000), 'the grandchild died with its parent');
  } finally {
    // Only the processes this test started, and only if they are still there.
    endOurs(handle.pid, grandchild);
  }
});

test('serviceEnv sustituye {port} y conserva la regla de HFS_BASE_URL', () => {
  assert.deepEqual(
    serviceEnv('mock', { env: { A: 'http://x:{port}/y', B: 'fijo' }, portEnv: 'P' }, 18090),
    { A: 'http://x:18090/y', B: 'fijo', P: '18090' },
  );
  assert.equal(serviceEnv('hfs', { env: {}, portEnv: 'P' }, 18091).HFS_BASE_URL, 'http://127.0.0.1:18091');
});

test('stopCommand y stopTimeoutSeconds: la validación los rechaza si no valen', () => {
  const svc = { label: 'S', command: 'x' };
  const ok = (over) => ({ services: { a: { ...svc, ...over } } });
  assert.equal(stackProblem(ok({ stopCommand: 'docker compose -p x-{port} down', stopTimeoutSeconds: 30 })), null);
  assert.equal(stackProblem(ok({})), null, 'sin stopCommand sigue valiendo');
  for (const stopCommand of ['', '  ', 5, null, {}]) {
    assert.match(stackProblem(ok({ stopCommand })), /«a»: stopCommand debe ser un texto no vacío/, JSON.stringify(stopCommand));
  }
  assert.match(stackProblem({ services: { a: { label: 'S', binName: 'hfs', stopCommand: 'x' } } }), /«a»: stopCommand solo vale en un servicio con command/);
  for (const stopTimeoutSeconds of [0, -1, 'x', NaN, null, Infinity]) {
    assert.match(stackProblem(ok({ stopTimeoutSeconds })), /«a»: stopTimeoutSeconds debe ser un número positivo/, String(stopTimeoutSeconds));
  }
});

test('parar corre la orden de parada con {port}, env y cwd resueltos, antes de matar el proceso', async () => {
  const wt = worktree('wt-s1');
  const t = taskIn(wt);
  try { await withStack(withStop(), async () => {
    await ensureStackRunning(t.issue, { timeoutMs: START_MS });
    collect(wt);
    const panel = await rec(wt, 'panel');
    const saved = t.stack.services.panel.stop;
    assert.equal(saved.command, `node ../stop.cjs panel ok ${panel.port}`, '{port} sustituido al arrancar');
    assert.equal(saved.timeoutMs, 120_000, 'por omisión 120 s');
    assert.equal(saved.env.SEEN_PORT, String(panel.port), 'el env ya resuelto');
    assert.equal(real(saved.cwd), real(path.join(wt, 'app')));
    assert.equal(typeof saved.machine, 'string');
    assert.equal(t.stack.services.mock.stop, undefined, 'solo el servicio que la declara');
    assert.equal(publicStack(t.stack).services.panel.stop, undefined, 'el navegador no ve el registro');
    assert.equal(stopLog(wt, 'panel').length, 0, 'no corre antes de parar');

    await stopStack(t.issue);
    const runs = stopLog(wt, 'panel');
    assert.equal(runs.length, 1);
    assert.equal(runs[0].seen, String(panel.port), 'el env llegó a la orden');
    assert.deepEqual(runs[0].argv, ['panel', 'ok', String(panel.port)]);
    assert.equal(real(runs[0].cwd), real(path.join(wt, 'app')), 'cwd del registro');
    assert.equal(runs[0].panelAlive, true, 'corre antes de matar el proceso');
    assert.equal(t.stack, null);
    assert.ok(await until(() => !alive(panel.pid)), 'y después el proceso muere');
  }); } finally { collect(wt); }
});

test('el registro no cambia si la configuración se edita después de arrancar', async () => {
  const wt = worktree('wt-s2');
  const t = taskIn(wt);
  try { await withStack(withStop(), async () => {
    await ensureStackRunning(t.issue, { timeoutMs: START_MS });
    collect(wt);
    config.stack.services.panel.stopCommand = 'node ../stop.cjs edited ok';
    await stopStack(t.issue);
    assert.equal(stopLog(wt, 'panel').length, 1, 'corrió lo guardado');
    assert.equal(stopLog(wt, 'edited').length, 0, 'no lo editado');
  }); } finally { collect(wt); }
});

test('un stack como queda tras un reinicio (error, registro, sin handles) se limpia al parar', async () => {
  const wt = worktree('wt-s3');
  const t = taskIn(wt);
  t.stack = restarted({ command: 'node stop.cjs hand ok', cwd: wt });
  await stopStack(t.issue);
  assert.equal(stopLog(wt, 'hand').length, 1, 'la orden guardada corrió');
  assert.equal(t.stack, null);
});

test('una orden de parada que falla deja el registro, el stack en error y lanza; el segundo intento la repite', async () => {
  const wt = worktree('wt-s4');
  const t = taskIn(wt);
  t.stack = restarted({ command: 'node stop.cjs boom fail', cwd: wt });
  await assert.rejects(() => stopStack(t.issue), /could not stop everything: panel: the stop command failed \(exit code 3\)/);
  assert.equal(t.stack.status, 'error');
  assert.match(t.stack.error, /try again/);
  assert.ok(t.stack.services.panel.stop, 'el registro sigue');
  await assert.rejects(() => stopStack(t.issue), /exit code 3/);
  assert.equal(stopLog(wt, 'boom').length, 2, 'el segundo Parar la corrió otra vez');
  t.stack.services.panel.stop.command = 'node stop.cjs boom ok';
  await stopStack(t.issue);
  assert.equal(stopLog(wt, 'boom').length, 3);
  assert.equal(t.stack, null, 'con éxito el stack desaparece');
});

test('una orden de parada colgada se corta al llegar a su tiempo', { timeout: 30_000 }, async () => {
  const wt = worktree('wt-s5');
  const t = taskIn(wt);
  const graceBefore = stackHooks.stopGraceMs;
  stackHooks.stopGraceMs = 300;
  t.stack = restarted({ command: 'node stop.cjs stuck hang', cwd: wt, timeoutMs: 500 });
  const began = Date.now();
  try {
    await assert.rejects(() => stopStack(t.issue), /could not stop everything: panel: /);
    assert.ok(Date.now() - began < 15_000, 'no esperó indefinidamente');
    assert.ok(t.stack.services.panel.stop, 'el registro se conserva');
    assert.equal(t.stack.status, 'error');
  } finally {
    stackHooks.stopGraceMs = graceBefore;
    // The global cleanup would run the hanging command again: nothing is owed now.
    t.stack = null;
    // Only the pid the hung command wrote down, if it is still there.
    try {
      const pid = Number(readFileSync(path.join(wt, 'hang-stuck.pid'), 'utf8'));
      note(pid, statSync(path.join(wt, 'hang-stuck.pid')).mtimeMs);
      endOurs(pid);
    } catch { /* it never started, or is gone */ }
  }
});

test('dos paradas a la vez: la segunda se rechaza con 409 y la primera termina', async () => {
  const wt = worktree('wt-s6');
  const t = taskIn(wt);
  t.stack = restarted({ command: 'node stop.cjs slow slow', cwd: wt });
  const first = stopStack(t.issue);
  assert.equal(t.stack.status, 'stopping', 'la tarjeta lo sabe mientras dura');
  await assert.rejects(() => stopStack(t.issue), (e) => e.status === 409 && /already stopping/.test(e.message));
  assert.throws(() => startStack(t.issue), (e) => e.status === 409 && /being stopped/.test(e.message));
  await first;
  assert.equal(t.stack, null);
});

test('si la carpeta del registro ya no existe, la orden corre desde el repo de la máquina', async () => {
  const wt = worktree('wt-s7');
  const t = taskIn(wt);
  // The fixture's repoPath does not exist: give the machine a real one for this test.
  const repo = path.join(DIR, 'repo-s7');
  mkdirSync(repo, { recursive: true });
  const repoBefore = config.project.repoPath;
  config.project.repoPath = repo;
  t.stack = restarted({ command: `node "${path.join(wt, 'stop.cjs')}" gone ok`, cwd: path.join(DIR, 'ya-no-existe') });
  try {
    await stopStack(t.issue);
  } finally { config.project.repoPath = repoBefore; }
  const [run] = stopLog(wt, 'gone');
  assert.equal(real(run.cwd), real(repo));
});

test('un registro de una máquina que no existe falla y se queda', async () => {
  const wt = worktree('wt-s8');
  const t = taskIn(wt);
  t.stack = restarted({ command: 'node stop.cjs far ok', cwd: wt, machine: 'no-such-box' });
  await assert.rejects(() => stopStack(t.issue), /could not stop everything: panel: .*no-such-box/);
  assert.ok(t.stack.services.panel.stop);
  t.stack = null;
});

test('startStack corre las sobras del stack anterior antes de lanzar, y no arranca si fallan', async () => {
  const wt = worktree('wt-s9');
  const t = taskIn(wt);
  try { await withStack(base(), async () => {
    t.stack = restarted({ command: 'node stop.cjs old fail', cwd: wt });
    startStack(t.issue);
    assert.deepEqual(t.stack.leftover.map((r) => r.name), ['panel'], 'el nuevo stack hereda lo que se debía');
    assert.ok(await until(() => t.stack.status === 'error', 20_000));
    assert.match(t.stack.error, /the previous stack could not be cleaned up: panel: .*exit code 3/);
    assert.equal(t.stack.leftover.length, 1, 'sigue pendiente');
    assert.ok(!existsSync(path.join(wt, 'rec-panel.json')), 'no se lanzó nada');

    // Once it can succeed, the next start cleans first and then launches.
    t.stack.leftover[0].command = 'node stop.cjs old ok';
    startStack(t.issue);
    assert.ok(await until(() => t.stack.status === 'running', START_MS));
    collect(wt);
    assert.equal(t.stack.leftover, undefined, 'las sobras se vaciaron');
    assert.equal(stopLog(wt, 'old').length, 2, 'primero falló, luego corrió bien');
    await stopStack(t.issue);
  }); } finally { collect(wt); }
});

test('un arranque que falla corre las órdenes de parada ya guardadas', async () => {
  const wt = worktree('wt-s10');
  const t = taskIn(wt);
  // The panel launches (and saves its stop record); the next service has no binary to run.
  const stack = withStop('ok');
  stack.services = { panel: stack.services.panel, extra: { label: 'Extra', binName: 'no-such-binary' } };
  try { await withStack(stack, async () => {
    await assert.rejects(() => ensureStackRunning(t.issue, { timeoutMs: START_MS }), /the stack did not start: .*not found/);
    collect(wt);
    assert.equal(stopLog(wt, 'panel').length, 1, 'la limpieza corrió en el catch');
    assert.equal(t.stack.services.panel.stop, undefined, 'y su registro se consumió');
    t.stack = null;
  }); } finally { collect(wt); }
});

test('publicStack quita los registros de parada y las sobras, y deja lo demás', () => {
  const stack = {
    status: 'error', error: 'x', host: 'h',
    services: { a: { label: 'A', port: 1, healthy: true, stop: { env: { TOKEN: 's3cret' } } } },
    leftover: [{ name: 'b', env: { TOKEN: 's3cret' } }],
  };
  const out = publicStack(stack);
  assert.ok(!JSON.stringify(out).includes('s3cret'));
  assert.deepEqual(out, { status: 'error', error: 'x', host: 'h', services: { a: { label: 'A', port: 1, healthy: true } } });
  assert.ok(stack.services.a.stop && stack.leftover, 'no toca el original');
  assert.equal(publicStack(null), null);
});

/**
 * Stands for another board's server on the port this start picked: it answers
 * only once our own service has ended, so the outcome does not hang on timing.
 */
async function squatAfterExit(t, name) {
  const { createServer } = await import('node:http');
  assert.ok(await until(() => t.stack?.services?.[name]?.port), 'a port was picked');
  const srv = createServer((q, r) => { r.statusCode = t.stack?.services?.[name]?.exited ? 200 : 503; r.end('foreign'); });
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(t.stack.services[name].port, '127.0.0.1', resolve); });
  return () => new Promise((resolve) => { srv.closeAllConnections(); srv.close(resolve); });
}
const only = (command, over = {}) => ({ portRange: PORTS, healthTimeoutMinutes: 1, services: { app: { label: 'App', command, ...over } } });

test('a service that died is not healthy because another process answers on its port', async () => {
  const t = taskIn(worktree('wt-squat'));
  await withStack(only('node -e "setTimeout(()=>process.exit(1),500)"'), async () => {
    startStack(t.issue);
    const release = await squatAfterExit(t, 'app');
    try {
      assert.ok(await until(() => t.stack.status !== 'starting'), 'the start ended');
      assert.equal(t.stack.status, 'error');
      assert.match(t.stack.error, /App exited \(code 1\) while the stack was starting/);
    } finally { await release(); }
  });
});

test('a launcher with a stopCommand that exits 0 is not a death: the start goes on', async () => {
  const t = taskIn(worktree('wt-launcher'));
  await withStack(only('node -e "setTimeout(()=>process.exit(0),500)"', { stopCommand: 'node -e "0"' }), async () => {
    startStack(t.issue);
    const release = await squatAfterExit(t, 'app');
    try {
      assert.ok(await until(() => t.stack.status !== 'starting'), 'the start ended');
      assert.equal(t.stack.status, 'running', t.stack.error ?? '');
      await stopStack(t.issue);
    } finally { await release(); }
  });
});

/** Starts a stack whose launcher exits after `ms`, with a server standing in for what it left behind. */
async function runningLauncher(t, code, ms) {
  const { createServer } = await import('node:http');
  startStack(t.issue);
  assert.ok(await until(() => t.stack?.services?.app?.port), 'a port was picked');
  const srv = createServer((q, r) => { r.statusCode = 200; r.end('up'); });
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(t.stack.services.app.port, '127.0.0.1', resolve); });
  assert.ok(await until(() => t.stack.status === 'running'), 'the stack came up');
  assert.ok(!t.stack.services.app.exited, 'the launcher was still alive when the stack came up');
  const close = () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); });
  return close;
}
const launcher = (code) => only(`node -e "setTimeout(()=>process.exit(${code}),1500)"`, { stopCommand: 'node -e "0"' });

test('a launcher with a stopCommand that exits 0 after the stack is running leaves it running', async () => {
  const t = taskIn(worktree('wt-launcher-late'));
  await withStack(launcher(0), async () => {
    const close = await runningLauncher(t, 0);
    try {
      assert.ok(await until(() => t.stack.services.app.exited), 'the launcher exited');
      assert.equal(t.stack.status, 'running', t.stack.error ?? '');
      assert.equal(t.stack.services.app.exitCode, 0);
      await stopStack(t.issue);
    } finally { await close(); }
  });
});

test('after a clean launcher exit the health check still decides: nothing answering is an error', async () => {
  const t = taskIn(worktree('wt-launcher-gone'));
  await withStack(launcher(0), async () => {
    const close = await runningLauncher(t, 0);
    try {
      assert.ok(await until(() => t.stack.services.app.exited), 'the launcher exited');
      assert.equal(t.stack.status, 'running');
      await close();
      assert.equal(await refreshStackHealth(t), false);
      assert.equal(t.stack.status, 'error');
      assert.match(t.stack.error, /the task servers stopped responding/);
    } finally { await close().catch(() => {}); await stopStack(t.issue).catch(() => {}); }
  });
});

test('a launcher with a stopCommand that exits non-zero while running is still an error', async () => {
  const t = taskIn(worktree('wt-launcher-crash'));
  await withStack(launcher(1), async () => {
    const close = await runningLauncher(t, 1);
    try {
      assert.ok(await until(() => t.stack.status === 'error'), 'the crash was noticed');
      assert.match(t.stack.error, /App stopped \(code 1\)/);
    } finally { await close(); await stopStack(t.issue).catch(() => {}); }
  });
});

test('exiting 0 without a stopCommand is a death like any other', async () => {
  const t = taskIn(worktree('wt-exit0'));
  await withStack(only('node -e "setTimeout(()=>process.exit(0),500)"'), async () => {
    startStack(t.issue);
    const release = await squatAfterExit(t, 'app');
    try {
      assert.ok(await until(() => t.stack.status !== 'starting'), 'the start ended');
      assert.equal(t.stack.status, 'error');
      assert.match(t.stack.error, /App exited \(code 0\)/);
    } finally { await release(); }
  });
});

test('a late exit from a replaced stack leaves the new one alone', async () => {
  const wt = worktree('wt-late-exit');
  const t = taskIn(wt);
  await withStack(only('node srv.cjs app {port}'), async () => {
    await ensureStackRunning(t.issue, { timeoutMs: START_MS });
    const old = await rec(wt, 'app');
    // What a newer start leaves behind: other records under the same names.
    t.stack = { ...t.stack, services: { app: { ...t.stack.services.app } } };
    assert.equal(await closed(old.port), false, 'the old server still listens, so the pid it wrote is still its own');
    process.kill(old.pid); // flaky-ok: its server has just answered on its port
    assert.ok(await until(() => t.log.some((l) => /\[app\] process exited/.test(l.line))), 'the old exit arrived');
    assert.equal(t.stack.status, 'running');
    assert.equal(t.stack.services.app.exited, undefined);
    await stopStack(t.issue);
  });
});

test('{port:<service>} hands one service the port of the other, whichever starts first, in two tasks at once', async () => {
  const stack = {
    healthTimeoutMinutes: 1, portRange: PORTS,
    services: {
      web: { label: 'Web', command: 'node srv.cjs web {port} {port:api}', env: { SEEN_PORT: 'http://127.0.0.1:{port:api}/api' } },
      api: { label: 'Api', command: 'node srv.cjs api', portEnv: 'MOCK_PORT', env: { SEEN_PORT: '{port:web}' } },
    },
  };
  const wts = [worktree('wt-pair-1'), worktree('wt-pair-2')];
  const pair = wts.map(taskIn);
  await withStack(stack, async () => {
    await Promise.all(pair.map((t) => ensureStackRunning(t.issue, { timeoutMs: START_MS })));
    const ports = pair.flatMap((t) => Object.values(t.stack.services).map((s) => s.port));
    assert.equal(new Set(ports).size, 4, 'no two services share a port');
    for (const [i, t] of pair.entries()) {
      const { web, api } = t.stack.services;
      const seen = await rec(wts[i], 'web');
      assert.deepEqual(seen.argv, [String(web.port), String(api.port)]);
      assert.equal(seen.seen, `http://127.0.0.1:${api.port}/api`);
      assert.equal((await rec(wts[i], 'api')).seen, String(web.port));
    }
    for (const t of pair) await stopStack(t.issue);
    for (const port of ports) assert.ok(await until(() => closed(port)), `${port} is free after the stop`);
  });
});

test('a port taken for a service that never started is given back', async () => {
  const t = taskIn(worktree('wt-pair-fail'));
  // Only two ports, out of every other test's range: a leaked one leaves none for the next start.
  const from = 29200 + (process.pid % 40) * 2;
  await withStack({
    portRange: { from, to: from + 1 },
    services: { web: { label: 'Web', binName: 'nope', env: { SEEN_PORT: '{port:api}' } }, api: { label: 'Api', command: 'x' } },
  }, async () => {
    for (let round = 0; round < 2; round++) {
      startStack(t.issue);
      assert.ok(await until(() => t.stack.status === 'error'));
      assert.match(t.stack.error, /not found after building/);
      await stopStack(t.issue);
    }
  });
});

test('healthAny: a 404 is an answer, a 500 is not; without it only a success counts', async () => {
  const wt = worktree('wt-health-any');
  writeFileSync(path.join(wt, 'code.cjs'), "const c = Number(process.argv[3]); require('http').createServer((q, r) => { r.statusCode = c; r.end(); }).listen(process.argv[2], '127.0.0.1');");
  for (const [code, healthAny, healthy] of [[404, true, true], [500, true, false], [404, undefined, false]]) {
    const t = taskIn(wt);
    await withStack({ healthTimeoutMinutes: healthy ? 1 : 0.03, portRange: PORTS, services: { app: { label: 'App', command: `node code.cjs {port} ${code}`, healthAny } } }, async () => {
      startStack(t.issue);
      assert.ok(await until(() => t.stack.status !== 'starting', 60_000), 'the start ended');
      assert.equal(t.stack.services.app.healthy, healthy, `${code} ${healthAny}`);
      await stopStack(t.issue);
    });
  }
});

test('installFolders: a lockfile that changes in one of them installs again', async () => {
  const wt = worktree('wt-install-folders');
  const t = taskIn(wt);
  const stack = { ...base(), installFolders: ['svc'] };
  const count = () => readFileSync(path.join(wt, 'app', 'installs.txt'), 'utf8').length;
  const cycle = async () => { await ensureStackRunning(t.issue, { timeoutMs: START_MS }); collect(wt); await stopStack(t.issue); };
  writeFileSync(path.join(wt, 'app', 'svc', 'yarn.lock'), '1');
  await withStack(stack, async () => {
    await cycle();
    await cycle();
    assert.equal(count(), 1);
    writeFileSync(path.join(wt, 'app', 'svc', 'yarn.lock'), '2');
    await cycle();
    assert.equal(count(), 2);
  });
});

test('the validation covers what a front end and its backend declare', () => {
  const services = { web: { command: 'x {port:api}' }, api: { command: 'y', healthAny: true } };
  assert.equal(stackProblem({ services, installFolders: ['a', 'b/c'] }), null);
  assert.match(stackProblem({ services: { web: services.web } }), /\{port:api\}/);
  assert.match(stackProblem({ services: { web: { command: 'x', env: { A: '{port:nope}' } } } }), /nope/);
  assert.match(stackProblem({ services: { web: { command: 'x', healthAny: 'yes' } } }), /healthAny/);
  assert.match(stackProblem({ services, installFolders: ['../x'] }), /installFolders/);
  assert.match(stackProblem({ services, installFolders: 'x' }), /installFolders/);
  assert.match(stackProblem({ services, requireHealthy: 1 }), /requireHealthy/);
});

/** Starts a server outside this board's handles, as a crash leaves it. */
async function orphan(wt, port) {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [path.join(wt, 'srv.cjs'), 'orphan', String(port)], { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
  note(child.pid);
  await rec(wt, 'orphan');
  return { pid: child.pid, startedAt: await localMachine().daemon.startedAt(child.pid) };
}

test('Stop ends a server a board crash left behind, and never a process that only shares its pid', async () => {
  const wt = worktree('wt-orphan');
  const t = taskIn(wt);
  const process_ = await orphan(wt, PORTS.to);
  const crashed = (process) => ({ status: 'error', error: 'The board restarted', lost: true, services: { app: { label: 'App', port: PORTS.to, healthy: false, process } } });
  await withStack(only('node srv.cjs app {port}'), async () => {
    t.stack = crashed({ ...process_, startedAt: 'another time' });
    await stopStack(t.issue);
    assert.equal(alive(process_.pid), true, 'not the process the board started: left alone');
    t.stack = crashed(process_);
    assert.equal(publicStack(t.stack).services.app.process, undefined);
    await stopStack(t.issue);
    assert.ok(await until(() => !alive(process_.pid)), 'the orphan is gone');
  });
});

test('a started service keeps which process it is', async () => {
  const t = taskIn(worktree('wt-process'));
  await withStack(only('node srv.cjs app {port}'), async () => {
    await ensureStackRunning(t.issue, { timeoutMs: START_MS });
    assert.ok(await until(() => t.stack.services.app.process), 'recorded');
    const { process: p } = t.stack.services.app;
    assert.equal(await localMachine().daemon.startedAt(p.pid), p.startedAt);
    assert.ok(t.stack.services.app.seconds >= 0, 'and how long it took to answer');
    await stopStack(t.issue);
  });
});

test('requireHealthy: a server that never listens or only answers 500 is a failed start, and is stopped', async () => {
  const wt = worktree('wt-required');
  writeFileSync(path.join(wt, 'bad.cjs'), "const [, , port, mode] = process.argv; require('fs').writeFileSync('rec-bad.json', JSON.stringify({ pid: process.pid })); if (mode === 'mute') setInterval(() => {}, 1000); else require('http').createServer((q, r) => { r.statusCode = 500; r.end(); }).listen(port, '127.0.0.1');");
  for (const mode of ['mute', '500']) {
    const t = taskIn(wt);
    const stack = { requireHealthy: true, healthTimeoutMinutes: 0.1, portRange: PORTS, services: { api: { label: 'Api', command: `node bad.cjs {port} ${mode}`, healthAny: true } } };
    await withStack(stack, async () => {
      await assert.rejects(ensureStackRunning(t.issue, { timeoutMs: START_MS }), /no good answer from Api/);
      assert.equal(t.stack.status, 'error', mode);
      const { pid } = await rec(wt, 'bad');
      assert.ok(await until(() => !alive(pid)), 'it is not left running');
      await stopStack(t.issue);
    });
  }
});

test('a lost stack with healthAny is taken back only from the process the board started', async () => {
  const wt = worktree('wt-foreign');
  const t = taskIn(wt);
  const process_ = await orphan(wt, PORTS.to);
  const lost = (process) => ({ status: 'error', error: 'The board restarted', lost: true, services: { app: { label: 'App', port: PORTS.to, url: `http://127.0.0.1:${PORTS.to}`, healthy: false, process } } });
  await withStack(only('x', { healthAny: true }), async () => {
    for (const process of [undefined, { ...process_, startedAt: 'another time' }]) {
      t.stack = lost(process);
      assert.equal(await refreshStackHealth(t), false, 'somebody else answers on that port');
      assert.equal(t.stack.status, 'error');
    }
    t.stack = lost(process_);
    assert.equal(await refreshStackHealth(t), true);
    assert.equal(t.stack.status, 'running');
    await stopStack(t.issue);
    assert.ok(await until(() => !alive(process_.pid)));
  });
});

test('fixedPort: the service gets that port, and a second start is refused naming who has it', async () => {
  const [a, b] = [taskIn(worktree('wt-fixed-a')), taskIn(worktree('wt-fixed-b'))];
  const port = PORTS.to - 1;
  const stack = only('node srv.cjs app {port}', { fixedPort: port, usesPorts: [PORTS.to - 2] });
  await withStack(stack, async () => {
    await ensureStackRunning(a.issue, { timeoutMs: START_MS });
    assert.equal((await rec(a.worktreePath, 'app')).port, port);
    assert.deepEqual(a.stack.services.app.usesPorts, [PORTS.to - 2]);
    await assert.rejects(ensureStackRunning(b.issue, { timeoutMs: START_MS }), new RegExp(`port ${port} is taken by task`));
    assert.equal(b.stack.errorCode, 'port_busy');
    assert.deepEqual(b.stack.errorInfo, { port, who: { kind: 'task', key: `hfs#${a.issue}`, issue: a.issue, title: a.title } });
    assert.equal(a.stack.status, 'running', 'the refused start touches nothing of the other');
    await stopStack(a.issue);
    await ensureStackRunning(b.issue, { timeoutMs: START_MS });
    await rec(b.worktreePath, 'app');
    await stopStack(b.issue);
  });
});

test('fixedPort: another program on it, or on a port the service also uses, is a refusal too', async () => {
  const t = taskIn(worktree('wt-fixed-other'));
  const srv = net.createServer().listen(PORTS.to, '127.0.0.1');
  await new Promise((resolve) => { srv.once('listening', resolve); });
  stackHooks.portRetryMs = 10;
  try {
    for (const spec of [{ fixedPort: PORTS.to }, { usesPorts: [PORTS.to] }]) {
      await withStack(only('node srv.cjs app {port}', spec), () => assert.rejects(ensureStackRunning(t.issue, { timeoutMs: START_MS }), /another program/));
      assert.deepEqual(t.stack.errorInfo, { port: PORTS.to, who: null });
      t.stack = null;
    }
    assert.ok(!existsSync(path.join(t.worktreePath, 'rec-app.json')), 'nothing was started');
  } finally { srv.close(); }
});

test('oneAtATime: refused while another task of the project runs, whatever the port', async () => {
  const [a, b] = [taskIn(worktree('wt-alone-a')), taskIn(worktree('wt-alone-b'))];
  await withStack({ ...only('node srv.cjs app {port}'), oneAtATime: true }, async () => {
    await ensureStackRunning(a.issue, { timeoutMs: START_MS });
    await rec(a.worktreePath, 'app');
    await assert.rejects(ensureStackRunning(b.issue, { timeoutMs: START_MS }), /once at a time/);
    assert.equal(b.stack.errorCode, 'one_at_a_time');
    assert.equal(b.stack.errorInfo.who.issue, a.issue);
    await stopStack(a.issue);
    await ensureStackRunning(b.issue, { timeoutMs: START_MS });
    await rec(b.worktreePath, 'app');
    await stopStack(b.issue);
  });
});

/** What tells the board's projects apart in a compose name. */
const HFS = createHash('sha256').update('hfs').digest('hex').slice(0, 6);

test('{value:NAME} reaches the process and the stop, and nothing the board keeps', async () => {
  const { saveValues, valuesFile } = await import('../src/recipevalues.js');
  const t = taskIn(worktree('wt-values'));
  assert.ok(valuesFile('hfs').startsWith(DIR), 'never the real folder');
  const stack = only('node -e "console.log(process.env.SECRET)" && node srv.cjs app {port}', { env: { SECRET: '{value:MY_SECRET}', SEEN_PORT: '{value:MY_SECRET}' }, stopCommand: 'node stop.cjs {task} ok' });
  await withStack(stack, async () => {
    assert.throws(() => startStack(t.issue), (e) => e.code === 'values_missing' && e.status === 409 && e.names[0] === 'MY_SECRET');
    assert.equal(t.stack, null);
    saveValues('hfs', { values: { MY_SECRET: 'swordfish-4711' } });
    await ensureStackRunning(t.issue, { timeoutMs: START_MS });
    assert.equal((await rec(t.worktreePath, 'app')).seen, 'swordfish-4711');
    assert.equal(t.stack.services.app.stop.env.SECRET, '{value:MY_SECRET}');
    saveValues('hfs', { values: { MY_SECRET: '' } });   // gone meanwhile: the stop runs all the same
    await stopStack(t.issue);
    assert.equal(stopLog(t.worktreePath, `hfs-wt-values-${HFS}`)[0].seen, 'unset');
    assert.doesNotMatch(JSON.stringify(store.get(t.issue)), /swordfish/);
  });
});

/** Docker as the board asks it: every question is answered by `answer(args)`, a text. */
async function withDocker(answer, fn) {
  const { dockerHooks } = await import('../src/taskdocker.js');
  const real = dockerHooks.exec;
  dockerHooks.exec = async (_m, args) => ({ ok: true, code: 0, stderr: '', stdout: '', ...await answer(args) });
  try { return await fn(); } finally { dockerHooks.exec = real; }
}

/**
 * A docker of its own on the PATH: it resolves any file to an empty project, and
 * its `up` serves the page at once, as a container does, then goes on with its
 * migrations for FAKE_MS and ends with FAKE_CODE.
 */
async function withFakeDocker(fn) {
  const bin = path.join(DIR, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'fake.cjs'), `const args = process.argv.slice(2);
if (args.includes('config')) { console.log(JSON.stringify({ name: args[2], services: { web: { image: 'x' } } })); return; }
if (args.includes('down')) { require('fs').appendFileSync('down.log', String(process.env.SEEN_PORT) + ' ' + args[2] + '\\n'); return; }
require('child_process').spawn(process.execPath, ['srv.cjs', 'app', process.env.PORT], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
const wait = setInterval(() => {
  if (!require('fs').existsSync('rec-app.json')) return;
  clearInterval(wait);
  setTimeout(() => { console.log('migrations over'); process.exit(Number(process.env.FAKE_CODE)); }, Number(process.env.FAKE_MS));
}, 50);`);
  writeFileSync(path.join(bin, 'docker.cmd'), '@node "%~dp0fake.cjs" %*\r\n');
  writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexec node "$(dirname "$0")/fake.cjs" "$@"\n', { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  try { return await fn(); } finally { process.env.PATH = before; }
}
/** A recipe with docker, over {@link withFakeDocker}. */
const composed = ({ code = 0, ms = 300, ...more } = {}) => only('docker compose -p {task} -f compose.yaml up -d', { portEnv: 'PORT', env: { FAKE_CODE: String(code), FAKE_MS: String(ms) }, stopCommand: 'docker compose -p {task} -f compose.yaml down', ...more });
/** A worktree with a compose file. */
const composeTree = (label) => { const wt = worktree(label); writeFileSync(path.join(wt, 'compose.yaml'), 'services: {}\n'); return wt; };

test('a command gets none of the board own keys, with docker compose or without, nor does its stop', async () => {
  process.env.SEEN_PORT = 'the-owner-key';
  try {
    await withFakeDocker(() => withDocker(() => ({}), async () => {
      const t = taskIn(composeTree('wt-bare'));
      await withStack(composed(), async () => {
        await ensureStackRunning(t.issue, { timeoutMs: START_MS });
        const { seen, pid } = await rec(t.worktreePath, 'app');
        assert.equal(seen, undefined);
        t.stack = JSON.parse(JSON.stringify(t.stack));   // as after a restart
        await stopStack(t.issue);
        assert.equal(readFileSync(path.join(t.worktreePath, 'down.log'), 'utf8'), `undefined hfs-wt-bare-${HFS}\n`);
        endOurs(pid);
      });
    }));
    const t = taskIn(worktree('wt-not-bare'));
    await withStack(only('node srv.cjs app {port}', { stopCommand: 'node stop.cjs bare ok' }), async () => {
      await ensureStackRunning(t.issue, { timeoutMs: START_MS });
      assert.equal((await rec(t.worktreePath, 'app')).seen, undefined);
      await stopStack(t.issue);
      assert.equal(stopLog(t.worktreePath, 'bare').at(-1).seen, undefined);
    });
  } finally { delete process.env.SEEN_PORT; }
});

test('a line with docker that cannot be read is refused, and a values file that cannot be read stops only who uses it', async () => {
  const { valuesFile } = await import('../src/recipevalues.js');
  const t = taskIn(composeTree('wt-unread'));
  await withDocker(() => ({}), () => withStack(composed({ command: '@cd app && docker compose -p {task} -f compose.yaml up -d' }), () => assert.rejects(ensureStackRunning(t.issue, { timeoutMs: START_MS }), /nothing was started/)));
  assert.equal(t.stack.errorCode, 'compose_command');
  t.stack = null;
  const file = valuesFile('hfs');
  assert.ok(file.startsWith(DIR), 'never the real folder');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'broken');
  try {
    await withStack(only('node srv.cjs app {port}', { env: { A: '{value:A}' } }), () => assert.throws(() => startStack(t.issue), /not a JSON object of values/));
    await withStack(only('node srv.cjs app {port}'), async () => { await ensureStackRunning(t.issue, { timeoutMs: START_MS }); await rec(t.worktreePath, 'app'); await stopStack(t.issue); });
  } finally { rmSync(file); }
});

test('containers of that compose name made from another folder: the start is refused, nothing is run', async () => {
  const { dockerHooks } = await import('../src/taskdocker.js');
  const real = dockerHooks.exec;
  const t = taskIn(worktree('wt-taken'));
  dockerHooks.exec = async (_m, args) => ({ ok: true, code: 0, stderr: '', stdout: args.includes(`label=com.docker.compose.project=hfs-wt-taken-${HFS}`) ? `${t.worktreePath}\n${path.join(DIR, 'other')}\n` : '' });
  try {
    await withStack(composed(), () => assert.rejects(ensureStackRunning(t.issue, { timeoutMs: START_MS }), new RegExp(`already has containers called hfs-wt-taken-${HFS}`)));
    assert.equal(t.stack.errorCode, 'compose_taken');
    assert.ok(!existsSync(path.join(t.worktreePath, 'rec-app.json')));
  } finally { dockerHooks.exec = real; }
});

test('docker does not answer: a compose start is refused, nothing is run', async () => {
  const t = taskIn(worktree('wt-silent'));
  await withStack(composed(), async () => {
    for (const [code, said] of [[1, 'docker_stopped'], [-1, 'docker_missing']]) {
      await withDocker(() => ({ ok: false, code }), () => assert.rejects(ensureStackRunning(t.issue, { timeoutMs: START_MS }), /docker does not answer/));
      assert.equal(t.stack.errorCode, said);
      assert.ok(!existsSync(path.join(t.worktreePath, 'rec-app.json')));
    }
  });
});

test('a compose file that reaches out is refused right before the start, with nothing to stop', async (ctx) => {
  try { execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' }); } catch { ctx.skip('there is no docker compose here'); return; }
  const t = taskIn(worktree('wt-reaches'));
  writeFileSync(path.join(t.worktreePath, 'compose.yaml'), 'services: {web: {image: lmtest-no-such-image, volumes: ["${LM_WHERE:-.}:/x"]}}\n');
  const stack = only('docker compose -p {task} -f compose.yaml up -d --no-build', { env: { LM_WHERE: '..' }, stopCommand: 'node stop.cjs app ok' });
  await withDocker(() => ({}), () => withStack(stack, () => assert.rejects(ensureStackRunning(t.issue, { timeoutMs: START_MS }), /mounts something outside/)));
  assert.deepEqual([t.stack.errorCode, t.stack.errorInfo], ['compose_outside', { file: 'compose.yaml' }]);
  assert.deepEqual(stopLog(t.worktreePath, 'app'), []);
});

test('a launcher is started when its whole command ended well and its containers are done', async () => {
  const askedEvery = stackHooks.containersMs;
  const box = (name, State, policy = 'no') => ({ Id: name, Config: { Labels: { 'com.docker.compose.service': name } }, HostConfig: { RestartPolicy: { Name: policy } }, State });
  const running = { Status: 'running', ExitCode: 0 };
  let boxes = [];
  const answer = (args) => ({ stdout: args[0] === 'ps' ? (args.includes('-aq') ? boxes.map((b) => b.Id).join('\n') : '') : args[0] === 'logs' ? 'relation "users" does not exist' : JSON.stringify(boxes) });
  /** Starts it and answers how it ended and the steps it said. */
  const go = async (label, code) => {
    const t = taskIn(composeTree(label));
    const died = await withStack({ ...composed({ code, ms: 2500 }), requireHealthy: true }, () => ensureStackRunning(t.issue, { timeoutMs: START_MS }).then(() => null, (e) => e.message));
    const steps = t.log.map((l) => /^App: (.*(?:running|waiting for).*)$/.exec(l.line)?.[1]).filter(Boolean);
    assert.ok(existsSync(path.join(t.worktreePath, 'rec-app.json')), `its page never opened: ${died}`);
    const { pid } = await rec(t.worktreePath, 'app');
    await stopStack(t.issue);   // its port goes back: this file has ten
    endOurs(pid);
    return { t, died, steps };
  };
  stackHooks.containersMs = 0;
  try {
    await withFakeDocker(() => withDocker(answer, async () => {
      const slow = await go('wt-launch-bad', 7);
      assert.match(slow.died, /exited \(code 7\)/, 'the page answered all along');

      let asked = 0;
      boxes = [box('web', running, 'always'), box('migrate', running), box('db', { ...running, Health: { Status: 'starting' } })];
      const done = withDocker((args) => {
        if (args[0] === 'inspect' && (asked += 1) === 3) boxes = [box('web', running, 'always'), box('migrate', { Status: 'exited', ExitCode: 0 }), box('db', { ...running, Health: { Status: 'healthy' } })];
        return answer(args);
      }, () => go('wt-launch-good', 0));
      const { died, steps } = await done;
      assert.equal(died, null);
      assert.deepEqual(steps, ['its command is still running', 'waiting for db, migrate', 'waiting for its page']);

      for (const [label, state, why] of [['wt-launch-seed', { Status: 'exited', ExitCode: 1 }, /container seed ended with code 1: relation "users"/], ['wt-launch-sick', { ...running, Health: { Status: 'unhealthy' } }, /container seed is running, but its own health check fails/]]) {
        boxes = [box('web', running, 'always'), box('seed', state)];
        assert.match((await go(label, 0)).died, why);
      }
    }));
  } finally { stackHooks.containersMs = askedEvery; }
});

test('stackProblem: fixed ports and values', () => {
  const p = (spec, over = {}) => stackProblem({ services: { a: { command: 'x', ...spec } }, ...over });
  assert.equal(p({ fixedPort: 3000, usesPorts: [5432], env: { A: '{value:A_1}' } }), null);
  assert.match(p({ fixedPort: '3000' }), /fixedPort/);
  assert.match(p({ usesPorts: [70000] }), /usesPorts/);
  assert.match(p({ fixedPort: 3000, usesPorts: [3000] }), /dos veces/);
  assert.match(p({ command: 'x {value:A}' }), /dentro de env/);
  assert.match(p({}, { buildCommand: 'x {value:A}' }), /dentro de env/);
  assert.match(p({ env: { A: '{value:no-good}' } }), /no nombra/);
});
