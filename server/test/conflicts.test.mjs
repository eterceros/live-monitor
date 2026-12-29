import './isolate.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';
import { execFileSync } from 'node:child_process';

process.env.HFSMON_NO_AUTOSTART = '1';

const { unsafeConflicts, decide, pickToStart, maxParallelOf, maxAttemptsOf, resolutionNotes } = await import('../src/conflicts.js');
const { verifyMergeResolution, rollbackMergeAttempt, resolveRef } = await import('../src/worktree.js');
const { LocalMachine } = await import('../src/machine.js');
const { config } = await import('../src/config.js');
const { store } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
const { saveProjects } = await import('../src/projects.js');
const { keyOf } = await import('../src/keys.js');
const { renderPrompt, ALLOWED } = await import('../src/prompts.js');
const pipeline = await import('../src/pipeline.js');
const { conflictHooks, conflictTick, fixHooks, resolveConflictsWanted, setResolveConflicts, QuotaExhausted } = pipeline;

// --- the pure decisions --------------------------------------------------------

test('unsafeConflicts: lockfiles, migraciones, esquemas y generados necesitan a una persona; el código no', () => {
  const files = ['src/a.rs', 'Cargo.lock', 'web/package-lock.json', 'db/migrations/001_init.sql', 'crates/x/generated/types.ts', 'README.md'];
  assert.deepEqual(unsafeConflicts(files), ['Cargo.lock', 'web/package-lock.json', 'db/migrations/001_init.sql', 'crates/x/generated/types.ts']);
  assert.deepEqual(unsafeConflicts(['src/a.rs', 'src/b.ts']), []);
});

const idle = (over = {}) => ({
  state: 'pr_draft', issue: 1, project: 'p', base: 'main', updatedAt: '2026-01-01T00:00:00Z',
  branchStatus: { conflicts: 2, dirty: 0, mainSha: 'm1', conflictFiles: ['src/a.rs', 'src/b.rs'] },
  conflictRun: null, ...over,
});
const facts = (over = {}) => ({ wanted: true, canAuto: true, held: false, busy: false, dirty: false, mainSha: 'm1', files: ['src/a.rs'], limits: {}, ...over });

test('decide: solo con la tarea quieta; durante una fase espera y no dice nada', () => {
  for (const state of ['pr_draft', 'ready', 'waiting_approval']) assert.equal(decide(idle({ state }), facts()).act, 'resolve', state);
  for (const state of ['fixing', 'testing', 'browser_qa', 'fix_gaps', 'resolving_conflicts', 'error', 'done', 'assigned']) {
    assert.equal(decide(idle({ state }), facts()).act, 'wait', state);
  }
  assert.equal(decide(idle({ branchStatus: { conflicts: 0 } }), facts()).act, 'wait');
  assert.equal(decide(idle(), facts({ busy: true })).act, 'wait', 'un turno de chat en marcha');
  assert.equal(decide(idle(), facts({ wanted: false })).act, 'wait', 'apagado: ni avisa');
});

test('decide: manual, archivos delicados, trabajo sin commitear y el tope de intentos se dejan a una persona, y se dicen una vez', () => {
  assert.deepEqual(decide(idle(), facts({ canAuto: false })), { act: 'skip', reason: 'the task is manual: resolve it yourself or start it from its card', say: true });
  const lock = decide(idle(), facts({ files: ['Cargo.lock', 'src/a.rs'] }));
  assert.equal(lock.act, 'skip');
  assert.match(lock.reason, /Cargo\.lock/);
  assert.match(decide(idle(), facts({ dirty: true })).reason, /uncommitted/);

  const tried = idle({ conflictRun: { status: 'needs_attention', mainSha: 'm1', attempts: 2, reason: 'boom', said: true } });
  const capped = decide(tried, facts());
  assert.equal(capped.act, 'skip');
  assert.equal(capped.say, false, 'ya se dijo contra este origin/main');
  assert.match(capped.reason, /already tried 2 time/);

  const oneLeft = idle({ conflictRun: { status: 'needs_attention', mainSha: 'm1', attempts: 1, said: true } });
  assert.equal(decide(oneLeft, facts()).act, 'resolve', 'el segundo intento todavía cabe');

  const newMain = idle({ conflictRun: { status: 'needs_attention', mainSha: 'm0', attempts: 2, said: true } });
  assert.equal(decide(newMain, facts()).act, 'resolve', 'otro origin/main: la cuenta vuelve a empezar');
});

test('límites: 5 a la vez y 2 intentos por defecto, y la configuración manda', () => {
  assert.equal(maxParallelOf({}), 5);
  assert.equal(maxParallelOf({ maxConflictResolutions: 3 }), 3);
  assert.equal(maxParallelOf({ maxConflictResolutions: 0 }), 5);
  assert.equal(maxAttemptsOf(undefined), 2);
  assert.equal(maxAttemptsOf({ maxConflictAttempts: 4 }), 4);
});

test('pickToStart: nunca más de 5 por proyecto, la cola rellena y cada proyecto cuenta aparte', () => {
  const mk = (project, issue) => ({ project, issue, updatedAt: `2026-01-${String(issue).padStart(2, '0')}T00:00:00Z` });
  const queue = [...Array.from({ length: 8 }, (_, i) => mk('a', i + 1)), mk('b', 20), mk('b', 21)];
  const first = pickToStart(queue, new Map(), 5);
  assert.deepEqual(first.filter((t) => t.project === 'a').map((t) => t.issue), [1, 2, 3, 4, 5], 'las más antiguas primero');
  assert.deepEqual(first.filter((t) => t.project === 'b').map((t) => t.issue), [20, 21], 'el otro proyecto tiene su propio cupo');
  // Tres de las cinco terminan: quedan 2 en vuelo y se rellena hasta 5.
  const rest = queue.filter((t) => !first.includes(t) || t.issue > 2);
  const refill = pickToStart(queue.filter((t) => t.project === 'a' && t.issue > 5), new Map([['a', 2]]), 5);
  assert.deepEqual(refill.map((t) => t.issue), [6, 7, 8], 'tres huecos libres, tres tareas más');
  assert.ok(rest.length > 0);
});

// --- the interruptor -----------------------------------------------------------

test('resolveConflicts: encendido de serie, por proyecto y por tarjeta', () => {
  assert.equal(settings.resolveConflicts, true);
  assert.equal(settings.resolveConflictsFor('cualquiera'), true);
  settings.updateProject('p-off', { resolveConflicts: false });
  assert.equal(settings.resolveConflictsFor('p-off'), false);
  assert.equal(resolveConflictsWanted({ resolveConflicts: 'auto', project: 'p-off' }), false);
  assert.equal(resolveConflictsWanted({ resolveConflicts: 'on', project: 'p-off' }), true);
  assert.equal(resolveConflictsWanted({ resolveConflicts: 'off', project: 'cualquiera' }), false);
  settings.updateProject('p-off', { resolveConflicts: null });
  assert.equal(settings.resolveConflictsFor('p-off'), true);
});

test('el prompt: las variables exactas, sin push y con la salida de emergencia', () => {
  assert.ok(ALLOWED['resolve-conflicts']);
  const out = renderPrompt('resolve-conflicts', {
    issueNumber: 7, issueTitle: 'T', branch: 'feat/7', baseBranch: 'main', behind: 3, conflictCount: 2,
    conflictFiles: '- `a.rs`\n- `b.rs`', processRule: 'p.', shellRule: 's.',
  });
  assert.match(out, /git merge origin\/main/);
  assert.match(out, /No hagas push/);
  assert.match(out, /git merge --abort/);
  assert.match(out, /`a\.rs`/);
});

// --- verification against real git ----------------------------------------------

const M = new LocalMachine('test');
function repo() {
  const root = tempDir('hfsmon-conflicts-');
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const other = path.join(root, 'other');
  const git = (args, cwd) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe' }).toString();
  mkdirSync(origin);
  git(['init', '--bare', '-b', 'main', '.'], origin);
  git(['clone', origin, work], root);
  const setup = (dir) => { for (const [k, v] of [['user.email', 't@e.com'], ['user.name', 'T'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(['config', k, v], dir); };
  setup(work);
  writeFileSync(path.join(work, 'shared.txt'), 'uno\ndos\ntres\n');
  git(['add', '.'], work);
  git(['commit', '-m', 'seed'], work);
  git(['push', '-u', 'origin', 'main'], work);
  git(['clone', origin, other], root);
  setup(other);
  git(['checkout', '-b', 'feat/x'], work);
  writeFileSync(path.join(work, 'shared.txt'), 'uno\nDOS DE LA RAMA\ntres\n');
  git(['commit', '-am', 'mine'], work);
  writeFileSync(path.join(other, 'shared.txt'), 'uno\nDOS DE MAIN\ntres\n');
  git(['commit', '-am', 'theirs'], other);
  git(['push', 'origin', 'main'], other);
  git(['fetch', 'origin'], work);
  return { work, git: (a) => git(a, work), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('verifyMergeResolution: un merge bien resuelto pasa; marcadores, merge a medias o sin commit, no', async () => {
  const r = repo();
  try {
    const headBefore = await resolveRef(M, r.work, 'HEAD');
    const mainSha = await resolveRef(M, r.work, 'origin/main');
    const files = ['shared.txt'];

    // Nothing done yet: no merge commit.
    let v = await verifyMergeResolution(M, r.work, { headBefore, mainSha, files });
    assert.equal(v.ok, false);
    assert.match(v.problems.join(';'), /no merge commit/);

    // Half-done merge (conflicted, uncommitted).
    assert.throws(() => r.git(['merge', 'origin/main']));
    v = await verifyMergeResolution(M, r.work, { headBefore, mainSha, files });
    assert.equal(v.ok, false);
    assert.match(v.problems.join(';'), /half-done/);

    // Committed with the markers still inside.
    r.git(['add', '.']);
    r.git(['commit', '--no-edit']);
    v = await verifyMergeResolution(M, r.work, { headBefore, mainSha, files });
    assert.equal(v.ok, false);
    assert.match(v.problems.join(';'), /conflict markers/);

    // Put back where it was, then do it properly.
    assert.equal(await rollbackMergeAttempt(M, r.work, headBefore), true);
    assert.equal(await resolveRef(M, r.work, 'HEAD'), headBefore, 'la rama vuelve a donde estaba');
    assert.throws(() => r.git(['merge', 'origin/main']));
    writeFileSync(path.join(r.work, 'shared.txt'), 'uno\nLAS DOS\ntres\n');
    r.git(['add', '.']);
    r.git(['commit', '--no-edit']);
    v = await verifyMergeResolution(M, r.work, { headBefore, mainSha, files });
    assert.deepEqual(v, { ok: true, problems: [] });
  } finally { r.cleanup(); }
});

test('rollbackMergeAttempt aborta un merge a medias y deja el árbol limpio', async () => {
  const r = repo();
  try {
    const headBefore = await resolveRef(M, r.work, 'HEAD');
    assert.throws(() => r.git(['merge', 'origin/main']));
    assert.equal(await rollbackMergeAttempt(M, r.work, headBefore), true);
    assert.equal(r.git(['status', '--porcelain']).trim(), '');
    assert.equal(await resolveRef(M, r.work, 'HEAD'), headBefore);
  } finally { r.cleanup(); }
});

// --- the flow, with fakes -----------------------------------------------------------

const entries = () => [
  { id: 'plain', name: 'plain', repoPath: config.project.repoPath, worktreeRoot: config.project.worktreeRoot, repo: 'eterceros/plain', assignee: config.github.assignee, reviewer: null, overrides: { e2e: null, stack: null } },
];
const realHooks = { ...conflictHooks };
const realRun = fixHooks.runClaude;
const savedLimits = config.limits;
before(() => {
  saveProjects(entries());
  settings.update({ autoStart: false });
  // One attempt per origin/<base>, so a failed run is not retried at once and the tests read one run each.
  config.limits = { ...savedLimits, maxConflictAttempts: 1 };
});
after(() => { Object.assign(conflictHooks, realHooks); fixHooks.runClaude = realRun; config.limits = savedLimits; saveProjects(entries()); });

let n = 9700;
function taskOf(fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'plain');
  task.worktreePath = `/wt/${n}`;
  task.branch = `fix/${n}-thing`;
  task.chats[0].sessionId = 'fix-session';
  return Object.assign(task, { state: 'pr_draft', resolveConflicts: 'on', branchStatus: { behind: 1, unpushed: 0, dirty: 0, conflicts: 2, mainSha: 'm1', conflictFiles: ['src/a.rs', 'src/b.rs'] } }, fields);
}

/** The git and the session as scripted fakes; `calls` records what ran, in order. */
function fakes({ verifyOk = true, testFails = false, pushFails = false, quota = false, clean = false, same = false, message = 'Merge origin/main into fix/x\n' } = {}) {
  const calls = [];
  conflictHooks.isProjectWorktree = async () => true;
  conflictHooks.resolveRef = async () => 'm1';
  conflictHooks.analyzeMerge = async () => ({ mainSha: 'm1', behind: 1, clean, conflicts: clean ? [] : ['src/a.rs', 'src/b.rs'] });
  conflictHooks.mergeBlockers = async () => ({ blocked: false });
  conflictHooks.getIssue = async (issue) => ({ number: issue, title: 'Issue', body: 'x' });
  let head = 'h0';
  conflictHooks.headCommit = async () => head;
  fixHooks.runClaude = async (o) => { calls.push(['session', o.prompt.includes('git merge origin/main'), o.resume]); head = 'h1'; return { ok: true, resultText: 'listo', sessionId: 'fix-session', toolCounts: {}, quota }; };
  conflictHooks.verify = async () => { calls.push(['verify']); return verifyOk ? { ok: true, problems: [] } : { ok: false, problems: ['conflict markers are still in: a.rs'] }; };
  conflictHooks.sameTree = async () => same;
  conflictHooks.testPhase = async (t) => { calls.push(['test', t.e2ePassedAt]); if (testFails) throw new Error('The e2e tests still fail after 3 attempts'); };
  conflictHooks.push = async () => { calls.push(['push']); if (pushFails) throw new Error('rejected'); };
  conflictHooks.rollback = async (_m, _c, before) => { calls.push(['rollback', before]); head = before; return true; };
  conflictHooks.mergeMessage = async () => message;
  return calls;
}

const until = async (what, ok) => {
  for (const end = Date.now() + 60_000; !ok(); await new Promise((r) => setTimeout(r, 5))) assert.ok(Date.now() < end, `never happened: ${what}`);
};
/** The board ticks in the same step in which a resolution ends: a second one started there keeps the state, and is waited for too. */
const settled = async (task) => {
  await until('the resolution ends', () => task.state !== 'resolving_conflicts');
  await new Promise((r) => setTimeout(r, 30));
};
/** `settled`, and then the tick that follows the new measurement, which finds no worktree. */
const settledAndMeasured = async (task) => {
  await settled(task);
  await until('the branch is measured again', () => task.branchStatus === null);
  conflictTick();
  assert.notEqual(task.state, 'resolving_conflicts', 'the tick after the measurement starts nothing');
};
const chatOf = (task) => task.chats[0].messages.filter((m) => m.role === 'assistant').map((m) => m.text ?? m.content ?? '');
const withAutostart = async (fn) => {
  process.env.HFSMON_NO_AUTOSTART = '0';
  try { return await fn(); } finally { process.env.HFSMON_NO_AUTOSTART = '1'; }
};

test('flujo feliz: sesión, verificación, tests acotados, push y la tarea vuelve a su estado', async () => {
  const task = taskOf();
  const calls = fakes();
  await withAutostart(async () => {
    conflictTick();
    assert.equal(task.state, 'resolving_conflicts', 'se reclama al instante, antes de la primera espera');
    await settled(task);
  });
  assert.deepEqual(calls.map((c) => c[0]), ['session', 'verify', 'test', 'push']);
  assert.deepEqual(calls[0], ['session', true, 'fix-session'], 'reanuda la sesión del fix con las instrucciones del merge');
  assert.equal(calls[2][1], null, 'e2ePassedAt se invalidó antes de volver a probar');
  assert.equal(task.state, 'pr_draft');
  assert.equal(task.conflictRun.status, 'resolved');
  assert.equal(task.e2ePassedAt, 'h1');
  assert.ok(chatOf(task).some((m) => /Resolved the conflict/.test(m)));
});

test('una resolución que no pasa la verificación se deshace: sin tests, sin push, y se dice por qué', async () => {
  const task = taskOf({ state: 'waiting_approval' });
  const calls = fakes({ verifyOk: false });
  await withAutostart(async () => { conflictTick(); await settled(task); });
  assert.deepEqual(calls.map((c) => c[0]), ['session', 'verify', 'rollback']);
  assert.deepEqual(calls[2], ['rollback', 'h0']);
  assert.equal(task.state, 'waiting_approval', 'vuelve al estado en que esperaba');
  assert.equal(task.conflictRun.status, 'needs_attention');
  assert.match(task.conflictRun.reason, /conflict markers/);
  assert.ok(chatOf(task).some((m) => /could not resolve/.test(m)));
});

test('tests en rojo tras resolver: se deshace y no se sube nada', async () => {
  const task = taskOf({ state: 'ready' });
  const calls = fakes({ testFails: true });
  await withAutostart(async () => { conflictTick(); await settled(task); });
  assert.deepEqual(calls.map((c) => c[0]), ['session', 'verify', 'test', 'rollback']);
  assert.equal(task.state, 'ready');
  assert.match(task.conflictRun.reason, /still fail/);
});

test('el merge deja la rama idéntica a main: ni tests ni push, se deshace y se dice (EHR #686)', async () => {
  const task = taskOf({ state: 'pr_draft' });
  const calls = fakes({ same: true });
  await withAutostart(async () => { conflictTick(); await settled(task); });
  assert.deepEqual(calls.map((c) => c[0]), ['session', 'verify', 'rollback'], 'sin suite que solo diría «nothing changed», y sin push');
  assert.deepEqual(calls[2], ['rollback', 'h0']);
  assert.equal(task.state, 'pr_draft');
  assert.equal(task.conflictRun.status, 'already_in_base');
  assert.match(task.conflictRun.reason, /already there/);
  assert.ok(chatOf(task).some((m) => /already in origin\/main/.test(m)), 'la tarjeta lo cuenta');
  assert.notEqual(task.state, 'fixing');
});

test('sameTree con git de verdad: tomar todo lo de main deja la rama idéntica; conservar lo suyo, no', async () => {
  const r = repo();
  try {
    const mainSha = await resolveRef(M, r.work, 'origin/main');
    assert.equal(await realHooks.sameTree(M, r.work, mainSha), false, 'antes del merge la rama tiene su propio cambio');
    assert.throws(() => r.git(['merge', 'origin/main']));
    r.git(['checkout', '--ours', 'shared.txt']);
    r.git(['add', 'shared.txt']);
    r.git(['commit', '--no-edit']);
    assert.equal(await realHooks.sameTree(M, r.work, mainSha), false, 'resuelto a favor de la rama: sigue aportando');
    r.git(['reset', '--hard', 'HEAD~1']);
    assert.throws(() => r.git(['merge', 'origin/main']));
    r.git(['checkout', '--theirs', 'shared.txt']);
    r.git(['add', 'shared.txt']);
    r.git(['commit', '--no-edit']);
    assert.equal(await realHooks.sameTree(M, r.work, mainSha), true, 'resuelto a favor de main: la rama no aporta nada');
  } finally { r.cleanup(); }
});

test('decide: lo que ya está en este origin/main no se vuelve a intentar, pero otro origin/main sí', () => {
  const landed = idle({ conflictRun: { status: 'already_in_base', mainSha: 'm1', attempts: 1, reason: 'after merging origin/main the branch adds nothing: its work is already there', said: true } });
  const again = decide(landed, facts());
  assert.equal(again.act, 'skip');
  assert.equal(again.say, false, 'ya se dijo');
  assert.match(again.reason, /already there/);
  assert.equal(decide(idle({ conflictRun: { ...landed.conflictRun, mainSha: 'm0' } }), facts()).act, 'resolve', 'otro origin/main: se mira de nuevo');
});

test('decide: un conflicto contra el origin/main que ya se mezcló es una medición vieja: espera, sin resolver ni avisar', () => {
  const merged = idle({ conflictRun: { status: 'resolved', mainSha: 'm1', attempts: 1, said: true } });
  assert.deepEqual(decide(merged, facts()), { act: 'wait' });
  assert.equal(decide(idle({ conflictRun: { ...merged.conflictRun, mainSha: 'm0' } }), facts()).act, 'resolve', 'otro origin/main: se resuelve');
  assert.equal(decide(idle({ conflictRun: { status: 'gone', mainSha: 'm1', attempts: 1, said: true } }), facts()).act, 'resolve',
    '«ya no estaba» no mezcló nada: un commit nuevo de la rama sí puede chocar con ese origin/main');
});

test('la suite de la resolución deja la tarjeta en «fixing» y falla: vuelve a su estado, sin fase ni fantasma (EHR #686)', async () => {
  const task = taskOf({ state: 'pr_draft', issueClosed: true });
  fakes();
  // The repair loop of the real suite moves the card to `fixing` and then throws
  // (the fix session ended without committing: the work is already in main).
  conflictHooks.testPhase = async (t) => {
    store.setState(t, 'fixing');
    t.phase = 'fixing';
    throw new Error('The fix session ended without committing: the branch is the same as origin/main');
  };
  await withAutostart(async () => {
    conflictTick();
    // Only when it ends does it put back the state and the `phase`, in one step.
    await until('the resolution ends', () => !['resolving_conflicts', 'fixing'].includes(task.state));
  });
  assert.equal(task.state, 'pr_draft', 'no se queda en un estado activo sin nadie que corra');
  assert.equal(task.phase, null, 'la fase que dejó la ronda de reparación se va con ella');
  assert.equal(task.conflictRun.status, 'needs_attention');
  // With the ghost gone, the closed issue settles the card like any other idle one.
  assert.equal(pipeline.completeOnIssueClosed(task), 'done');
  assert.equal(task.state, 'done');
});

test('un push rechazado también deshace', async () => {
  const task = taskOf();
  const calls = fakes({ pushFails: true });
  await withAutostart(async () => { conflictTick(); await settled(task); });
  assert.equal(calls.at(-1)[0], 'rollback');
  assert.equal(task.conflictRun.status, 'needs_attention');
});

test('un conflicto que ya no existe: no hay sesión y la tarea vuelve a su estado', async () => {
  const task = taskOf();
  const calls = fakes({ clean: true });
  await withAutostart(async () => { conflictTick(); await settled(task); });
  assert.deepEqual(calls, []);
  assert.equal(task.state, 'pr_draft');
  assert.equal(task.conflictRun.status, 'gone');
});

test('sin cuota la sesión no cuenta como intento y la tarea sigue en espera', async () => {
  const task = taskOf();
  fakes({ quota: true });
  // The real hold stops `conflictTick`; here the fake does it, or the run would repeat.
  const quotaRun = fixHooks.runClaude;
  fixHooks.runClaude = async (o) => { task.resolveConflicts = 'off'; return quotaRun(o); };
  await withAutostart(async () => { conflictTick(); await settled(task); });
  assert.equal(task.conflictRun.status, 'waiting_quota');
  assert.equal(task.conflictRun.attempts, 0);
  assert.equal(task.state, 'pr_draft');
  assert.ok(QuotaExhausted);
});

test('manual, apagado y lockfiles: no se lanza ninguna sesión', async () => {
  const manual = taskOf({ mode: 'manual' });
  const off = taskOf({ resolveConflicts: 'off' });
  const lock = taskOf({ branchStatus: { behind: 1, unpushed: 0, dirty: 0, conflicts: 1, mainSha: 'm1', conflictFiles: ['package-lock.json'] } });
  const calls = fakes();
  await withAutostart(async () => { conflictTick(); await new Promise((r) => setTimeout(r, 60)); });
  assert.deepEqual(calls, [], 'nada corrió');
  for (const t of [manual, off, lock]) assert.equal(t.state, 'pr_draft');
  assert.equal(manual.conflictRun?.status, 'skipped');
  assert.equal(lock.conflictRun?.status, 'skipped');
  assert.equal(off.conflictRun, null, 'apagado no avisa: no es asunto del tablero');
  assert.ok(chatOf(lock).some((m) => /left to you/.test(m)));
  // Once per origin/<base>: a second tick says nothing new.
  const before = chatOf(lock).length;
  await withAutostart(async () => { conflictTick(); await new Promise((r) => setTimeout(r, 30)); });
  assert.equal(chatOf(lock).length, before);
});

test('nunca más de 5 resoluciones a la vez en un proyecto; las demás esperan en cola', async () => {
  // Park every session until released, so the in-flight count can be read.
  const release = [];
  fakes();
  fixHooks.runClaude = (o) => new Promise((resolve) => release.push(() => resolve({ ok: true, resultText: '', sessionId: 'fix-session', toolCounts: {}, quota: false })));
  const tasks = Array.from({ length: 8 }, () => taskOf());
  await withAutostart(async () => {
    conflictTick();
    const resolving = () => tasks.filter((t) => t.state === 'resolving_conflicts').length;
    assert.equal(resolving(), 5, 'cinco en vuelo, tres en cola');
    // The test hooks answer instantly once released; finish three and the queue refills to five.
    await until('five sessions', () => release.length === 5);
    for (const t of release.splice(0, 3)) t();
    await until('three more sessions', () => release.length === 5);
    assert.equal(resolving(), 5, 'rellena hasta cinco');
    await until('all resolved', () => {
      assert.ok(resolving() <= 5, 'nunca más de cinco');
      for (const t of release.splice(0)) t();
      return resolving() === 0;
    });
  });
  assert.ok(tasks.every((t) => t.state === 'pr_draft'));
  assert.ok(tasks.every((t) => t.conflictRun.status === 'resolved'));
});

test('setResolveConflicts valida el modo', () => {
  const task = taskOf();
  assert.equal(setResolveConflicts(keyOf(task), 'off'), 'off');
  assert.throws(() => setResolveConflicts(keyOf(task), 'quizá'), /auto, on or off/);
});

test('resolutionNotes: las líneas bajo el asunto del merge, sin trailers, comentarios ni líneas vacías', () => {
  const msg = "Merge origin/main into fix/1-x\n\n- src/a.rs: kept both the new retry and main's timeout\n# Conflicts:\n#\tsrc/a.rs\n- src/b.rs: took main's rename, re-applied our call\n\nCo-Authored-By: Claude <x@y>\n";
  assert.deepEqual(resolutionNotes(msg), ["- src/a.rs: kept both the new retry and main's timeout", "- src/b.rs: took main's rename, re-applied our call"]);
  assert.deepEqual(resolutionNotes('Merge origin/main into fix/1-x\n'), [], 'solo el asunto: nada que enseñar');
  assert.deepEqual(resolutionNotes(null), []);
  assert.equal(resolutionNotes(`s\n- ${'x'.repeat(400)}`)[0].length, 300, 'una línea se recorta');
});

test('el prompt pide el mensaje del merge en inglés, una línea por archivo en conflicto', () => {
  const vars = Object.fromEntries(ALLOWED['resolve-conflicts'].map((k) => [k, k === 'baseBranch' ? 'main' : k === 'branch' ? 'fix/1-x' : `<${k}>`]));
  const text = renderPrompt('resolve-conflicts', vars);
  assert.ok(text.includes('Merge origin/main into fix/1-x'));
  assert.ok(text.includes('**en inglés**'));
  assert.ok(text.includes('- <ruta>: <cómo lo resolviste>'));
  assert.ok(!text.includes('con el mensaje que git propone'));
});

test('si el commit del merge explica cada archivo, el chat, el log y la resolución lo dicen', async () => {
  const task = taskOf();
  fakes({ message: "Merge origin/main into fix/x\n\n- src/a.rs: kept both changes\n- src/b.rs: took main's version of the helper, our call adapted\n" });
  await withAutostart(async () => { conflictTick(); await settled(task); });
  assert.equal(task.conflictRun.status, 'resolved');
  assert.deepEqual(task.conflictRun.notes, ['- src/a.rs: kept both changes', "- src/b.rs: took main's version of the helper, our call adapted"]);
  const chat = chatOf(task).find((m) => m.includes('Resolved the conflict'));
  assert.ok(chat.includes('- src/a.rs: kept both changes'), chat);
  assert.ok(chat.includes("took main's version of the helper"), chat);
});

test('con solo el asunto en el commit del merge, el chat sigue con la lista de archivos', async () => {
  const task = taskOf();
  fakes();
  await withAutostart(async () => { conflictTick(); await settled(task); });
  assert.deepEqual(task.conflictRun.notes, []);
  assert.ok(chatOf(task).find((m) => m.includes('Resolved the conflict')).includes('- `src/a.rs`\n- `src/b.rs`'));
});

// The measurement that raised a resolution is stale once the resolution ends,
// whatever it ended in; the tick that runs right after must not start a second
// one on it. With one attempt allowed (as above) the cap hid this, so these use two.
const withTwoAttempts = async (fn) => {
  const saved = config.limits;
  config.limits = { ...saved, maxConflictAttempts: 2 };
  try { return await fn(); } finally { config.limits = saved; }
};
const runsOf = (calls) => calls.filter((c) => c[0] === 'session').length;

test('después de resolver, el tick que sigue no arranca otra resolución sobre la medición vieja', async () => {
  const task = taskOf();
  const calls = fakes();
  await withTwoAttempts(() => withAutostart(async () => { conflictTick(); await settledAndMeasured(task); }));
  assert.equal(runsOf(calls), 1, calls.map((c) => c[0]).join(','));
  assert.equal(task.conflictRun.status, 'resolved');
  assert.equal(task.conflictRun.attempts, 1, 'una resolución que salió bien no gasta el segundo intento');
  assert.equal(task.branchStatus?.conflicts ?? 0, 0, 'la medición vieja ya no dice que hay conflicto');
});

test('si el conflicto ya no está, la tarjeta no salta otra vez a resolver', async () => {
  const task = taskOf();
  const states = [];
  let analyses = 0;
  fakes({ clean: true });
  const analyze = conflictHooks.analyzeMerge;
  conflictHooks.analyzeMerge = async (...a) => { analyses += 1; return analyze(...a); };
  const setState = store.setState.bind(store);
  store.setState = (t, s, ...rest) => { if (t === task) states.push(s); return setState(t, s, ...rest); };
  try {
    await withTwoAttempts(() => withAutostart(async () => { conflictTick(); await settledAndMeasured(task); }));
  } finally { store.setState = setState; }
  assert.equal(analyses, 1, 'se miró una sola vez');
  assert.deepEqual(states, ['resolving_conflicts', 'pr_draft'], 'una ida y una vuelta, no un vaivén');
  assert.equal(task.conflictRun.status, 'gone');
  assert.equal(task.branchStatus?.conflicts ?? 0, 0);
});

test('un intento que falla se reintenta después de medir de nuevo, no sobre la medición vieja', async () => {
  const task = taskOf();
  const calls = fakes({ verifyOk: false });
  await withTwoAttempts(() => withAutostart(async () => { conflictTick(); await settledAndMeasured(task); }));
  assert.equal(runsOf(calls), 1, 'no arranca el segundo intento en el mismo instante');
  assert.equal(task.conflictRun.status, 'needs_attention');
  assert.equal(task.conflictRun.attempts, 1);
  // A new measurement that still finds the conflict (what the forced refresh does) gets the second attempt.
  task.branchStatus = { behind: 1, unpushed: 0, dirty: 0, conflicts: 2, mainSha: 'm1', conflictFiles: ['src/a.rs', 'src/b.rs'] };
  await withTwoAttempts(() => withAutostart(async () => { conflictTick(); await settledAndMeasured(task); }));
  assert.equal(runsOf(calls), 2, 'el segundo intento, tras medir de nuevo');
  assert.equal(task.conflictRun.attempts, 2);
});
