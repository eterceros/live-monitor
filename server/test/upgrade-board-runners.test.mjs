// Upgrading from the board: jobs that only touch the runners, and what detection says.
// Set-up and helpers: `upgrade-board-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  ROOT, git, head, commitIn, FAKE_DIR, FAKE_HOME, SHELL_SKIP, fakeClaude, config, machines,
  upgrade, CURRENT, LATEST, WANTED, CLI_LATEST, registryState, spawnCalls, exits, repos, box,
  settleBox, useMachines, call, noJob, dropTasks, holdBoard,
} from './upgrade-board-world.mjs';

test('solo los runners: SDK al día con un runner atrasado, termina en done sin tocar la portátil', { skip: SHELL_SKIP }, async () => {
  await noJob();
  await settleBox();
  const c5 = commitIn(repos.board, { 'server/src/runner-client.js': '// runner client v5' }, 'runner code v5');
  git(['push', 'origin', 'main'], repos.board);
  assert.notEqual(box.runningCommit, c5, 'el runner va por detrás de origin/main');
  registryState.latest = CURRENT;
  const spawnsBefore = spawnCalls.length;
  const exitsBefore = exits.length;
  try {
    let r = await call('POST', '/api/upgrade', { target: CURRENT });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.job.runnerOnly, true);
    await upgrade.upgradeRun();
    let job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'done', job.error);
    assert.deepEqual(job.steps.map((s) => `${s.name}:${s.state}`), [
      'runner_check:ok', 'runner_cli:skipped', 'runner_code:ok', 'runner_restart:ok',
    ]);
    assert.equal(head(repos.box), c5);
    assert.equal(spawnCalls.length, spawnsBefore, 'sin upgrade.ps1');
    assert.equal(exits.length, exitsBefore, 'y el tablero sigue');

    // A CLI below the pair of the installed SDK is reason enough on its own.
    fakeClaude('2.1.1');
    r = await call('POST', '/api/upgrade', { target: CURRENT });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    await upgrade.upgradeRun();
    job = upgrade.getUpgradeJob();
    assert.equal(job.state, 'done', job.error);
    assert.deepEqual(job.steps.map((s) => `${s.name}:${s.state}`), [
      'runner_check:ok', 'runner_cli:ok', 'runner_code:skipped', 'runner_restart:skipped',
    ]);
    assert.equal(readFileSync(path.join(FAKE_DIR, 'claude-version'), 'utf8').trim(), WANTED);

    r = await call('POST', '/api/upgrade', { target: CURRENT });
    assert.deepEqual(r, { status: 400, body: { error: 'nothing to update' } });

    // With origin out of reach nothing is known to be up to date.
    const url = git(['remote', 'get-url', 'origin'], repos.board).trim();
    git(['remote', 'set-url', 'origin', `${url}-gone`], repos.board);
    try {
      r = await call('POST', '/api/upgrade', { target: CURRENT });
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.match(r.body.error, /git fetch origin main failed/);
    } finally {
      git(['remote', 'set-url', 'origin', url], repos.board);
    }
  } finally {
    registryState.latest = LATEST;
    fakeClaude(CLI_LATEST);
  }
});

test('al día, la detección describe la versión instalada en vez de un marcador de nulos', async () => {
  await noJob();
  await settleBox();
  registryState.latest = CURRENT;
  // The box on origin/main and running it: its code is up to date, so the CLI
  // is the only thing that can be behind.
  git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.box);
  box.runningCommit = head(repos.box);
  try {
    let state = await upgrade.upgradeState({ fresh: true });
    assert.equal(state.sdk.behind, false);
    assert.equal(state.sdk.latest, CURRENT);
    assert.equal(state.sdk.cli, WANTED, 'el CLI de la versión instalada, no null');
    assert.equal(state.sdk.installable, true, 'y lo que diga el registry, no un false de relleno');
    assert.equal(state.sdk.manual, false);
    assert.equal(state.machines.box.runner.status, 'current');
    assert.deepEqual(upgrade.runnersNeedingUpdate(state), [], 'con todo al día no hay runner que tocar');

    // A runner whose CLI fell behind while its code is current: exactly what a
    // runner-only job fixes. With `sdk.cli` null the dialog read this as
    // «todo está al día», because that is what it compares the CLI against.
    fakeClaude('2.1.1');
    state = await upgrade.upgradeState({ fresh: true });
    assert.equal(state.machines.box.claude, '2.1.1');
    assert.equal(state.machines.box.wanted, WANTED, 'la columna «Objetivo» de cada máquina');
    assert.equal(state.machines.box.ok, false);
    assert.equal(state.machines.box.runner.status, 'current', 'el código no es lo que falla');
    assert.equal(state.sdk.cli, WANTED, 'contra qué se compara el CLI de la box');
    assert.deepEqual(upgrade.runnersNeedingUpdate(state), ['box']);

    // What npm serves of the installed version is told as it is, too.
    registryState.notInstallable = true;
    state = await upgrade.upgradeState({ fresh: true });
    assert.equal(state.sdk.cli, WANTED);
    assert.equal(state.sdk.installable, false);
  } finally {
    registryState.notInstallable = false;
    registryState.latest = LATEST;
    fakeClaude(CLI_LATEST);
    await upgrade.upgradeState({ fresh: true });
  }
});

test('npm inalcanzable: el trabajo solo-runner sale igual; el nativo de Windows no es asunto suyo', async () => {
  await noJob();
  await settleBox();
  git(['pull', '--ff-only', '--quiet', 'origin', 'main'], repos.box);
  box.runningCommit = head(repos.box);
  // Code up to date, CLI behind: the runner-only job has something to do.
  fakeClaude('2.1.1');
  const registryHook = upgrade.upgradeHooks.fetchRegistry;
  // Not «npm has not published it»: this laptop cannot reach the registry at
  // all, which is what `registry()` turns into `status: 0`.
  upgrade.upgradeHooks.fetchRegistry = async () => { throw new Error('getaddrinfo ENOTFOUND registry.npmjs.org'); };
  holdBoard();
  try {
    const state = await upgrade.upgradeState({ fresh: true });
    assert.equal(state.sdk.latest, null);
    assert.equal(state.sdk.behind, false);
    assert.equal(state.sdk.cli, WANTED, 'el emparejamiento en lockstep, sin registry que lo diga');
    assert.equal(state.sdk.installable, false);
    assert.equal(state.sdk.manual, false);
    assert.deepEqual(upgrade.runnersNeedingUpdate(state), ['box']);

    const r = await call('POST', '/api/upgrade', { target: CURRENT });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.job.runnerOnly, true);
    assert.deepEqual(r.body.job.target, { sdk: CURRENT, cli: WANTED });
    assert.equal(r.body.job.state, 'waiting', 'un chat ocupado la deja esperando');
    const cancel = await call('POST', '/api/upgrade/cancel');
    assert.deepEqual(cancel, { status: 200, body: { job: null } });

    // Con «Solo la portátil» no queda trabajo: es lo que el diálogo ya no ofrece.
    const laptop = await call('POST', '/api/upgrade', { target: CURRENT, onlyLaptop: true });
    assert.deepEqual(laptop, { status: 400, body: { error: 'nothing to update' } });
  } finally {
    upgrade.upgradeHooks.fetchRegistry = registryHook;
    fakeClaude(CLI_LATEST);
    dropTasks();
    await upgrade.upgradeState({ fresh: true });
  }
});

test('solo los runners: un divergido se queda fuera como uno apagado y no frena al sano', async () => {
  await noJob();
  await settleBox();
  // origin moves on with runner code the box has not pulled: box va atrás.
  const c6 = commitIn(repos.board, { 'server/src/exec.js': '// exec v6\n' }, 'runner code v6');
  git(['push', 'origin', 'main'], repos.board);
  // A second box on a commit that is not an ancestor of origin/main: divergido.
  const tree = git(['rev-parse', `${c6}^{tree}`], repos.board).trim();
  const sibling = git(['commit-tree', tree, '-p', repos.c0, '-m', 'box2 se fue por su cuenta'], repos.board).trim();
  config.machines = { ...config.machines, box2: { ...config.machines.box } };
  // The rebuild drops the stubs of `useMachines`: both go back on.
  machines().local.info = async () => ({ platform: process.platform, claude: WANTED, home: ROOT });
  machines().box2.info = async () => ({
    platform: 'linux', node: process.version, claude: '2.1.1', home: FAKE_HOME,
    pid: 4242, commit: sibling, diskCommit: sibling, monitorDir: repos.box,
  });
  registryState.latest = CURRENT;
  holdBoard();
  try {
    const state = await upgrade.upgradeState({ fresh: true });
    assert.equal(state.machines.box.runner.status, 'behind');
    assert.equal(state.machines.box2.runner.status, 'diverged');
    assert.deepEqual(upgrade.runnersNeedingUpdate(state), ['box'], 'un divergido no es trabajo de un solo-runner');

    const r = await call('POST', '/api/upgrade', { target: CURRENT });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.job.runnerOnly, true);
    assert.deepEqual(Object.keys(r.body.job.runners), ['box'], 'y no entra en el trabajo');
    assert.equal(r.body.job.state, 'waiting', 'un chat ocupado la deja esperando');
    const cancel = await call('POST', '/api/upgrade/cancel');
    assert.deepEqual(cancel, { status: 200, body: { job: null } });

    // Un trabajo completo sí se para: la portátil se actualiza para todos.
    registryState.latest = LATEST;
    const full = await call('POST', '/api/upgrade', { target: LATEST });
    assert.equal(full.status, 409, JSON.stringify(full.body));
    assert.deepEqual(full.body.blockers.map((b) => b.code), ['runner_diverged']);
    assert.equal(full.body.blockers[0].machine, 'box2');
    assert.equal(upgrade.getUpgradeJob(), null, 'y no deja job');
  } finally {
    registryState.latest = LATEST;
    useMachines();
    dropTasks();
    await noJob();
  }
});

test('GET /api/upgrade no espera a la red salvo con ?fresh=1, y el snapshot lleva el estado', async () => {
  await noJob();
  await upgrade.upgradeState({ fresh: true });
  const checkedAt = upgrade.currentUpgradeState().checkedAt;
  assert.ok(checkedAt);
  // The registry is held until the test lets it go: whatever answers before
  // that did not wait on it.
  let release;
  registryState.gate = new Promise((r) => { release = r; });
  try {
    const quick = await call('GET', '/api/upgrade');
    assert.equal(quick.status, 200, 'responde con el registry parado');
    assert.equal(quick.body.checkedAt, checkedAt);
    assert.deepEqual(Object.keys(quick.body).sort(), ['checkedAt', 'git', 'idle', 'job', 'machines', 'sdk', 'selfUpdate', 'settings']);
    assert.deepEqual(quick.body.settings, { skipped: null, snoozedUntil: null, seen: null, acknowledgedJob: null });
    let settled = false;
    const pending = call('GET', '/api/upgrade?fresh=1').then((r) => { settled = true; return r; });
    const again = await call('GET', '/api/upgrade');
    assert.equal(again.body.checkedAt, checkedAt, 'otra lectura normal tampoco espera');
    assert.equal(settled, false, '?fresh=1 sí espera al registry');
    release();
    const fresh = await pending;
    assert.equal(fresh.status, 200);
    assert.ok(fresh.body.checkedAt, 'y trae una detección nueva');
    assert.notEqual(fresh.body.checkedAt, checkedAt);
  } finally {
    release?.();
    registryState.gate = null;
  }

  holdBoard();
  const job = await upgrade.requestUpgrade({ target: LATEST });
  const state = upgrade.currentUpgradeState();
  assert.equal(state instanceof Promise, false, 'síncrono');
  assert.equal(state.job.id, job.id, 'el job va al momento, no cacheado');
  assert.equal(state.idle.reasons.length, 1);
  const seen = [];
  const listener = (s) => seen.push(s);
  upgrade.upgradeEvents.on('state', listener);
  upgrade.cancelUpgrade();
  upgrade.upgradeEvents.off('state', listener);
  assert.equal(seen.at(-1).job, null, 'cada cambio se difunde');
  dropTasks();

  const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(index, /upgrade: currentUpgradeState\(\)/, 'snapshot() lleva upgrade');
  assert.match(index, /upgradeEvents\.on\('state', \(state\) => broadcast\(\{ type: 'upgrade', state \}\)\)/);
  assert.match(index, /app\.use\(upgradeGuard\)/);
});
