// Moving a task between two machines: a step that fails, retrying or discarding it, and removing the old worktree.
// Set-up and helpers: `move-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import {
  git, commitIn, head, ROOT, HOME, move, store, pipeline, handoffCalls, faults, taskOnLocal,
  fakeTranscript, moveAndWait, opSpans, settle,
} from './move-world.mjs';

test('si el destino falla al construirse, la tarea sigue entera en local; reintentar la termina sin repetir el handoff', async () => {
  const task = await taskOnLocal('falla');
  const chat = task.chats[0];
  const wtA = task.worktreePath;

  const logged = task.log.length;
  await move.moveTask(task.issue, { to: 'box', prewarm: false });
  faults.failTarget = true;   // after validation: only the build step sees it
  let failed;
  try {
    failed = await settle(task, logged, 'local', 'box');
  } finally {
    faults.failTarget = false;
  }
  assert.match(failed?.error ?? '', /box caída a propósito/);
  assert.equal(failed.step, 'build_target');
  const failedOps = opSpans(task);
  const cut = failedOps[failedOps.length - 1];
  assert.equal(cut.name, 'move:build_target');
  assert.equal(cut.outcome, 'error', 'the step that threw closes as error');
  assert.notEqual(cut.endedAt, null);
  assert.ok(failedOps.slice(0, -1).every((o) => o.outcome === 'ok' && o.endedAt), 'earlier steps closed ok');
  assert.equal(task.machine, 'local');
  assert.equal(task.worktreePath, wtA);
  assert.equal(chat.sessionId, 'sess-falla', 'las sesiones no se tocaron');
  assert.equal(task.state, 'started');
  assert.equal(task.places.local.sessions[chat.id], 'sess-falla');
  const calls = handoffCalls.length;

  const retried = task.log.length;
  await move.retryMove(task.issue);
  assert.equal(await settle(task, retried, 'local', 'box'), null);
  assert.equal(task.machine, 'box');
  assert.equal(task.moving, null);
  assert.ok(opSpans(task).every((o) => o.endedAt != null), 'no step span is left open after the retry');
  assert.equal(opSpans(task).filter((o) => o.name === 'move:build_target' && o.outcome === 'ok').length, 1);
  assert.equal(handoffCalls.length, calls, 'el borrador de handoff marca ese paso como hecho');
  assert.equal(chat.handoff.text, 'handoff escrito en local');
  await assert.rejects(move.retryMove(task.issue), (e) => e.status === 400);
});

test('«borrar» el worktree de origen: se va del disco, pero sus sesiones quedan apuntadas', async () => {
  const task = await taskOnLocal('borrar');
  const chat = task.chats[0];
  const wtA = task.worktreePath;

  assert.equal(await moveAndWait(task, { to: 'box', oldWorktree: 'remove', prewarm: false }), null);
  assert.equal(existsSync(wtA), false);
  assert.equal(task.places.local.worktreePath, null);
  assert.equal(task.places.local.sessions[chat.id], 'sess-borrar');
  assert.equal(task.machine, 'box');

  // Only ever the board's own directory for this branch, and no other task's.
  const stray = await taskOnLocal('ajena', { sessionId: null });
  const elsewhere = path.join(ROOT, 'no-es-del-tablero');
  mkdirSync(elsewhere);
  task.places.local.worktreePath = elsewhere;
  await assert.rejects(move.removePlace(task, 'local'), (e) => e.status === 409 && /is not where the board puts/.test(e.message));
  assert.equal(existsSync(elsewhere), true);
  task.places.local.worktreePath = null;
  const shared = store.addTask({ number: 7990, title: 'comparte', labels: [], url: 'x', closed: false }, 'hfs');
  shared.machine = 'box';
  shared.places = { local: { worktreePath: stray.worktreePath, sessions: {}, at: new Date().toISOString() } };
  await assert.rejects(move.removePlace(stray, 'local'), (e) => e.status === 409 && /#7990/.test(e.message));
  assert.equal(existsSync(stray.worktreePath), true);
});

test('un push que origin rechaza para la mudanza en source_git, con el estado de antes y sin forzar nada', async () => {
  const task = await taskOnLocal('rechazo', { sessionId: null, state: 'pr_draft' });
  const wtA = task.worktreePath;
  git(['push', '-u', 'origin', task.branch], wtA);
  // Someone else pushes to the same branch from another clone.
  const seed = path.join(ROOT, 'seed');
  git(['fetch', 'origin', task.branch], seed);
  git(['checkout', '-B', task.branch, `origin/${task.branch}`], seed);
  const theirs = commitIn(seed, 'src/ajeno.rs', 'x\n', 'de otro');
  git(['push', 'origin', task.branch], seed);
  git(['checkout', 'main'], seed);
  const mine = commitIn(wtA, 'src/lib.rs', 'pub fn a() { "mío" }\n', 'mío, sin subir');

  const started = Date.now();
  const failed = await moveAndWait(task, { to: 'box', prewarm: false });
  assert.ok(Date.now() - started < 30_000, 'un rechazo no se reintenta con esperas');
  assert.equal(failed?.step, 'source_git', JSON.stringify(failed));
  assert.match(failed.error, /push/i);
  assert.equal(task.state, 'pr_draft');
  assert.equal(task.machine, 'local');
  assert.equal(task.worktreePath, wtA);
  assert.equal(pipeline.isPipelineRunning(task.issue), false, 'y la tarea queda libre');
  assert.equal(git(['rev-parse', task.branch], path.join(ROOT, 'origin.git')).trim(), theirs, 'origin no se tocó');
  assert.equal(head(wtA), mine);
  move.discardMove(task.issue);
});

test('descartar una mudanza fallida: sólo si no llegó; si llegó, sólo cabe reintentarla, y sin home no pierde sesiones', async () => {
  const task = await taskOnLocal('descartar');
  const chat = task.chats[0];

  let logged = task.log.length;
  await move.moveTask(task.issue, { to: 'box', prewarm: false });
  faults.failTarget = true;
  let failed;
  try {
    failed = await settle(task, logged, 'local', 'box');
  } finally {
    faults.failTarget = false;
  }
  assert.equal(failed?.step, 'build_target');
  assert.ok(chat.handoffDraft, 'el borrador del intento sigue ahí');
  assert.equal(move.discardMove(task.issue), true);
  assert.equal(task.moving, null);
  assert.equal(chat.handoffDraft, undefined);
  assert.equal(task.machine, 'local');
  assert.throws(() => move.discardMove(task.issue), (e) => e.status === 409);

  // Fails after arriving: box's home cannot be read, with a session to restore there.
  task.places.box = { worktreePath: null, sessions: { [chat.id]: 'sess-vieja-box' }, at: new Date().toISOString() };
  const homeOf = move.moveHooks.homeOf;
  move.moveHooks.homeOf = async (m) => (m.name === 'box' ? null : HOME[m.name]);
  let afterArrival;
  try {
    afterArrival = await moveAndWait(task, { to: 'box', prewarm: false });
  } finally {
    move.moveHooks.homeOf = homeOf;
  }
  assert.equal(afterArrival?.step, 'chats', JSON.stringify(afterArrival));
  assert.equal(task.machine, 'box');
  assert.equal(chat.sessionId, 'sess-descartar', 'nada se anuló sin saber');
  assert.throws(() => move.discardMove(task.issue), (e) => e.status === 409 && /Retry move/.test(e.message));
  // Nor a fresh move elsewhere: it would overwrite the half-done record.
  const halfDone = task.moving;
  await assert.rejects(move.moveTask(task.issue, { to: 'local', prewarm: false }),
    (e) => e.status === 409 && e.message === 'The previous move reached box but was left half-done: retry it'
      && e.blockers?.[0]?.code === 'moving_unfinished');
  assert.equal(task.moving, halfDone, 'el registro a medias sigue intacto');
  assert.equal(task.moving.step, 'chats');
  assert.equal(task.machine, 'box');

  fakeTranscript('box', task.worktreePath, 'sess-vieja-box');
  logged = task.log.length;
  await move.retryMove(task.issue);
  assert.equal(await settle(task, logged, 'local', 'box'), null);
  assert.equal(chat.sessionId, 'sess-vieja-box');
  assert.equal(chat.handoff.resumed, true);
  assert.equal(chat.handoff.text, 'handoff escrito en local');
});
