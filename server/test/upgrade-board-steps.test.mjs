// Upgrading from the board: the steps of a job on the runner, picking one up after a
// restart, and the rollback.
// Set-up and helpers: `upgrade-board-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  sleep, git, write, head, commitIn, FAKE_DIR, FAKE_HOME, SHELL_SKIP, calls, fakeClaude, flag,
  settings, machines, upgrade, CURRENT, LATEST, WANTED, CLI_LATEST, registryState, spawnCalls,
  exits, pathCliCalls, pathCli, repos, box, RESTART_MARKER, settleBox, waitFor, call, noJob, n,
  dropTasks, holdBoard, jobWith, scriptDone,
} from './upgrade-board-world.mjs';

test('pasos del runner con un runner en proceso: CLI por systemd-run y .done, pull, npm ci, reinicio y relevo', { skip: SHELL_SKIP }, async () => {
  await noJob();
  await settleBox();
  // origin moves on with runner code and a new lock; the box stays at the seed.
  repos.c1 = commitIn(repos.board, { 'server/src/machine.js': '// machine v1\n', 'server/package-lock.json': '{"v":1}\n' }, 'runner code v1');
  git(['push', 'origin', 'main'], repos.board);
  rmSync(path.join(FAKE_DIR, 'calls.log'), { force: true });
  fakeClaude(WANTED);
  const r = await call('POST', '/api/upgrade', { target: LATEST });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const id = r.body.job.id;
  await upgrade.upgradeRun();
  let job = upgrade.getUpgradeJob();
  assert.equal(job.error, null, job.error);
  assert.equal(job.state, 'laptop');
  assert.deepEqual(job.steps.map((s) => `${s.name}:${s.state}`), ['laptop_launch:ok'], 'el runner aún no se toca');
  assert.equal(head(repos.box), repos.c0);
  assert.equal(job.scriptPid, 4242);
  assert.equal(job.boardPid, process.pid);
  assert.deepEqual(spawnCalls, [{ root: repos.board, boardPid: process.pid, jobId: id }]);
  await waitFor(() => exits.length > 0, 'el tablero sale');
  assert.deepEqual(exits, [0], 'y el tablero sale');
  assert.equal(JSON.parse(readFileSync(upgrade.jobFile(), 'utf8')).state, 'laptop', 'la última escritura es el relevo');

  pathCliCalls.length = 0;
  job = await scriptDone();
  assert.equal(job.state, 'done', job.error);
  assert.equal(job.postLaptop, 'done');
  assert.deepEqual(job.steps.map((s) => `${s.name}:${s.state}`), [
    'laptop_launch:ok', 'runner_check:ok', 'runner_cli:ok', 'runner_code:ok', 'runner_restart:ok', 'laptop_cli:ok',
  ]);
  assert.deepEqual(pathCliCalls, [{ cli: CLI_LATEST, have: WANTED }], 'el claude del PATH, al final');

  assert.equal(head(repos.box), repos.c1, 'el runner quedó en origin/main');
  const info = await machines().box.info();
  assert.equal(info.commit, repos.c1, 'y corre ese código tras el reinicio');
  assert.equal(info.diskCommit, repos.c1);
  assert.equal(info.claude, CLI_LATEST);
  assert.deepEqual(job.runners.box, { commitBefore: repos.c0, commitAfter: repos.c1, cliBefore: WANTED, cliAfter: CLI_LATEST });

  const log = calls();
  assert.match(log, new RegExp(`--unit=hfsmon-upgrade-${id}-cli --setenv=PATH=.+ --setenv=HOME=\\S+ --working-directory=\\S+ sh -c timeout 900 claude install ${CLI_LATEST} `), 'el CLI se instala fuera del cgroup, con PATH');
  assert.match(log, new RegExp(`--unit=hfsmon-upgrade-${id}-restart .*--on-active=2s systemctl --user restart hfsmon-runner`));
  assert.match(log, /npm ci --omit=dev/, 'el lock cambió: npm ci');
  const done = path.join(FAKE_HOME, '.hfs-monitor', 'upgrade', `${id}-cli.done`);
  assert.equal(readFileSync(done, 'utf8').trim(), '0');

  const laptopLog = readFileSync(upgrade.logFile(id), 'utf8');
  assert.match(laptopLog, /box\$ .*git pull --ff-only/);
  const onDisk = JSON.parse(readFileSync(upgrade.jobFile(), 'utf8'));
  assert.ok(onDisk.logTail.length > 0 && onDisk.logTail.length <= 40);
  assert.equal(onDisk.logTail.at(-1), laptopLog.trim().split(/\r?\n/).at(-1));
  assert.equal(upgrade.upgradeHoldsNewWork(), false);
});

test('finishing: cierra las puertas, y un reinicio a medias lo vuelve a hacer', async () => {
  await noJob();
  await settleBox();
  holdBoard();
  pathCliCalls.length = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const real = upgrade.upgradeHooks.installPathCli;
  upgrade.upgradeHooks.installPathCli = async (cli, have) => { await gate; return real(cli, have); };
  try {
    await jobWith('done', { postLaptop: 'pending', mode: 'windows', onlyLaptop: true, steps: [] });
    assert.equal(upgrade.getUpgradeJob().state, 'finishing');
    assert.equal(upgrade.upgradeRunning(), true);
    assert.equal(upgrade.upgradeHoldsNewWork(), true);
    assert.equal((await call('POST', '/api/projects/hfs/tasks/1/retry')).status, 409);
    release();
    await upgrade.upgradeRun();
    assert.equal(upgrade.getUpgradeJob().state, 'done');
    assert.equal(upgrade.upgradeHoldsNewWork(), false);

    // Cut in the middle: the step left running is noted and the work redone.
    await jobWith('finishing', {
      postLaptop: 'pending', mode: 'windows', onlyLaptop: true,
      steps: [{ name: 'laptop_cli', state: 'running', detail: 'claude', at: 'x' }],
    });
    await upgrade.upgradeRun();
    const job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'done', job.error);
    assert.equal(job.steps[0].state, 'warn');
  } finally {
    upgrade.upgradeHooks.installPathCli = real;
    dropTasks();
  }
});

test('el claude del PATH que falla es un aviso, y el que ya está al día no se toca', async () => {
  await noJob();
  await settleBox();
  pathCli.result = { ok: false, timedOut: true, detail: 'claude install timed out' };
  try {
    await jobWith('done', { postLaptop: 'pending', mode: 'windows', onlyLaptop: true });
    await upgrade.upgradeRun();
    let job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'done');
    const step = job.steps.find((x) => x.name === 'laptop_cli');
    assert.equal(step.state, 'warn');
    assert.match(step.detail, /timed out/);

    pathCliCalls.length = 0;
    await jobWith('done', { postLaptop: 'pending', mode: 'windows', onlyLaptop: true, target: { sdk: CURRENT, cli: WANTED } });
    await upgrade.upgradeRun();
    job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'done');
    assert.equal(pathCliCalls.length, 0);
    assert.equal(job.steps.some((x) => x.name === 'laptop_cli'), false);
  } finally {
    pathCli.result = { ok: true, timedOut: false, detail: '' };
  }
});

test('un push fallido no mueve el código del runner: aviso y done', { skip: SHELL_SKIP }, async () => {
  await noJob();
  await settleBox();
  const before = head(repos.box);
  commitIn(repos.board, { 'README.md': `# unpushed ${n}\n` }, 'on origin');
  git(['push', 'origin', 'main'], repos.board);
  fakeClaude(CLI_LATEST);
  await jobWith('done', {
    postLaptop: 'pending', mode: 'windows', runners: { box: { commitBefore: before, commitAfter: null, cliBefore: CLI_LATEST, cliAfter: null } },
    laptop: { commit: 'a'.repeat(40), pushed: false, pushError: 'rejected', rolledBack: false },
  });
  await upgrade.upgradeRun();
  const job = upgrade.getUpgradeJob();
  assert.equal(job.state, 'done', job.error);
  assert.equal(job.steps.find((x) => x.name === 'runner_code').state, 'warn');
  assert.equal(head(repos.box), before, 'el runner se queda donde estaba');
  // Leave the box level with origin/main for the tests that follow.
  git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.box);
  box.runningCommit = head(repos.box);
});

test('solo código: con el mismo SDK y origin/main por delante se ofrece, releva a upgrade.ps1 y no pide npm', async () => {
  await noJob();
  await settleBox();
  holdBoard();
  const base = head(repos.board);
  const lock = JSON.stringify({ packages: { 'node_modules/@anthropic-ai/claude-agent-sdk': { version: CURRENT } } });
  commitIn(repos.board, { 'server/package-lock.json': lock }, 'same SDK, new code');
  git(['push', 'origin', 'main'], repos.board);
  git(['reset', '--hard', '--quiet', base], repos.board);
  registryState.latest = CURRENT;
  registryState.notInstallable = true;
  try {
    const state = await upgrade.upgradeState({ fresh: true });
    assert.equal(state.git.codeBehind, true);
    const r = await call('POST', '/api/upgrade', { target: CURRENT });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.job.codeOnly, true);
    assert.equal(r.body.job.runnerOnly, false);
    assert.equal(r.body.job.postLaptop, 'pending');
    await call('POST', '/api/upgrade/cancel');
  } finally {
    registryState.latest = LATEST;
    registryState.notInstallable = false;
    git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.board);
    git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.box);
    box.runningCommit = head(repos.box);
    dropTasks();
    await noJob();
  }
});

test('Windows: una actualización cortada (la marca) vuelve a ofrecer el código', async () => {
  holdBoard();
  const file = path.join(repos.board, '.hfs-monitor.update-incomplete');
  const lock = JSON.stringify({ packages: { 'node_modules/@anthropic-ai/claude-agent-sdk': { version: CURRENT } }, marker: true });
  commitIn(repos.board, { 'server/package-lock.json': lock }, 'pin the installed SDK');
  git(['push', 'origin', 'main'], repos.board);
  registryState.latest = CURRENT;
  try {
    assert.equal((await upgrade.upgradeState({ fresh: true })).git.codeBehind, false);
    writeFileSync(file, '{}');
    assert.equal((await upgrade.upgradeState({ fresh: true })).git.codeBehind, true);
  } finally {
    rmSync(file, { force: true });
    registryState.latest = LATEST;
    dropTasks();
  }
});

test('resumeOnBoot: waiting sigue, running falla en su paso, laptop espera al script, done/failed se quedan', { skip: SHELL_SKIP }, async () => {
  await settleBox();
  // waiting
  holdBoard();
  let job = await jobWith('waiting');
  assert.equal(job.state, 'waiting');
  assert.equal(upgrade.upgradeHoldsNewWork(), true);
  upgrade.cancelUpgrade();
  dropTasks();

  // running: cut in the runner steps
  job = await jobWith('running', {
    step: 'runner_code',
    steps: [{ name: 'runner_check', state: 'ok', detail: 'box', at: 'x' }, { name: 'runner_code', state: 'running', detail: 'box', at: 'x' }],
    runners: { box: { commitBefore: repos.c0, commitAfter: null, cliBefore: WANTED, cliAfter: null } },
  });
  assert.equal(job.state, 'failed');
  assert.equal(job.failedStep, 'runner_code');
  assert.equal(job.steps[1].state, 'failed');
  assert.match(job.error, /se reinició durante los pasos del runner/);
  assert.equal(job.runners.box.commitAfter, head(repos.box), 'con el diskCommit del runner');
  assert.equal(job.runners.box.cliAfter, CLI_LATEST, 'y su claude');
  assert.equal(upgrade.upgradeHoldsNewWork(), false, 'la puerta se libera');

  // laptop, script alive: a half-written file is retried, never a failure
  writeFileSync(upgrade.lockFile(), JSON.stringify({ pid: process.pid }));
  job = await jobWith('laptop', { scriptPid: process.pid, step: 'laptop_install' });
  assert.equal(job.state, 'laptop');
  writeFileSync(upgrade.jobFile(), '{"state": "lap');
  await sleep(300);
  assert.equal(upgrade.getUpgradeJob().state, 'laptop', 'un JSON a medias no es un fallo');
  // PowerShell 5.1's Move-Item -Force: for a moment there is no file at all.
  rmSync(upgrade.jobFile(), { force: true });
  await sleep(300);
  assert.equal(upgrade.getUpgradeJob()?.state, 'laptop', 'sin archivo tampoco: el job se conserva');
  assert.equal(upgrade.upgradeRunning(), true, 'y la puerta sigue cerrada');
  rmSync(upgrade.lockFile(), { force: true });
  const id = `u-laptop${n}`;
  writeFileSync(upgrade.jobFile(), `﻿${JSON.stringify({ ...job, id, state: 'done', step: 'laptop_start', endedAt: new Date().toISOString() })}`);
  await waitFor(() => upgrade.getUpgradeJob()?.state !== 'laptop', 'el tablero relee el resultado');
  assert.equal(upgrade.getUpgradeJob().state, 'done', 'el resultado del script llega, BOM incluido');
  assert.equal(upgrade.upgradeHoldsNewWork(), false);

  // laptop, script gone without a result
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const deadId = `u-dead${n}`;
  mkdirSync(path.dirname(upgrade.logFile(deadId)), { recursive: true });
  writeFileSync(upgrade.logFile(deadId), `${Array.from({ length: 50 }, (_, i) => `2026-09-15T10:00:00Z línea ${i}`).join('\n')}\n`);
  job = await jobWith('laptop', { id: deadId, scriptPid: dead, step: 'laptop_install' });
  assert.equal(job.state, 'failed');
  assert.equal(job.failedStep, 'laptop_install');
  assert.match(job.error, /sin dejar resultado/);
  assert.equal(job.logTail.length, 40);
  assert.equal(job.logTail.at(-1).split(' ').slice(1).join(' '), 'falló en laptop_install: El script de actualización terminó sin dejar resultado');

  // cut between the commit and the push: the message names the unpublished commit
  job = await jobWith('laptop', {
    id: `u-push${n}`, scriptPid: dead, step: 'laptop_push',
    laptop: { commit: 'abcdef1234567', pushed: null }, steps: [{ name: 'laptop_push', state: 'running' }],
  });
  assert.equal(job.state, 'failed');
  assert.match(job.error, /abcdef1 quedó sin publicar/);
  assert.equal(job.laptop.pushed, false);
  assert.equal(job.steps[0].state, 'warn');

  // cut earlier, in laptop_start, with the commit made and the push still to come
  job = await jobWith('laptop', {
    id: `u-start${n}`, scriptPid: dead, step: 'laptop_start',
    laptop: { commit: 'fedcba9876543', pushed: null }, steps: [{ name: 'laptop_start', state: 'running' }],
  });
  assert.equal(job.state, 'failed');
  assert.match(job.error, /fedcba9 quedó sin publicar/);
  assert.equal(job.laptop.pushed, false);

  // a push that did end is not announced as unpublished
  job = await jobWith('laptop', {
    id: `u-pushed${n}`, scriptPid: dead, step: 'laptop_start',
    laptop: { commit: 'fedcba9876543', pushed: true }, steps: [{ name: 'laptop_push', state: 'ok' }],
  });
  assert.doesNotMatch(job.error, /sin publicar/);

  // done and failed stay until acknowledged
  job = await jobWith('done', { id: 'u-hecho1', endedAt: new Date().toISOString() });
  assert.equal(job.state, 'done');
  assert.equal(job.acknowledged, false);
  assert.equal((await call('POST', '/api/upgrade/ack', { id: 'u-otro' })).status, 404);
  const acked = await call('POST', '/api/upgrade/ack', { id: 'u-hecho1' });
  assert.equal(acked.status, 200);
  assert.equal(acked.body.job.acknowledged, true);
  assert.equal(settings.upgrade.acknowledgedJob, 'u-hecho1');
  job = await jobWith('failed', { id: 'u-fallo1', failedStep: 'laptop_verify', error: 'x' });
  assert.equal(job.state, 'failed');
  assert.equal(job.failedStep, 'laptop_verify');
  settings.update({ upgrade: { acknowledgedJob: null } });
});

test('vuelta atrás del runner con --keep cuando no vuelve tras el reinicio; la portátil no se toca', { skip: SHELL_SKIP }, async () => {
  await noJob();
  await settleBox();
  const pidBefore = box.pid;
  const before = head(repos.box);
  const c3 = commitIn(repos.board, { 'server/src/exec.js': '// exec v3\n', 'server/package-lock.json': '{"v":3}\n' }, 'runner code v3');
  git(['push', 'origin', 'main'], repos.board);
  repos.c3 = c3;
  write(repos.box, 'notas-locales.txt', 'sin seguimiento\n');
  rmSync(path.join(FAKE_DIR, 'calls.log'), { force: true });
  flag('norestart', true);
  const saved = upgrade.upgradeHooks.timing.restartTimeoutMs;
  // The forward restart never comes (norestart), whatever the ceiling; the
  // rollback's own wait matches on its first look, so 10 s is room enough.
  upgrade.upgradeHooks.timing.restartTimeoutMs = 10_000;
  const spawnsBefore = spawnCalls.length;
  try {
    await upgrade.requestUpgrade({ target: LATEST });
    const job = await scriptDone();
    assert.equal(job.state, 'failed');
    assert.equal(job.failedStep, 'runner_restart');
    assert.match(job.error, /did not come back/);
    assert.deepEqual(job.steps.map((s) => `${s.name}:${s.state}`), [
      'laptop_launch:ok', 'runner_check:ok', 'runner_cli:skipped', 'runner_code:ok', 'runner_restart:failed', 'runner_rollback:ok',
      // A failed runner no longer skips the PATH claude.
      'laptop_cli:ok',
    ]);
    assert.equal(head(repos.box), before, 'de vuelta en el commit de antes');
    // The rollback waits for its own restart: done means the box already came
    // back, not that a restart is still on its way to the next test.
    assert.ok(box.pid > pidBefore, 'la vuelta atrás espera a que el runner se reinicie de verdad');
    assert.equal(box.down, false);
    assert.equal(existsSync(RESTART_MARKER()), false, 'sin reinicio pendiente al terminar');
    assert.equal(existsSync(path.join(repos.box, 'notas-locales.txt')), true);
    assert.match(readFileSync(upgrade.logFile(job.id), 'utf8'), new RegExp(`git reset --keep ${before}`));
    assert.equal(calls().match(/npm ci --omit=dev/g).length, 2, 'npm ci al subir y al volver');
    assert.match(calls(), new RegExp(`--unit=hfsmon-upgrade-${job.id}-rollback`));
    assert.equal(spawnCalls.length, spawnsBefore + 1, 'la portátil ya había relevado');
    assert.equal(upgrade.upgradeHoldsNewWork(), false);
  } finally {
    flag('norestart', false);
    upgrade.upgradeHooks.timing.restartTimeoutMs = saved;
    rmSync(path.join(repos.box, 'notas-locales.txt'), { force: true });
  }
});
