// Upgrading from the board: what is offered, which requests are accepted or refused,
// what counts as idle, and what waits while a job is there.
// Set-up and helpers: `upgrade-board-world.mjs`.
import './isolate.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  ROOT, dataDir, git, write, commitIn, config, settings, pipeline, upgrade, claude, CURRENT,
  LATEST, WANTED, CLI_LATEST, registryState, tools, repos, waitFor, useMachines, call, noJob,
  newTask, dropTasks, holdBoard, jobWith,
} from './upgrade-board-world.mjs';

test('isNewerVersion es estricto: una beta ni se ofrece ni cuenta como instalada', () => {
  assert.equal(claude.isNewerVersion('0.3.273', '0.3.272'), true);
  assert.equal(claude.isNewerVersion('0.3.273-beta.1', '0.3.272'), false, 'una beta no se ofrece');
  assert.equal(claude.isNewerVersion('0.3.273', '0.3.272-beta.1'), false, 'ni se compara contra una');
  assert.equal(claude.isNewerVersion('0.3.273 ', '0.3.272'), false);
  assert.equal(claude.isNewerVersion('v0.3.273', '0.3.272'), false);
  assert.equal(claude.isNewerVersion('0.3', '0.2.9'), false);
  assert.equal(claude.versionAtLeast('2.1.273', '2.1.272'), true);
  assert.equal(claude.versionAtLeast('2.1.272', '2.1.272'), true);
  assert.equal(claude.versionAtLeast('2.1.271', '2.1.272'), false);
  assert.equal(claude.versionAtLeast(null, '2.1.272'), false);
  assert.equal(claude.pairedCliVersion('0.3.273', { claudeCodeVersion: '2.1.280' }), '2.1.280', 'manda el metadato del registry');
  assert.equal(claude.pairedCliVersion('0.3.273', { claudeCodeVersion: '2.1.280-rc' }), '2.1.273', 'un metadato raro cae a la regla');
  assert.equal(claude.pairedCliVersion('0.3.273'), '2.1.273');
  assert.equal(claude.pairedCliVersion('0.4.1'), null);
});

test('latestSdkVersion recuerda un fallo 10 minutos y un acierto un día', async () => {
  const realFetch = globalThis.fetch;
  let hits = 0;
  let answer = 'offline';
  globalThis.fetch = async () => {
    hits += 1;
    if (answer === 'offline') throw new Error('offline');
    return { ok: true, json: async () => ({ version: answer }) };
  };
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    claude.resetLatestSdkProbe();
    assert.equal(await claude.latestSdkVersion(), null);
    assert.equal(await claude.latestSdkVersion(), null);
    assert.equal(hits, 1, 'el fallo se recuerda');
    mock.timers.tick(9 * 60_000);
    await claude.latestSdkVersion();
    assert.equal(hits, 1, 'a los 9 minutos todavía');
    answer = '0.3.300';
    mock.timers.tick(60_001);
    assert.equal(await claude.latestSdkVersion(), '0.3.300', 'a los 10 se pregunta otra vez');
    assert.equal(hits, 2);
    mock.timers.tick(23 * 60 * 60_000);
    assert.equal(await claude.latestSdkVersion(), '0.3.300');
    assert.equal(hits, 2, 'un acierto dura el día');
    answer = '0.3.301-beta.1';
    mock.timers.tick(60 * 60_000 + 1);
    assert.equal(await claude.latestSdkVersion(), null, 'una beta en latest no es una versión');
    assert.equal(hits, 3);
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
    claude.resetLatestSdkProbe();
  }
});

test('ajustes: skipped, snoozedUntil y seen se guardan, se validan y se borran con null', () => {
  const before = settings.snapshot().upgrade;
  assert.deepEqual(before, { skipped: null, snoozedUntil: null, seen: null, acknowledgedJob: null });
  const after = settings.update({ upgrade: { skipped: LATEST, snoozedUntil: '2026-09-16T10:00:00Z', seen: LATEST } }).upgrade;
  assert.equal(after.skipped, LATEST);
  assert.equal(after.snoozedUntil, '2026-09-16T10:00:00.000Z');
  assert.equal(after.seen, LATEST);
  assert.equal(JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).upgrade.seen, LATEST, 'va a settings.json');
  assert.throws(() => settings.update({ upgrade: { skipped: '0.3.273-beta.1' } }), /0\.3\.N/);
  assert.throws(() => settings.update({ upgrade: { snoozedUntil: 'mañana' } }), /ISO/);
  assert.throws(() => settings.update({ upgrade: { otra: 1 } }), /does not exist/);
  assert.throws(() => settings.update({ upgrade: 'omitir' }), /must be an object/);
  assert.equal(settings.upgrade.skipped, LATEST, 'un parche inválido no toca nada');
  const cleared = settings.update({ upgrade: { skipped: null, snoozedUntil: null } }).upgrade;
  assert.deepEqual(cleared, { skipped: null, snoozedUntil: null, seen: LATEST, acknowledgedJob: null });
  settings.update({ upgrade: { seen: null } });
});

test('runner atrasado, al día, divergido y desconocido, contra origin/main tras el fetch', async () => {
  // origin moves on with runner code; the box stays at the seed.
  const c1 = commitIn(repos.board, { 'server/src/machine.js': '// machine v1\n', 'server/package-lock.json': '{"v":1}\n' }, 'runner code v1');
  git(['push', 'origin', 'main'], repos.board);
  repos.c1 = c1;
  const tree = git(['rev-parse', `${c1}^{tree}`], repos.board).trim();
  const readmeOnly = git(['commit-tree', tree, '-p', c1, '-m', 'same tree'], repos.board).trim();
  const sibling = git(['commit-tree', tree, '-p', repos.c0, '-m', 'sibling'], repos.board).trim();

  assert.equal(await upgrade.compareRunnerCommit(repos.c0, c1), 'behind');
  assert.equal(await upgrade.compareRunnerCommit(c1, c1), 'current');
  assert.equal(await upgrade.compareRunnerCommit(c1, readmeOnly), 'behind', 'cualquier commit cuenta');
  assert.equal(await upgrade.compareRunnerCommit(sibling, c1), 'diverged', 'no es ancestro: nunca se hace pull');
  assert.equal(await upgrade.compareRunnerCommit('f'.repeat(40), c1), 'unknown', 'un sha que aquí no existe');
  assert.equal((await upgrade.runnerCodeStatus({}, c1)).status, 'unknown', 'un runner viejo sin campos');
  assert.equal((await upgrade.runnerCodeStatus({ commit: null, diskCommit: repos.c0 }, c1)).status, 'unknown', 'null es desconocido');
  assert.equal((await upgrade.runnerCodeStatus({ commit: '--help', diskCommit: null }, c1)).status, 'unknown');

  // Detection fetches first: origin/main is the target, not the board's HEAD.
  git(['reset', '--hard', repos.c0], repos.board);
  git(['update-ref', 'refs/remotes/origin/main', repos.c0], repos.board);
  const state = await upgrade.upgradeState({ fresh: true });
  git(['reset', '--hard', c1], repos.board);
  assert.equal(state.git.originMain, c1, 'tras el fetch, origin/main es el de verdad');
  assert.equal(state.machines.box.runner.status, 'behind');
  assert.equal(state.machines.box.runner.commit, repos.c0, 'lo que corre');
  assert.equal(state.machines.box.runner.target, c1);
  assert.equal(state.sdk.latest, LATEST);
  assert.equal(state.sdk.behind, true);
  assert.equal(state.sdk.cli, CLI_LATEST, 'el CLI sale del claudeCodeVersion del registry');
  assert.equal(state.sdk.installable, true);
  assert.equal(state.machines.local.ok, true);
});

test('target: solo 0.3.N y solo la última; nada de inyecciones, betas ni versiones viejas', async () => {
  await noJob();
  for (const target of ['0.3.273; rm -rf /', `${LATEST}-beta.1`, '0.3.1234567', 273, null, "0.3.1' -JobId x"]) {
    const r = await call('POST', '/api/upgrade', { target });
    assert.equal(r.status, 400, `rechaza ${JSON.stringify(target)}`);
  }
  const old = await call('POST', '/api/upgrade', { target: '0.3.1' });
  assert.equal(old.status, 400);
  assert.match(old.body.error, /not the latest/);
  assert.equal(upgrade.getUpgradeJob(), null, 'y no deja job');
});

test('force: solo con HFSMON_UPGRADE_FORCE=1 y desde loopback directo, y reinstala la versión actual', async () => {
  await noJob();
  holdBoard();
  try {
    let r = await call('POST', '/api/upgrade', { target: CURRENT, force: true });
    assert.equal(r.status, 403, 'sin la variable');
    process.env.HFSMON_UPGRADE_FORCE = '1';
    r = await call('POST', '/api/upgrade', { target: CURRENT, force: true }, { 'x-forwarded-for': '100.64.0.9' });
    assert.equal(r.status, 403, 'por un proxy no vale');
    r = await call('POST', '/api/upgrade', { target: CURRENT, force: true }, { 'tailscale-user-login': 'user@example.com' });
    assert.equal(r.status, 403);
    r = await call('POST', '/api/upgrade', { target: LATEST, force: true });
    assert.equal(r.status, 400, 'con force el objetivo es la versión instalada');
    r = await call('POST', '/api/upgrade', { target: CURRENT, force: true });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.job.force, true);
    assert.deepEqual(r.body.job.target, { sdk: CURRENT, cli: WANTED });
    assert.equal(r.body.job.state, 'waiting', 'un chat ocupado la deja esperando');
    const cancel = await call('POST', '/api/upgrade/cancel');
    assert.deepEqual(cancel, { status: 200, body: { job: null } });
  } finally {
    delete process.env.HFSMON_UPGRADE_FORCE;
    dropTasks();
  }
});

test('las comprobaciones previas devuelven 409 con cada bloqueo', async () => {
  await noJob();
  const codes = (r) => (r.body.blockers ?? []).map((b) => b.code);

  write(repos.board, 'server/package.json', '{"sucio":true}\n');
  let r = await call('POST', '/api/upgrade', { target: LATEST });
  git(['checkout', '--', 'server/package.json'], repos.board);
  assert.equal(r.status, 409);
  assert.deepEqual(codes(r), ['dirty_files']);
  assert.deepEqual(r.body.blockers[0].files, ['server/package.json']);

  git(['checkout', '-b', 'otra'], repos.board);
  r = await call('POST', '/api/upgrade', { target: LATEST });
  git(['checkout', 'main'], repos.board);
  assert.deepEqual(codes(r), ['wrong_branch']);

  tools.missing.add('claude');
  r = await call('POST', '/api/upgrade', { target: LATEST });
  tools.missing.clear();
  assert.deepEqual(codes(r), ['missing_tool']);
  assert.equal(r.body.blockers[0].tool, 'claude');

  registryState.notInstallable = true;
  r = await call('POST', '/api/upgrade', { target: LATEST });
  registryState.notInstallable = false;
  assert.deepEqual(codes(r), ['not_installable']);

  const net = await import('node:net');
  const probe = net.createServer();
  await new Promise((res) => probe.listen(0, '127.0.0.1', res));
  const deadPort = probe.address().port;
  await new Promise((res) => probe.close(res));
  useMachines({ boxUrl: `http://127.0.0.1:${deadPort}` });
  holdBoard();
  try {
    r = await call('POST', '/api/upgrade', { target: LATEST });
    assert.equal(r.status, 409);
    assert.deepEqual(codes(r), ['runner_offline']);
    assert.equal(r.body.blockers[0].machine, 'box');
    assert.equal(upgrade.getUpgradeJob(), null);
    r = await call('POST', '/api/upgrade', { target: LATEST, onlyLaptop: true });
    assert.equal(r.status, 202, '«Solo la portátil» pasa');
    assert.equal(r.body.job.onlyLaptop, true);
    assert.deepEqual(r.body.job.runners, {});
    await call('POST', '/api/upgrade/cancel');
  } finally {
    useMachines();
    dropTasks();
  }
});

test('idleReasons: cada cosa en marcha es un motivo, y un stack arriba solo un aviso', () => {
  dropTasks();
  const now = new Date().toISOString();
  const cases = [
    [{ state: 'fixing' }, /working/],
    [{}, /chat turn/, (t) => { t.chats[0].busy = true; }],
    [{}, /ejecutando un plan/, (t) => { t.chats[0].plan = { status: 'running', tasks: [] }; }],
    [{}, /1 comando/, (t) => { t.chats[0].messages.push({ id: 'a1', role: 'activity', items: [{ kind: 'bash', background: true, status: 'running', command: 'cargo test', startedAt: now }] }); }],
    [{ demoBusy: true }, /demo/],
    [{ qaBusy: true }, /Browser QA/],
    [{ creatingWorktree: true }, /creando el worktree/],
    [{ moving: { from: 'local', to: 'box', step: 'build_target', error: null } }, /moving to another machine/],
    [{ prewarm: { machine: 'box', startedAt: now, endedAt: null } }, /precompilando en box/],
    [{ workPlan: { status: 'running', tasks: [] } }, /plan de trabajo/],
    [{ stack: { status: 'starting', services: {} } }, /stack is being built/],
  ];
  for (const [over, pattern, tweak] of cases) {
    const task = newTask(over);
    tweak?.(task);
    const { reasons, warnings } = upgrade.idleReasons();
    assert.equal(reasons.length, 1, `${pattern}: ${JSON.stringify(reasons)}`);
    assert.equal(reasons[0].issue, task.issue);
    assert.match(reasons[0].text, pattern);
    assert.deepEqual(warnings, []);
    dropTasks();
  }

  newTask({ moving: { from: 'local', to: 'box', step: 'source_git', error: 'push rechazado' } });
  newTask({ prewarm: { machine: 'box', startedAt: now, endedAt: now, ok: true } });
  const stack = newTask({ stack: { status: 'running', services: {} } });
  const { reasons, warnings } = upgrade.idleReasons();
  assert.deepEqual(reasons, [], 'una mudanza fallida y un prewarm terminado no esperan');
  assert.deepEqual(warnings, [{ issue: stack.issue, text: 'el stack de HFS se parará' }]);
  dropTasks();
});

test('login: idleReasons marca la máquina de cada motivo; una mudanza cuenta en las dos', () => {
  dropTasks();
  const t = newTask({ machine: 'box', qaBusy: true });
  const m = newTask({ moving: { from: 'local', to: 'box', step: 'build_target', error: null } });
  const { reasons, warnings } = upgrade.idleReasons();
  assert.equal(reasons.find((r) => r.issue === t.issue).machine, 'box');
  const moving = reasons.find((r) => r.issue === m.issue);
  assert.equal(moving.machine, m.machine ?? 'local');
  assert.deepEqual(moving.machines, ['local', 'box']);
  assert.deepEqual(warnings, []);
  dropTasks();
});

test('idleReasons: a clone running or queued on a machine is a reason; a waiting upgrade refuses new work', async () => {
  dropTasks();
  await noJob();
  const { checkoutHooks, ensureCheckout, resetCheckouts } = await import('../src/checkout.js');
  assert.equal(checkoutHooks.holdsNewWork, upgrade.upgradeHoldsNewWork, 'upgrade.js hands over its guard');
  const savedReadiness = checkoutHooks.readiness;
  let release;
  const hold = new Promise((r) => { release = r; });
  // The box's checkout is there already: only its check is held, and nothing is cloned.
  checkoutHooks.readiness = async () => { await hold; return { ready: true }; };
  try {
    resetCheckouts();
    const job = ensureCheckout('box', 'hfs');
    let { reasons } = upgrade.idleReasons();
    assert.equal(reasons.length, 1, JSON.stringify(reasons));
    assert.equal(reasons[0].machine, 'box');
    assert.equal(reasons[0].project, 'hfs');
    assert.equal(reasons[0].issue, null);
    assert.match(reasons[0].text, /cloning or checking .+ on box/);
    release();
    await job;
    ({ reasons } = upgrade.idleReasons());
    assert.deepEqual(reasons, [], 'a finished job holds nothing');

    // An install waiting its turn behind another one is a reason too.
    let finish;
    const running = new Promise((r) => { finish = r; });
    let installing = false;
    const first = ensureCheckout('box', 'hfs', { install: () => { installing = true; return running; } });
    await waitFor(() => installing, 'the install takes the machine\'s turn');
    const { saveProjects, listProjects } = await import('../src/projects.js');
    const registered = listProjects();
    saveProjects([...registered, { ...registered[0], id: 'second', name: 'second', repo: 'o/second' }]);
    const box = config.machines.box;
    config.machines.box = { ...box, projects: { ...box.projects, second: { repoPath: box.repoPath, worktreeRoot: '/s-wt' } } };
    try {
      const queued = ensureCheckout('box', 'second', { install: async () => {} });
      await waitFor(() => upgrade.idleReasons().reasons.some((r) => /second is waiting for its checkout on box/.test(r.text)), 'the second one queues');
      finish();
      await Promise.all([first, queued]);
    } finally {
      finish();
      config.machines.box = box;
      saveProjects(registered);
    }
    assert.deepEqual(upgrade.idleReasons().reasons, []);

    holdBoard();
    await upgrade.requestUpgrade({ target: LATEST });
    let installed = false;
    await assert.rejects(
      () => ensureCheckout('box', 'hfs', { install: async () => { installed = true; } }),
      /The board is updating/,
    );
    assert.equal(installed, false);
    upgrade.cancelUpgrade();
  } finally {
    release();
    checkoutHooks.readiness = savedReadiness;
    resetCheckouts();
    dropTasks();
  }
});

test('login: bundledCliPath se exporta y apunta al binario del SDK (o a null)', () => {
  const p = upgrade.bundledCliPath();
  assert.ok(p === null || /claude(\.exe)?$/.test(p), String(p));
});

test('login: un login en marcha da 409 a crear, a empezar y a «Actualizar ya»', async () => {
  await noJob();
  holdBoard();
  const saved = upgrade.upgradeHooks.loginRunning;
  try {
    upgrade.upgradeHooks.loginRunning = () => true;
    await assert.rejects(() => upgrade.requestUpgrade({ target: LATEST }), (e) => e.status === 409 && /login/.test(e.message));
    assert.equal(upgrade.getUpgradeJob(), null, 'no se creó ningún job');

    upgrade.upgradeHooks.loginRunning = () => false;
    const job = await upgrade.requestUpgrade({ target: LATEST });
    assert.equal(job.state, 'waiting');

    upgrade.upgradeHooks.loginRunning = () => true;
    assert.equal(await upgrade.startRunning({ now: true }), null, '«ya» tampoco se salta el login');
    await assert.rejects(() => upgrade.upgradeNow(), (e) => e.status === 409 && /login/.test(e.message));
    assert.equal(upgrade.getUpgradeJob().state, 'waiting', 'el job sigue esperando');
  } finally {
    upgrade.upgradeHooks.loginRunning = saved;
    await call('POST', '/api/upgrade/cancel');
    dropTasks();
  }
});

test('dos POST a la vez crean un solo job; el segundo recibe 409 con él', async () => {
  await noJob();
  holdBoard();
  try {
    const [a, b] = await Promise.allSettled([
      upgrade.requestUpgrade({ target: LATEST }, { loopback: true }),
      upgrade.requestUpgrade({ target: LATEST }, { loopback: true }),
    ]);
    assert.equal(a.status, 'fulfilled');
    assert.equal(b.status, 'rejected');
    assert.equal(b.reason.status, 409);
    assert.equal(b.reason.job.id, a.value.id);
    assert.equal(a.value.state, 'waiting');
    assert.deepEqual(a.value.runners.box, { commitBefore: repos.c0, commitAfter: null, cliBefore: WANTED, cliAfter: null });
    assert.deepEqual(a.value.previous, { sdk: CURRENT, cli: WANTED, laptopCli: WANTED });
    const onDisk = JSON.parse(readFileSync(upgrade.jobFile(), 'utf8'));
    assert.equal(onDisk.id, a.value.id);
    assert.equal((await upgrade.startRunning()), null, 'sin «ya», un chat ocupado sigue esperando');
  } finally {
    await call('POST', '/api/upgrade/cancel');
    dropTasks();
  }
});

test('un reinicio aceptado mientras se prepara el job lo rechaza: nunca quedan los dos', async () => {
  await noJob();
  holdBoard();
  const saved = { versions: upgrade.upgradeHooks.laptopVersions, restart: upgrade.upgradeHooks.restartActive };
  try {
    let restart = false;
    upgrade.upgradeHooks.restartActive = () => restart;
    // The restart arrives during the last await before the job is written.
    upgrade.upgradeHooks.laptopVersions = async () => { restart = true; return saved.versions(); };
    await assert.rejects(() => upgrade.requestUpgrade({ target: LATEST }), (e) => e.status === 409 && /restart/.test(e.message));
    assert.equal(upgrade.getUpgradeJob(), null);
  } finally {
    Object.assign(upgrade.upgradeHooks, { laptopVersions: saved.versions, restartActive: saved.restart });
    dropTasks();
  }
});

test('una comprobación colgada no retiene el turno: la petición falla a su tiempo y un reinicio vuelve a poder pasar', async () => {
  await noJob();
  holdBoard();
  const saved = { fetch: upgrade.upgradeHooks.fetchRegistry, ms: upgrade.upgradeHooks.timing.requestCheckMs };
  let release;
  const gate = new Promise((r) => { release = r; });
  try {
    upgrade.upgradeHooks.timing.requestCheckMs = 80;
    upgrade.upgradeHooks.fetchRegistry = async (...a) => { await gate; return saved.fetch(...a); };
    await assert.rejects(() => upgrade.requestUpgrade({ target: LATEST }), /did not respond/);
    assert.equal(upgrade.upgradeRequesting(), false, 'the slot is released when the check gives up');
    assert.equal(upgrade.getUpgradeJob(), null);
  } finally {
    release();
    Object.assign(upgrade.upgradeHooks, { fetchRegistry: saved.fetch });
    upgrade.upgradeHooks.timing.requestCheckMs = saved.ms;
    await upgrade.checkUpgrade({ fresh: true }).catch(() => {});
    dropTasks();
  }
});

test('el primero que llega gana: mientras se prepara el job, un reinicio espera y un reinicio ya activo rechaza al instante', async () => {
  await noJob();
  holdBoard();
  const saved = { versions: upgrade.upgradeHooks.laptopVersions, restart: upgrade.upgradeHooks.restartActive };
  try {
    // An update asked first: while its check runs there is no job yet, but the slot is taken.
    let release;
    const gate = new Promise((r) => { release = r; });
    upgrade.upgradeHooks.laptopVersions = async () => { await gate; return saved.versions(); };
    const first = upgrade.requestUpgrade({ target: LATEST });
    assert.equal(upgrade.upgradeRequesting(), true, 'a restart must see the request');
    release();
    await first;
    assert.equal(upgrade.upgradeRequesting(), false, 'the job holds the slot from here');
    assert.equal(upgrade.getUpgradeJob().state, 'waiting');
    upgrade.cancelUpgrade();
    // A restart asked first: the update is refused at once, before any check.
    upgrade.upgradeHooks.restartActive = () => true;
    let looked = false;
    upgrade.upgradeHooks.laptopVersions = async () => { looked = true; return saved.versions(); };
    await assert.rejects(() => upgrade.requestUpgrade({ target: LATEST }), (e) => e.status === 409 && e.code === 'restart_active');
    assert.equal(looked, false);
    assert.equal(upgrade.upgradeRequesting(), false);
  } finally {
    Object.assign(upgrade.upgradeHooks, { laptopVersions: saved.versions, restartActive: saved.restart });
    dropTasks();
  }
});

test('mientras espera, tick y startChangeRequest no empiezan nada nuevo', async () => {
  await noJob();
  holdBoard();
  const queued = newTask({ classified: true });
  const cr = newTask({ state: 'waiting_approval', changeRequests: [{ reviewId: 77, status: 'pending' }], activeChangeRequest: 77 });
  await upgrade.requestUpgrade({ target: LATEST });
  const savedPath = process.env.PATH;
  const empty = path.join(ROOT, 'empty-bin');
  mkdirSync(empty, { recursive: true });
  try {
    assert.equal(upgrade.upgradeHoldsNewWork(), true);
    delete process.env.HFSMON_NO_AUTOSTART;
    // Nothing reachable on PATH: if a gate leaks, the pipeline dies at its
    // first `gh`, and never touches a network or a repo.
    process.env.PATH = empty;
    pipeline.tick();
    assert.equal(pipeline.isRunning(queued.issue), false, 'tick no arranca la tarea en cola');
    assert.equal(pipeline.startChangeRequest(cr.issue), false);
    assert.equal(pipeline.isRunning(cr.issue), false, 'ni el change request');

    upgrade.cancelUpgrade();
    pipeline.tick();
    assert.equal(pipeline.isRunning(queued.issue), true, 'cancelada, la misma tarea sí arranca');
  } finally {
    process.env.PATH = savedPath;
    process.env.HFSMON_NO_AUTOSTART = '1';
  }
  await waitFor(() => !pipeline.isRunning(queued.issue), 'la tarea arrancada muere en su primer gh');
  dropTasks();
});

test('mientras corre: sendChat contesta sin enviar, las acciones dan 409 y las rutas también', async () => {
  await noJob();
  const task = newTask();
  const chat = task.chats[0];
  const cr = newTask({ changeRequests: [{ reviewId: 78, status: 'pending' }], activeChangeRequest: 78 });
  writeFileSync(upgrade.lockFile(), JSON.stringify({ pid: process.pid }));
  try {
    await jobWith('laptop', { scriptPid: process.pid, step: 'laptop_install' });
    assert.equal(upgrade.upgradeRunning(), true);

    pipeline.sendChat(task.issue, chat.id, 'hola');
    const [asked, answer] = chat.messages.slice(-2);
    assert.equal(asked.role, 'user');
    assert.equal(answer.role, 'assistant');
    assert.match(answer.text, /updating: this message was not sent/);
    assert.equal(chat.busy, false);

    assert.throws(() => pipeline.createChat(task.issue), (e) => e.status === 409 && e.message === 'The board is updating');
    assert.throws(() => pipeline.retry(task.issue), (e) => e.status === 409);
    assert.throws(() => pipeline.startChangeRequest(cr.issue, { force: true }), (e) => e.status === 409);
    assert.equal(pipeline.isRunning(cr.issue), false);

    const blocked = await call('POST', '/api/projects/hfs/tasks/1/retry');
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, 'The board is updating');
    assert.equal(blocked.body.code, 'upgrading', 'the install question tells this refusal apart by its code');
    assert.equal((await call('POST', '/api/settings', {})).status, 200, 'los ajustes siguen');
    assert.equal((await call('GET', '/api/upgrade')).status, 200);
    assert.equal((await call('POST', '/api/upgrade/cancel')).status, 409, 'ya no se cancela');
    assert.equal((await call('POST', '/api/upgrade/now')).status, 409);
    assert.equal((await call('POST', '/api/upgrade', { target: LATEST })).status, 409, 'ni se pide otra');
  } finally {
    rmSync(upgrade.lockFile(), { force: true });
    await noJob();
    dropTasks();
  }
  assert.equal((await call('POST', '/api/projects/hfs/tasks/1/retry')).status, 200, 'sin job, la ruta vuelve a pasar');
});
