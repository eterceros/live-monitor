// Moving a task between two machines: there and back, and a task that must not travel.
// Set-up and helpers: `move-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  git, write, commitIn, head, move, machines, isProjectWorktree, handoffCalls, taskOnLocal,
  fakeTranscript, moveAndWait,
} from './move-world.mjs';

test('ida y vuelta: el WIP de la rama viaja solo, la sesión de allí vuelve y cada chat llega con su handoff', async () => {
  const task = await taskOnLocal('viaje');
  const chat = task.chats[0];
  const wtA = task.worktreePath;
  write(wtA, 'src/lib.rs', 'pub fn a() { "sin commitear" }\n');
  write(wtA, 'target-x/debug/basura.bin', 'x');
  write(wtA, 'other.txt', 'ajeno y sucio\n');
  const headA = head(wtA);
  chat.lastSeenSha = headA;

  const failed = await moveAndWait(task, { to: 'box', prewarm: false });
  assert.equal(failed, null, failed?.error);
  assert.equal(task.machine, 'box');
  assert.equal(task.state, 'started', 'la tarjeta vuelve a su estado');
  const wtB = task.worktreePath;
  assert.ok(await isProjectWorktree(machines().box, wtB));

  assert.equal(git(['log', '-1', '--format=%s'], wtB).trim(), 'wip: uncommitted work');
  assert.deepEqual(git(['show', '--name-only', '--format=', 'HEAD'], wtB).trim().split(/\r?\n/), ['src/lib.rs']);
  assert.equal(existsSync(path.join(wtB, 'target-x')), false, 'target-x/ no viaja');
  assert.equal(git(['show', 'HEAD:other.txt'], wtB), 'ajeno\n', 'ni el archivo ajeno');
  const statusA = git(['status', '--porcelain'], wtA);
  assert.match(statusA, /^ M other\.txt$/m, 'se queda sucio donde estaba');
  assert.match(statusA, /^\?\? target-x\/$/m);
  assert.equal(chat.lastSeenSha, head(wtA), 'el WIP no se le anuncia al chat como commit ajeno');

  assert.deepEqual(handoffCalls.at(-1), { machine: 'local', cwd: wtA, resume: 'sess-viaje', permissionMode: 'plan', maxTurns: 6, tools: [] });
  assert.equal(chat.sessionId, null, 'en box no tenía sesión: empieza de cero');
  assert.equal(chat.handoff.text, 'handoff escrito en local');
  assert.equal(chat.handoff.resumed, false);
  assert.equal(chat.handoff.wip, true);
  assert.match(chat.handoff.brief, /trabajo de la rama|wip/);
  assert.equal(chat.handoffDraft, undefined);
  assert.equal(task.places.local.sessions[chat.id], 'sess-viaje');
  assert.equal(task.places.local.worktreePath, wtA);
  assert.equal(task.places.box.worktreePath, wtB);

  // A turn in box: a session there, a commit of its own.
  chat.handoff = null;
  chat.sessionId = 'sess-box';
  fakeTranscript('box', wtB, 'sess-box');
  const inBox = commitIn(wtB, 'src/b.rs', 'pub fn b() {}\n', 'hecho en box');

  const back = await moveAndWait(task, { to: 'local', prewarm: false });
  assert.equal(back, null, back?.error);
  assert.equal(task.machine, 'local');
  assert.equal(task.worktreePath, wtA, 'el worktree conservado se reutiliza');
  assert.equal(head(wtA), inBox, 'y avanza hasta lo que se hizo en box');
  assert.equal(chat.sessionId, 'sess-viaje', 'la conversación de local se reanuda');
  assert.equal(chat.handoff.resumed, true);
  assert.equal(chat.handoff.text, 'handoff escrito en box');
  assert.equal(chat.handoff.wip, false);
  assert.equal(task.places.box.sessions[chat.id], 'sess-box', 'y la de box queda apuntada para la próxima');
  assert.deepEqual(Object.keys(task.places).sort(), ['box', 'local']);
  assert.match(git(['status', '--porcelain'], wtA), /^ M other\.txt$/m, 'lo ajeno sigue sin tocar');
});

test('a task in «Lista en local» does not move: the board says so and origin gets nothing', async () => {
  const task = await taskOnLocal('sin-publicar', { sessionId: null });
  Object.assign(task, { state: 'local_ready', localReady: { at: 'x', publish: false } });
  await assert.rejects(move.moveTask(task.issue, { to: 'box', prewarm: false }), (e) => {
    assert.equal(e.status, 409);
    assert.ok(e.blockers.some((b) => b.code === 'local_ready' && /not published/.test(b.text)), JSON.stringify(e.blockers));
    return true;
  });
  assert.equal(task.machine, 'local');
  assert.equal(git(['ls-remote', 'origin', `refs/heads/${task.branch}`], task.worktreePath).trim(), '');
});
