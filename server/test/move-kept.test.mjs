// Moving a task between two machines: going back to a worktree that was kept, and what a task in error or a waiting plan keeps.
// Set-up and helpers: `move-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  git, commitIn, head, move, machines, createWorktree, taskOnLocal, moveAndWait, opSpans,
} from './move-world.mjs';

test('volver a un worktree conservado: se avanza si va por detrás; con commits sin subir bloquea, y descartarlos lo deja como origin', async () => {
  const task = await taskOnLocal('conservado', { sessionId: null });
  const wtA = task.worktreePath;
  git(['push', '-u', 'origin', task.branch], wtA);
  const wtB = await createWorktree(machines().box, task.branch, { adopt: true });
  const second = commitIn(wtA, 'src/lib.rs', 'pub fn a() { 2 }\n', 'segundo, sin subir');

  assert.equal(await moveAndWait(task, { to: 'box', prewarm: false }), null);
  assert.equal(task.worktreePath, wtB);
  assert.equal(head(wtB), second, 'el worktree que había en box se puso al día');

  assert.equal(await moveAndWait(task, { to: 'local', prewarm: false }), null);
  const local = commitIn(wtB, 'src/solo-box.rs', 'x\n', 'local de box, sin subir');

  const blockers = await move.moveBlockers(task, 'box');
  const ahead = blockers.find((b) => b.code === 'target_ahead');
  assert.ok(ahead, JSON.stringify(blockers));
  assert.equal(ahead.lifted, undefined);
  await assert.rejects(move.moveTask(task.issue, { to: 'box', prewarm: false }), (e) => {
    assert.equal(e.status, 409);
    assert.ok(e.blockers.some((b) => b.code === 'target_ahead'));
    return true;
  });
  assert.equal(task.moving, null, 'rechazada, no deja rastro');

  const preflight = await move.movePreflight(task.issue, 'box', { discardTargetLocal: true });
  assert.equal(preflight.blockers.find((b) => b.code === 'target_ahead')?.lifted, true, 'se sigue viendo, tachado');
  assert.equal(preflight.target.worktree, 'exists');
  assert.equal(preflight.target.ahead, 1);

  assert.equal(await moveAndWait(task, { to: 'box', prewarm: false, discardTargetLocal: true }), null);
  assert.equal(head(wtB), head(wtA), 'box queda como origin');
  assert.notEqual(head(wtB), local);
});

test('una tarea en error conserva estado, fase previa y error: Reintentar sigue sirviendo allí', async () => {
  const task = await taskOnLocal('error', { state: 'error' });
  task.prevState = 'testing';
  task.error = 'x';
  task.lastError = 'antes';

  assert.equal(await moveAndWait(task, { to: 'box', prewarm: false }), null);
  assert.equal(task.state, 'error');
  assert.equal(task.prevState, 'testing');
  assert.equal(task.error, 'x');
  assert.equal(task.lastError, 'antes');
});

test('un plan esperando aprobación llega marcado para replanificar, sin sesiones de la otra máquina', async () => {
  const task = await taskOnLocal('plan', { state: 'plan_ready' });
  task.planSessionId = 'plan-sess';
  task.workPlan = { status: 'approved', forkFrom: 'plan-sess', tasks: [{ id: 't1', status: 'pending', sessionId: 's1' }] };
  task.chats[0].plan = { id: 'p1', status: 'done', selected: [], tasks: [{ id: 'c1', sessionId: 'cs1' }] };

  assert.equal(await moveAndWait(task, { to: 'box', prewarm: false }), null);
  const ops = opSpans(task);
  assert.ok(ops.length >= 4, `one op span per step entered, got ${ops.map((o) => o.name).join(',')}`);
  for (const name of ['move:source_git', 'move:handoff', 'move:build_target']) {
    assert.ok(ops.some((o) => o.name === name), `${name} is recorded`);
  }
  for (const o of ops) {
    assert.notEqual(o.endedAt, null, `${o.name} has an end`);
    assert.equal(o.outcome, 'ok');
    assert.equal(o.meta.from, 'local');
    assert.equal(o.meta.to, 'box');
  }
  assert.ok(!ops.some((o) => o.name === 'move:done'), 'done is the end, not a step');
  assert.equal(task.state, 'plan_ready');
  assert.equal(task.workPlan.replan.from, 'local');
  assert.ok(task.workPlan.replan.at);
  assert.equal(task.workPlan.forkFrom, null);
  assert.equal(task.workPlan.tasks[0].sessionId, null);
  assert.equal(task.planSessionId, null);
  assert.equal(task.chats[0].plan.tasks[0].sessionId, null);
});
