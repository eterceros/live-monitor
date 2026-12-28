// Upgrading from the board: starting the installers, stale locks, old runners, and the
// wait for the `.done` file against a box that blinks.
// Set-up and helpers: `upgrade-board-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ROOT, fwd, sleep, git, write, head, commitIn, FAKE_DIR, FAKE_HOME, SHELL_SKIP, calls, fakeClaude,
  flag, machines, upgrade, CURRENT, LATEST, CLI_LATEST, registryState, exits, repos, box,
  settleBox, waitFor, call, noJob, jobWith, scriptDone,
} from './upgrade-board-world.mjs';

test('installPathCli: ejecuta claude install, informa del fallo y corta el que se cuelga', async () => {
  const fake = (body) => ({ command: [process.execPath, '-e', body], home: ROOT });
  assert.equal((await upgrade.installPathCli('2.1.9', '2.1.1', fake(''))).ok, true);
  const failed = await upgrade.installPathCli('2.1.9', '2.1.1', fake('console.log("boom"); process.exit(3)'));
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /exited 3: boom/);
  const leftover = path.join(ROOT, '.local', 'share', 'claude', 'versions', '2.1.9');
  write(ROOT, path.join('.local', 'share', 'claude', 'versions', '2.1.9'), '');
  const hung = await upgrade.installPathCli('2.1.9', '2.1.1', { ...fake('setInterval(() => {}, 1000)'), timeoutMs: 500 });
  assert.equal(hung.timedOut, true);
  assert.match(hung.detail, /removed the 0-byte/);
  assert.equal(existsSync(leftover), false);
});

test('el lanzamiento de upgrade.ps1 valida lo que interpola y limpia el entorno', () => {
  const cmd = upgrade.upgradeScriptCommand({ root: "C:\\src\\it's", boardPid: 5678, jobId: 'u-abc123', pidFile: 'C:\\d\\u-abc123.pid' });
  assert.match(cmd, /-File','"C:\\src\\it''s\\upgrade\.ps1"','-BoardPid',5678,'-JobId','u-abc123'/);
  const spaced = upgrade.upgradeScriptCommand({ root: 'C:\\Program Files\\hfs monitor', boardPid: 5678, jobId: 'u-abc123', pidFile: 'p' });
  assert.match(spaced, /'"C:\\Program Files\\hfs monitor\\upgrade\.ps1"'/, 'una raíz con espacios va entre comillas dobles');
  assert.match(cmd, /WriteAllText\('C:\\d\\u-abc123\.pid', \[string\]\$p\.Id\)/);
  assert.throws(() => upgrade.upgradeScriptCommand({ root: 'C:\\x', boardPid: 1, jobId: "u-1'; rm", pidFile: 'p' }), /invalid update id/);
  assert.throws(() => upgrade.upgradeScriptCommand({ root: 'C:\\x', boardPid: '1; x', jobId: 'u-1', pidFile: 'p' }), /invalid boardPid/);
  const env = upgrade.scriptEnv({
    PATH: 'x', npm_config_prefix: 'y', INIT_CWD: 'z', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: 'keep', HOME: 'h',
  });
  assert.deepEqual(env, { PATH: 'x', CLAUDE_CONFIG_DIR: 'keep', HOME: 'h' });
});

test('un runner viejo sin monitorDir: /proc del padre, y si no, systemd', async () => {
  const exists = new Set(['/home/e/hfs-monitor/server/runner.js', '/opt/mon/server/runner.js']);
  const fake = (answers) => ({
    path: path.posix,
    fs: { exists: async (p) => exists.has(p) },
  });
  const shell = (answers) => async (cmd) => {
    const hit = Object.entries(answers).find(([k]) => cmd.includes(k));
    return hit ? { ok: true, stdout: `${hit[1]}\n` } : { ok: false, stdout: '' };
  };
  const m = fake();
  assert.equal(await upgrade.locateMonitorDir(m, { monitorDir: '/opt/mon' }, shell({})), '/opt/mon');
  assert.equal(await upgrade.locateMonitorDir(m, { monitorDir: '/x/y' }, shell({ WorkingDirectory: '/opt/mon/server' })), '/opt/mon', 'sin server/runner.js no se cree');
  assert.equal(await upgrade.locateMonitorDir(m, { monitorDir: 'opt/mon' }, shell({})), null, 'una ruta relativa tampoco');
  assert.equal(await upgrade.locateMonitorDir(m, {}, shell({ '/proc/$PPID/cwd': '/home/e/hfs-monitor' })), '/home/e/hfs-monitor');
  assert.equal(await upgrade.locateMonitorDir(m, { monitorDir: null }, shell({ '/proc/$PPID/cwd': '.', WorkingDirectory: '/opt/mon/server' })), '/opt/mon');
  assert.equal(await upgrade.locateMonitorDir(m, {}, shell({ '/proc/$PPID/cwd': '/tmp', WorkingDirectory: '/nada/server' })), null);
});

test('si PowerShell no lanza el script, laptop_launch queda fallido y el tablero sigue arriba', async () => {
  await noJob();
  const saved = upgrade.upgradeHooks.spawnScript;
  const exitsBefore = exits.length;
  upgrade.upgradeHooks.spawnScript = async () => { throw new Error('powershell no está'); };
  try {
    const r = await call('POST', '/api/upgrade', { target: LATEST, onlyLaptop: true });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    await upgrade.upgradeRun();
    const job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'failed');
    assert.equal(job.failedStep, 'laptop_launch');
    assert.deepEqual(job.steps.at(-1), { ...job.steps.at(-1), name: 'laptop_launch', state: 'failed', detail: 'powershell no está' });
    assert.equal(job.scriptPid, null);
    assert.equal(JSON.parse(readFileSync(upgrade.jobFile(), 'utf8')).steps.at(-1).state, 'failed', 'y así queda escrito');
    await sleep(50);
    assert.equal(exits.length, exitsBefore, 'el tablero no sale');
    assert.equal(upgrade.upgradeHoldsNewWork(), false, 'y la puerta se abre');
  } finally {
    upgrade.upgradeHooks.spawnScript = saved;
  }
});

test('un lock rancio no bloquea el tablero: pid muerto → failed, y un scriptPid vivo sin lock solo tiene gracia', async () => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(upgrade.lockFile(), JSON.stringify({ pid: dead, startedAt: new Date().toISOString() }));
  try {
    let job = await jobWith('laptop', { scriptPid: dead, step: 'laptop_install' });
    assert.equal(job.state, 'failed', 'lock con pid muerto y script muerto');
    assert.equal(upgrade.upgradeRunning(), false);

    // After a reboot the old scriptPid may be someone else's: believed only for a while.
    job = await jobWith('laptop', { scriptPid: process.pid, step: 'laptop_install' });
    assert.equal(job.state, 'laptop', 'dentro de la gracia se espera');
    await waitFor(() => upgrade.getUpgradeJob()?.state === 'failed', 'pasada la gracia, failed');
    assert.equal(upgrade.upgradeRunning(), false);

    // Dead, and no file to read: a few looks, then failed.
    job = await jobWith('laptop', { scriptPid: dead, step: 'laptop_install' });
    assert.equal(job.state, 'failed');
  } finally {
    rmSync(upgrade.lockFile(), { force: true });
    await noJob();
  }
});

test('antes de escribir failed se relee el archivo: un done del script no se pisa', async () => {
  const saved = upgrade.upgradeHooks.isAlive;
  const sentinel = 999_999;
  let wroteDone = false;
  upgrade.upgradeHooks.isAlive = (pid) => {
    // The script finishes right between the board's first read and its write.
    if (pid === sentinel && !wroteDone) {
      wroteDone = true;
      const onDisk = JSON.parse(readFileSync(upgrade.jobFile(), 'utf8'));
      writeFileSync(upgrade.jobFile(), JSON.stringify({ ...onDisk, state: 'done', step: 'laptop_start', endedAt: new Date().toISOString() }));
    }
    return false;
  };
  try {
    const job = await jobWith('laptop', { scriptPid: sentinel, step: 'laptop_start' });
    assert.equal(wroteDone, true);
    assert.equal(job.id, upgrade.getUpgradeJob().id);
    assert.equal(upgrade.getUpgradeJob().state, 'done', 'el resultado del script gana');
    assert.equal(JSON.parse(readFileSync(upgrade.jobFile(), 'utf8')).state, 'done', 'y en disco sigue done');
  } finally {
    upgrade.upgradeHooks.isAlive = saved;
    await noJob();
  }
});

test('mientras corre, la guarda no se salta con mayúsculas y los Stop siguen permitidos', async () => {
  await noJob();
  writeFileSync(upgrade.lockFile(), JSON.stringify({ pid: process.pid }));
  try {
    await jobWith('laptop', { scriptPid: process.pid, step: 'laptop_install' });
    for (const route of ['/API/projects/hfs/tasks/1/retry', '/api/Projects/HFS/Tasks/1/RETRY', '/Api/projects/hfs/tasks/1/retry/']) {
      const r = await call('POST', route);
      assert.equal(r.status, 409, `${route} sigue guardada`);
    }
    for (const route of [
      '/api/projects/hfs/tasks/1/chat/stop',
      '/api/projects/app-b/tasks/1/chat/stop',
      '/api/projects/hfs/tasks/1/chats/c-2/plan/stop',
      '/api/projects/hfs/tasks/1/chats/c-2/background/b7/stop',
      '/api/projects/hfs/tasks/1/stack/stop',
      '/API/projects/HFS/tasks/1/chat/STOP',
      '/api/projects/hfs/project-chats/local/chat/stop',
      '/api/projects/hfs/project-chats/runner-1/chats/c-2/plan/stop',
      '/api/projects/hfs/project-chats/local/chats/c-2/background/b7/stop',
    ]) {
      const r = await call('POST', route, {});
      assert.equal(r.status, 200, `${route} se permite`);
    }
    // Only the project chat's Stops are exempt; everything else of it stays guarded.
    for (const route of [
      '/api/projects/hfs/project-chats/local/chats',
      '/api/projects/hfs/project-chats/local/attachments',
      '/api/projects/hfs/project-chats/local/model',
      '/api/projects/hfs/project-chats/local/chat/stop/extra',
      '/api/projects/hfs/project-chats/local/chats/c-2/rename',
      '/api/projects/hfs/project-chats/local/chat/stopx',
    ]) {
      const r = await call('POST', route, {});
      assert.equal(r.status, 409, `${route} sigue guardada`);
    }
  } finally {
    rmSync(upgrade.lockFile(), { force: true });
    await noJob();
  }
});

test('sin bus de usuario el claude install va con nohup y la petición no se queda colgada', { skip: SHELL_SKIP }, async () => {
  await noJob();
  await settleBox();
  git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.box);
  box.runningCommit = head(repos.box);
  registryState.latest = CURRENT;
  fakeClaude('2.1.1');
  flag('nobus', true);
  flag('holdinstall', true);
  flag('release', false);
  try {
    const job = await upgrade.requestUpgrade({ target: CURRENT });
    assert.equal(job.runnerOnly, true);
    // The install is held until the test lets it go: the launch line shows
    // up only if the command came back while the install still runs.
    // Outcome, not wall clock: the launch line must appear while the install is
    // still held, however slow the machine; a job that fails stops the wait.
    await waitFor(() => {
      if (job.state !== 'running') assert.fail(`el job terminó antes de lanzar la instalación: ${job.state} ${job.error}`);
      return existsSync(upgrade.logFile(job.id)) && /claude install \S+ lanzado \(nohup\)/.test(readFileSync(upgrade.logFile(job.id), 'utf8'));
    }, 'la orden vuelve con la instalación en marcha', 240_000);
    assert.equal(job.steps.at(-1).name, 'runner_cli');
    assert.equal(job.steps.at(-1).state, 'running');
    assert.equal(existsSync(path.join(FAKE_HOME, '.hfs-monitor', 'upgrade', `${job.id}-cli.done`)), false, 'la instalación sigue');
    flag('release', true);
    await upgrade.upgradeRun();
    assert.equal(job.state, 'done', job.error);
    assert.deepEqual(job.steps.map((s) => `${s.name}:${s.state}`), [
      'runner_check:ok', 'runner_cli:ok', 'runner_code:skipped', 'runner_restart:skipped',
    ]);
    assert.doesNotMatch(calls(), new RegExp(`--unit=hfsmon-upgrade-${job.id}-cli`), 'sin systemd-run para el CLI');
  } finally {
    flag('nobus', false);
    flag('holdinstall', false);
    flag('release', false);
    registryState.latest = LATEST;
    fakeClaude(CLI_LATEST);
  }
});

test('vuelta atrás en un runner de antes de U3 (sin commit): basta con que cambie el pid', { skip: SHELL_SKIP }, async () => {
  await noJob();
  await settleBox();
  const c4 = commitIn(repos.board, { 'server/src/config.js': '// config v4\n' }, 'runner code v4');
  git(['push', 'origin', 'main'], repos.board);
  const before = head(repos.box);
  assert.notEqual(before, c4);
  writeFileSync(path.join(FAKE_DIR, 'workdir'), `${fwd(repos.box)}/server\n`);
  box.legacy = true;
  flag('norestart', true);
  const saved = upgrade.upgradeHooks.timing.restartTimeoutMs;
  upgrade.upgradeHooks.timing.restartTimeoutMs = 10_000;
  try {
    await upgrade.requestUpgrade({ target: LATEST });
    const job = await scriptDone();
    assert.equal(job.state, 'failed');
    assert.equal(job.failedStep, 'runner_restart');
    assert.deepEqual(job.steps.map((s) => `${s.name}:${s.state}`), [
      'laptop_launch:ok', 'runner_check:ok', 'runner_cli:skipped', 'runner_code:ok', 'runner_restart:failed', 'runner_rollback:ok',
      // A failed runner no longer skips the PATH claude.
      'laptop_cli:ok',
    ]);
    assert.ok(job.steps[1].detail.includes(fwd(repos.box)), `la carpeta sale de systemd: ${job.steps[1].detail}`);
    assert.doesNotMatch(job.error, /vuelta atrás falló/);
    assert.equal(head(repos.box), before, 'de vuelta en el commit de antes');
  } finally {
    box.legacy = false;
    flag('norestart', false);
    upgrade.upgradeHooks.timing.restartTimeoutMs = saved;
    rmSync(path.join(FAKE_DIR, 'workdir'), { force: true });
    await noJob();
  }
});

 

test('el lanzamiento real: PowerShell arranca upgrade.ps1 y devuelve su PID, con raíz con espacios', { skip: process.platform !== 'win32' && 'solo en Windows' }, async () => {
  // A stub upgrade.ps1 that only records who it is and what it was given.
  const root = path.join(ROOT, 'raiz con espacios');
  mkdirSync(root, { recursive: true });
  const marker = path.join(root, 'marker.json');
  writeFileSync(path.join(root, 'upgrade.ps1'), [
    'param([int]$BoardPid, [string]$JobId)',
    '$m = @{ pid = $PID; boardPid = $BoardPid; jobId = $JobId } | ConvertTo-Json -Compress',
    "[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'marker.json'), $m)",
  ].join('\r\n'));
  const jobId = `u-spawn${Date.now().toString(36)}`;
  const pid = await upgrade.spawnUpgradeScript({ root, boardPid: process.pid, jobId });
  assert.ok(Number.isInteger(pid) && pid > 0, `PID: ${pid}`);
  await waitFor(() => existsSync(marker), 'el script escribe su marca', 60_000);
  let seen = null;
  await waitFor(() => {
    try { seen = JSON.parse(readFileSync(marker, 'utf8').trimStart()); return true; } catch { return false; }
  }, 'la marca se lee entera', 60_000);
  assert.deepEqual(seen, { pid, boardPid: process.pid, jobId }, 'el mismo proceso, con los argumentos recibidos');
});

// -----------------------------------------------------------------------------
// The `.done` wait, against a box that blinks (job u-mufyrg56).
//
// `awaitCliInstall` is driven directly rather than through `runner_cli`: the
// step around it needs a POSIX shell on the box and these do not, so they run
// on this laptop too, where `SHELL_SKIP` may hide everything else.

const CLI_DIR = () => path.join(FAKE_HOME, '.hfs-monitor', 'upgrade');

/** The install's markers on the fake box, and the paths the board uses. */
function installMarkers(id, { code = '0', output = 'installed\n' } = {}) {
  mkdirSync(CLI_DIR(), { recursive: true });
  writeFileSync(path.join(CLI_DIR(), `${id}-cli.done`), `${code}\n`);
  writeFileSync(path.join(CLI_DIR(), `${id}-cli.log`), output);
  return {
    cli: CLI_LATEST,
    done: `${FAKE_HOME}/.hfs-monitor/upgrade/${id}-cli.done`,
    log: `${FAKE_HOME}/.hfs-monitor/upgrade/${id}-cli.log`,
  };
}

/** What the runner client throws when the request never reached the box. */
const offline = (what) => Object.assign(
  new Error(`box: ${what} → UND_ERR_CONNECT_TIMEOUT (el runner no responde)`),
  { code: 'RUNNER_OFFLINE', machine: 'box', reason: 'UND_ERR_CONNECT_TIMEOUT' },
);

/**
 * Swaps a method on the cached instance — so the runner underneath is still
 * the real one over HTTP. `make` receives the real method, bound; the returned
 * function puts the prototype's back.
 */
function swap(obj, name, make) {
  const real = obj[name].bind(obj);
  const own = Object.prototype.hasOwnProperty.call(obj, name);
  const prev = obj[name];
  obj[name] = make(real);
  return () => { if (own) obj[name] = prev; else delete obj[name]; };
}

/** `fails` calls of `obj[name]` that never get there, then the real thing. */
function flaky(obj, name, fails, make = offline, seq = null) {
  const spy = { calls: 0 };
  spy.restore = swap(obj, name, (real) => async (...args) => {
    spy.calls += 1;
    const failed = spy.calls <= fails;
    seq?.push(`${name}:${failed ? 'corte' : 'ok'}`);
    if (failed) throw make(name);
    return real(...args);
  });
  return spy;
}

test('la espera del .done aguanta un corte: reintenta, lo deja en el log y el veredicto es el bueno', async () => {
  await settleBox();
  const id = 'u-blip1';
  const paths = installMarkers(id);
  rmSync(upgrade.logFile(id), { force: true });
  const m = machines().box;
  const ex = flaky(m.fs, 'exists', 2);
  const rd = flaky(m.fs, 'readFile', 1);
  try {
    const after = await upgrade.awaitCliInstall({ id }, m, paths);
    assert.equal(after.claude, readFileSync(path.join(FAKE_DIR, 'claude-version'), 'utf8').trim(), 'el /info de después llega');
    assert.equal(ex.calls, 4, 'dos cortes, la vuelta que ve el archivo y la que lo vuelve a mirar');
    assert.equal(rd.calls, 3, 'el .done dos veces y el log una');
  } finally {
    ex.restore();
    rd.restore();
  }
  const log = readFileSync(upgrade.logFile(id), 'utf8');
  assert.match(log, /box: no responde \(.*UND_ERR_CONNECT_TIMEOUT.*\); se sigue esperando/, 'el parpadeo se ve en el diálogo');
  assert.match(log, /box: vuelve a responder tras \d+ intento\(s\) sin conexión/);
});

test('un corte al leer el .done no da el archivo por leído: se vuelve a mirar y el código llega entero', async () => {
  await settleBox();
  const id = 'u-blip3';
  const paths = installMarkers(id);
  const m = machines().box;
  const seq = [];
  const ex = flaky(m.fs, 'exists', 0, offline, seq);
  const rd = flaky(m.fs, 'readFile', 2, offline, seq);
  try {
    const after = await upgrade.awaitCliInstall({ id }, m, paths);
    assert.ok(after, 'la espera sigue viva tras los dos cortes');
    assert.deepEqual(seq.slice(0, 6), [
      'exists:ok', 'readFile:corte', 'exists:ok', 'readFile:corte', 'exists:ok', 'readFile:ok',
    ], 'cada corte vuelve al principio del bucle, nunca a un código inventado');
  } finally {
    ex.restore();
    rd.restore();
  }
});

test('si los cortes no paran, la espera falla por plazo y says the box was unreachable', async () => {
  await settleBox();
  const id = 'u-blip2';
  const paths = installMarkers(id);
  rmSync(upgrade.logFile(id), { force: true });
  const m = machines().box;
  const saved = { ...upgrade.upgradeHooks.timing };
  const ex = flaky(m.fs, 'exists', Infinity);
  try {
    Object.assign(upgrade.upgradeHooks.timing, { donePollMs: 50, doneTimeoutMs: 400 });
    await assert.rejects(() => upgrade.awaitCliInstall({ id }, m, paths), (e) => {
      assert.match(e.message, /no terminó en/, e.message);
      assert.match(e.message, /unreachable/, e.message);
      assert.match(e.message, /UND_ERR_CONNECT_TIMEOUT/, e.message);
      return true;
    });
    assert.ok(ex.calls >= 2, `se reintentó hasta el plazo: ${ex.calls}`);
  } finally {
    ex.restore();
    Object.assign(upgrade.upgradeHooks.timing, saved);
  }
  // One line per streak, not per poll: el `logTail` son 40 líneas y una espera
  // de 16 min a 5 s el sondeo cabría casi cinco veces en él.
  const log = readFileSync(upgrade.logFile(id), 'utf8');
  assert.equal((log.match(/box: no responde \(/g) ?? []).length, 1, `una sola línea por racha: ${log}`);
  assert.ok(ex.calls > 1, 'aunque los sondeos hayan sido muchos');
});

test('un error que no es de conexión no se traga: la espera falla en el acto', async () => {
  await settleBox();
  const id = 'u-blip4';
  const paths = installMarkers(id);
  const m = machines().box;
  const rd = flaky(m.fs, 'readFile', Infinity, () => new Error('box: /fs/read → 500'));
  try {
    await assert.rejects(() => upgrade.awaitCliInstall({ id }, m, paths), /\/fs\/read → 500/);
    assert.equal(rd.calls, 1, 'un 500 no se reintenta');
  } finally {
    rd.restore();
  }
  const ex = flaky(m.fs, 'exists', Infinity, () => new Error('box: /fs/exists → 500'));
  try {
    await assert.rejects(() => upgrade.awaitCliInstall({ id }, m, paths), /\/fs\/exists → 500/);
    assert.equal(ex.calls, 1);
  } finally {
    ex.restore();
  }
});

test('el /info de después también se reintenta, y solo el plazo lo da por perdido', async () => {
  await settleBox();
  const id = 'u-blip5';
  const paths = installMarkers(id);
  const m = machines().box;
  const saved = { ...upgrade.upgradeHooks.timing };
  try {
    Object.assign(upgrade.upgradeHooks.timing, {
      donePollMs: 50, doneTimeoutMs: 1000, restartPollMs: 50, restartTimeoutMs: 800,
    });
    const info = flaky(m, 'info', 3);
    try {
      const after = await upgrade.awaitCliInstall({ id }, m, paths);
      assert.ok(after.claude, 'tras tres cortes /info contesta y el veredicto se da');
      assert.equal(info.calls, 4);
    } finally {
      info.restore();
    }
    const dead = flaky(m, 'info', Infinity);
    try {
      await assert.rejects(() => upgrade.awaitCliInstall({ id }, m, paths), /did not answer \/info/);
      assert.ok(dead.calls >= 2, `se sondeó hasta el plazo: ${dead.calls}`);
    } finally {
      dead.restore();
    }
  } finally {
    Object.assign(upgrade.upgradeHooks.timing, saved);
  }
});

test('la detección espera al runner más de lo que el cliente tarda en reintentar', () => {
  const src = readFileSync(new URL('../src/upgrade.js', import.meta.url), 'utf8');
  assert.match(src, /infoTimeoutMs: 20_000/, 'con 8 s el withTimeout abortaría los reintentos del cliente');
});

test('un /info que contesta 500 no se sondea: la espera falla en el acto', async () => {
  await settleBox();
  const id = 'u-blip6';
  const paths = installMarkers(id);
  const m = machines().box;
  const info = flaky(m, 'info', Infinity, () => new Error('box: /info → 500'));
  try {
    await assert.rejects(() => upgrade.awaitCliInstall({ id }, m, paths), /\/info → 500/);
    assert.equal(info.calls, 1, 'aceptar la conexión y contestar mal no es estar inalcanzable');
  } finally {
    info.restore();
  }
});

test('un código distinto de 0 falla la espera con la cola de lo que imprimió', async () => {
  await settleBox();
  const id = 'u-blip7';
  const paths = installMarkers(id, { code: '3', output: 'install exploded\n' });
  await assert.rejects(
    () => upgrade.awaitCliInstall({ id }, machines().box, paths),
    /claude install exited with 3: install exploded/,
  );
});

test('si la cola del log no se puede leer, el job lo dice en vez de callárselo', async () => {
  await settleBox();
  const id = 'u-blip8';
  const paths = installMarkers(id, { code: '3', output: 'install exploded\n' });
  rmSync(upgrade.logFile(id), { force: true });
  const m = machines().box;
  const restore = swap(m.fs, 'readFile', (real) => async (p, ...rest) => {
    if (p === paths.log) throw new Error('box: /fs/read → 500');
    return real(p, ...rest);
  });
  try {
    await assert.rejects(() => upgrade.awaitCliInstall({ id }, m, paths), /claude install exited with 3/);
  } finally {
    restore();
  }
  assert.match(
    readFileSync(upgrade.logFile(id), 'utf8'),
    /box: no se pudo leer \S+-cli\.log: box: \/fs\/read → 500/,
    'un «salió con 3: » sin cola es ilegible sin esta línea',
  );
});

test('un .done a medias no es un código: se vuelve a mirar en la siguiente vuelta', async () => {
  await settleBox();
  const id = 'u-blip9';
  const paths = installMarkers(id);
  const m = machines().box;
  let truncated = true;
  const restore = swap(m.fs, 'readFile', (real) => async (p, ...rest) => {
    // `> done` empties the file before `echo $?` fills it: there, and blank.
    if (p === paths.done && truncated) { truncated = false; return ''; }
    return real(p, ...rest);
  });
  try {
    const after = await upgrade.awaitCliInstall({ id }, m, paths);
    assert.ok(after.claude, 'la vuelta siguiente lee el 0 entero, sin «salió con »');
    assert.equal(truncated, false, 'el .done vacío se leyó de verdad');
  } finally {
    restore();
  }
});
