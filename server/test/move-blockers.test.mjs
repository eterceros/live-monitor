// Moving a task between two machines: what blocks a move, restoring sessions, and the build that warms the target.
// Set-up and helpers: `move-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  git, ROOT, HOME, move, store, config, machines, worktreePathFor, w, realReadiness, nextNumber,
  taskOnLocal, fakeTranscript, moveAndWait,
} from './move-world.mjs';

test('un destino que no contesta y uno cuyo git worktree list falla son un bloqueo cada uno, no un cuelgue ni una excepción', async () => {
  const task = await taskOnLocal('inalcanzable', { sessionId: null });
  const original = config.machines;
  const { probeMs } = move.moveHooks;
  const ready = move.moveHooks.assertMachineReady;
  config.machines = {
    ...original,
    // A checkout whose .git is not a repository: it is there, but git cannot list its worktrees.
    ghost: { ...original.box, repoPath: path.join(ROOT, 'roto') },
    // No checkout at all: the project was never put on that machine.
    vacio: { ...original.box, repoPath: path.join(ROOT, 'no-existe') },
    mute: { ...original.box },
  };
  mkdirSync(path.join(ROOT, 'roto', '.git'), { recursive: true });
  move.moveHooks.probeMs = 2000;
  move.moveHooks.assertMachineReady = (m) => (m.name === 'mute' ? new Promise(() => {}) : ready(m));
  try {
    const started = Date.now();
    const mute = await move.moveBlockers(task, 'mute');
    assert.ok(Date.now() - started < 15_000, 'la espera tiene tope');
    assert.ok(mute.some((b) => b.code === 'target_unreachable'), JSON.stringify(mute));

    const ghost = await move.moveBlockers(task, 'ghost');
    assert.match(ghost.find((b) => b.code === 'target_git')?.text ?? '', /worktree list/, JSON.stringify(ghost));

    // Not authorised there: that is the blocker, instead of the Prepare one.
    const unasked = await move.moveBlockers(task, 'vacio');
    assert.ok(unasked.some((b) => b.code === 'project_not_authorised' && /authorise/.test(b.text)), JSON.stringify(unasked));
    assert.ok(!unasked.some((b) => b.code === 'project_not_prepared'), JSON.stringify(unasked));

    const { setMachineAuthorised } = await import('../src/projects.js');
    setMachineAuthorised(task.project, 'vacio', true);
    const vacio = await move.moveBlockers(task, 'vacio');
    const missing = vacio.find((b) => b.code === 'project_not_prepared')?.text ?? '';
    assert.match(missing, /not on vacio yet.*Use Prepare/, JSON.stringify(vacio));
    assert.doesNotMatch(missing, /bootstrap/);
  } finally {
    config.machines = original;
    move.moveHooks.probeMs = probeMs;
    move.moveHooks.assertMachineReady = ready;
  }
});

test('a checkout on the target that is not ready is its own blocker, and is left untouched', async () => {
  const task = await taskOnLocal('not-ready', { sessionId: null });
  const original = config.machines;
  const stub = move.moveHooks.checkoutReadiness;
  const half = path.join(ROOT, 'half');
  mkdirSync(half, { recursive: true });
  writeFileSync(path.join(half, 'keep.txt'), 'mine\n');
  // `other` is `box` under a name whose readiness nothing has cached yet.
  config.machines = { ...original, half: { ...original.box, repoPath: half }, other: { ...original.box } };
  move.moveHooks.checkoutReadiness = realReadiness;
  try {
    // A directory without .git: there is something there, so it is not "not prepared".
    const incomplete = await move.moveBlockers(task, 'half');
    assert.match(incomplete.find((b) => b.code === 'checkout_not_ready')?.text ?? '',
      /on half is not ready: .*left untouched/, JSON.stringify(incomplete));
    assert.ok(!incomplete.some((b) => b.code === 'project_not_prepared'), JSON.stringify(incomplete));
    assert.equal(readFileSync(path.join(half, 'keep.txt'), 'utf8'), 'mine\n');

    // A real checkout whose origin is not the project's repository.
    const foreign = await move.moveBlockers(task, 'other');
    assert.match(foreign.find((b) => b.code === 'checkout_not_ready')?.text ?? '', /origin/, JSON.stringify(foreign));

    // Not ready is not remembered; ready is, so the polling dialog does not fetch every time.
    let asked = 0;
    let answer = { ready: false, code: 'base_missing', reason: 'origin/main does not resolve' };
    move.moveHooks.checkoutReadiness = async () => { asked += 1; return answer; };
    await move.moveBlockers(task, 'other');
    answer = { ready: true };
    const fixed = await move.moveBlockers(task, 'other');
    assert.ok(!fixed.some((b) => b.code === 'checkout_not_ready'), JSON.stringify(fixed));
    await move.moveBlockers(task, 'other');
    assert.equal(asked, 2);
  } finally {
    config.machines = original;
    move.moveHooks.checkoutReadiness = stub;
  }
});

test('a stalled checkout check does not hold the dialog: it says so, the next polls join it, and the answer shows', async () => {
  const task = await taskOnLocal('stalled', { sessionId: null });
  const original = config.machines;
  const stub = move.moveHooks.checkoutReadiness;
  const { probeMs } = move.moveHooks;
  config.machines = { ...original, stalled: { ...original.box } };
  const asked = [];
  let answer;
  const answered = new Promise((r) => { answer = r; });
  move.moveHooks.checkoutReadiness = (m, options) => { asked.push(options); return answered; };
  move.moveHooks.probeMs = 400;   // also the leash of the other probes of this runner
  try {
    for (let poll = 0; poll < 2; poll += 1) {
      const started = Date.now();
      const blockers = await move.moveBlockers(task, 'stalled');
      assert.ok(Date.now() - started < 5000);
      assert.ok(blockers.some((b) => b.code === 'checkout_checking'), JSON.stringify(blockers));
    }
    assert.equal(asked.length, 1, 'one check, joined by the polls');
    assert.equal(asked[0].fetchTimeoutMs, 2 * 60_000, 'the fetch has its own, shorter limit here');
    answer({ ready: false, code: 'fetch_failed', reason: 'git fetch failed (exit -2): timed out' });
    await new Promise((r) => setTimeout(r, 20));
    const after = await move.moveBlockers(task, 'stalled');
    assert.match(after.find((b) => b.code === 'checkout_not_ready')?.text ?? '', /timed out/, JSON.stringify(after));
    assert.equal(asked.length, 1, 'the answer the dialog had stopped waiting for is the one shown');
  } finally {
    answer({ ready: true });
    config.machines = original;
    move.moveHooks.checkoutReadiness = stub;
    move.moveHooks.probeMs = probeMs;
  }
});

test('restaurar sesiones: un fork toma la de su padre aunque vaya antes que él, y sin home no se pierde ninguna', async () => {
  const { addChatTo } = await import('../src/chats.js');
  const n = nextNumber();
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  task.machine = 'local';
  task.branch = `feat/${n}-forks`;
  const principal = task.chats[0];
  const grandchild = addChatTo(task, { title: 'nieto' });   // listed before its parent on purpose
  const child = addChatTo(task, { title: 'hijo', forkedFrom: principal.id });
  grandchild.forkedFrom = child.id;
  const orphan = addChatTo(task, { title: 'huérfano', forkedFrom: 'no-existe' });
  task.places = {
    box: {
      worktreePath: null,
      sessions: {
        [principal.id]: 'sp',
        [child.id]: { forkFrom: 'perdida' },
        [grandchild.id]: { forkFrom: 'perdida-2' },
        [orphan.id]: { forkFrom: 'perdida-3' },
      },
      at: new Date().toISOString(),
    },
  };
  fakeTranscript('box', worktreePathFor(machines().box, task.branch), 'sp');

  principal.sessionId = 'la-de-local';
  const homeOf = move.moveHooks.homeOf;
  move.moveHooks.homeOf = async (m) => (m.name === 'box' ? null : HOME[m.name]);
  try {
    await assert.rejects(move.restoreSessions(task, 'box'), /could not read its home/);
  } finally {
    move.moveHooks.homeOf = homeOf;
  }
  assert.equal(principal.sessionId, 'la-de-local', 'sin saber dónde mirar, nada se anula');

  const restored = await move.restoreSessions(task, 'box');
  assert.deepEqual([principal.sessionId, principal.forkPending], ['sp', false]);
  assert.deepEqual([child.sessionId, child.forkPending], ['sp', true], 'el fork parte de la sesión de su padre allí');
  assert.deepEqual([grandchild.sessionId, grandchild.forkPending], ['sp', true], 'y el fork del fork, aunque vaya antes');
  assert.deepEqual([orphan.sessionId, orphan.forkPending], [null, false]);
  assert.deepEqual([...restored].sort(), [principal.id, child.id, grandchild.id].sort());
});

test('precalentar: cargo build en el destino, log con cuentagotas, y la siguiente mudanza lo mata por pid', async () => {
  const { EventEmitter } = await import('node:events');
  const task = await taskOnLocal('prewarm', { sessionId: null });
  const box = machines().box;
  const spawned = [];
  const killedPids = [];
  const handles = [];
  box.daemon.spawn = (bin, opts) => {
    const handle = new EventEmitter();
    handle.pid = 4242 + handles.length;
    handle.kills = 0;
    handle.kill = () => { handle.kills += 1; };
    handles.push(handle);
    spawned.push({ bin, ...opts });
    return handle;
  };
  box.daemon.kill = async (pid) => { killedPids.push(pid); };

  assert.equal(await moveAndWait(task, { to: 'box' }), null, 'precalentar va marcado por defecto');
  assert.deepEqual(spawned, [{ bin: 'cargo', cwd: task.worktreePath, args: ['build'] }]);
  assert.equal(task.prewarm.machine, 'box');
  assert.equal(task.prewarm.endedAt, null);
  assert.equal(task.prewarm.ok, null);

  const [first] = handles;
  const logged = task.log.length;
  for (let i = 1; i <= 120; i += 1) first.emit('line', `Compiling crate-${i}`);
  assert.equal(task.log.slice(logged).filter((l) => /^cargo build:/.test(l.line)).length, 2, 'una línea de cada 50');
  assert.equal(move.startPrewarm(task, 'box', task.worktreePath), null, 'uno en marcha no se duplica');
  assert.equal(spawned.length, 1);

  assert.equal(await moveAndWait(task, { to: 'local', prewarm: false }), null);
  assert.deepEqual(killedPids, [4242], 'el árbol entero, por pid');
  assert.equal(first.kills, 1, 'y el kill del handle de reserva');
  assert.equal(task.prewarm.ok, null);
  const { endedAt } = task.prewarm;
  assert.ok(endedAt, 'cerrado sin esperar a un exit que puede no llegar');
  first.emit('exit', null);
  assert.equal(task.prewarm.endedAt, endedAt, 'el exit tardío no reescribe nada');

  const done = move.startPrewarm(task, 'box', '/wt');
  done.emit('exit', 0);
  assert.equal(task.prewarm.ok, true);
  const broken = move.startPrewarm(task, 'box', '/wt');
  broken.emit('line', 'error[E0308]: mismatched types');
  broken.emit('exit', 101);
  assert.equal(task.prewarm.ok, false);
  assert.ok(task.log.some((l) => l.line === 'error[E0308]: mismatched types'), 'el final de la salida va al log');
});

test('bloqueos: chat trabajando, subagente, servidor con su taskId, rama en un worktree ajeno y tarea sin rama; todos a la vez', async () => {
  const task = await taskOnLocal('bloqueos');
  const chat = task.chats[0];
  const now = new Date().toISOString();
  chat.busy = true;
  store.pushChat(task, chat, {
    role: 'activity', ts: now, dropped: 0,
    items: [
      { id: 'a1', kind: 'agent', name: 'Agent', summary: 'Explore: rutas', status: 'running', startedAt: now, children: [] },
      { id: 'b1', kind: 'bash', name: 'Bash', background: true, status: 'running', command: 'node serve.js dist 18003', port: 18003, taskId: 'bg_1', startedAt: now },
    ],
  });
  git(['worktree', 'add', '-b', task.branch, path.join(ROOT, 'ajeno-box')], w.b.repo);

  const blockers = await move.moveBlockers(task, 'box');
  const codes = blockers.map((b) => b.code);
  assert.ok(codes.includes('busy'), codes.join());
  assert.ok(blockers.find((b) => b.code === 'background').items.some((i) => i.itemId === 'a1'));
  assert.deepEqual(blockers.find((b) => b.code === 'servers').items, [
    { chatId: chat.id, itemId: 'b1', name: 'node serve.js dist 18003', port: 18003, taskId: 'bg_1' },
  ]);
  assert.match(blockers.find((b) => b.code === 'target_foreign').text, /ajeno-box/);
  await assert.rejects(move.moveTask(task.issue, { to: 'box' }), (e) => e.status === 409 && e.blockers.length === blockers.length);

  await assert.rejects(move.moveTask(task.issue, { to: 'box', oldWorktree: 'tirar' }), (e) => e.status === 400);
  assert.ok((await move.moveBlockers(task, 'local')).some((b) => b.code === 'same_machine'));
  assert.ok((await move.moveBlockers(task, 'marte')).some((b) => b.code === 'unknown_machine'));

  const noBranch = store.addTask({ number: 7999, title: 'sin rama', labels: [], url: 'x', closed: false }, 'hfs');
  noBranch.machine = 'local';
  assert.ok((await move.moveBlockers(noBranch, 'box')).some((b) => b.code === 'no_branch'));
});
