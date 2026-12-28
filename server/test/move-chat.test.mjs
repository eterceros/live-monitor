// Moving a task between two machines: chats, sessions and plans of a task that moves or has moved.
// Set-up and helpers: `move-world.mjs`.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { sleep, move, store, machines, pipeline, taskOnLocal } from './move-world.mjs';

/** Until the chat's turn is over. */
async function idle(chat) {
  const limit = Date.now() + 30_000;
  await sleep(20);
  while (chat.busy) {
    if (Date.now() > limit) throw new Error('el turno no terminó');
    await sleep(20);
  }
}

const moving = (step, error = null) => ({
  from: 'local', to: 'box', step, error, saved: { state: 'started', prevState: null, error: null }, startedAt: new Date().toISOString(),
});

test('el turno de handoff no tiene herramientas: tools vacío llega a las opciones del SDK', async () => {
  const { sessionOptions } = await import('../src/claude.js');
  assert.deepEqual(sessionOptions({ cwd: '/x', model: 'm', tools: [] }).tools, [], 'una lista vacía no se pierde por falsa');
  assert.equal('tools' in sessionOptions({ cwd: '/x', model: 'm' }), false, 'sin decirlo, las de siempre');

  const task = await taskOnLocal('sin-herramientas');
  let seen;
  const original = move.moveHooks.runClaude;
  move.moveHooks.runClaude = async (options) => {
    seen = options;
    return { ok: true, sessionId: options.resume, resultText: 'nota', toolCounts: {} };
  };
  try {
    assert.equal(await move.handoffFor(task, task.chats[0], { machine: machines().local, cwd: task.worktreePath }), 'nota');
  } finally {
    move.moveHooks.runClaude = original;
  }
  assert.deepEqual(seen.tools, []);
  assert.equal(seen.permissionMode, 'plan');
});

test('a mitad de mudanza un mensaje se contesta sin abrir turno y lo demás se rechaza con 409; tras un fallo ya llegada, también', async () => {
  const { startStack } = await import('../src/stack.js');
  const task = await taskOnLocal('mensaje');
  const chat = task.chats[0];
  const live = pipeline.liveEntryOf(task, chat);
  let sent = 0;
  live.session.send = async () => {
    sent += 1;
    return { ok: true, sessionId: chat.sessionId, resultText: 'vale', toolCounts: {} };
  };

  task.moving = moving('handoff');
  let before = chat.messages.length;
  pipeline.sendChat(task.issue, chat.id, 'hola');
  await idle(chat);
  assert.equal(sent, 0, 'ningún turno');
  assert.deepEqual(chat.messages.slice(before).map((m) => m.role), ['user', 'assistant']);
  assert.match(chat.messages.at(-1).text, /is moving to another machine/);
  assert.deepEqual(chat.notes ?? [], [], 'y no se deja en cola para una sesión que se queda atrás');

  const refused = (e) => e.status === 409;
  assert.throws(() => pipeline.createChat(task.issue), refused);
  assert.throws(() => startStack(task.issue), refused);
  assert.throws(() => pipeline.setChatPlanMode(task.issue, chat.id, true), refused);
  await assert.rejects(pipeline.pushNow(task.issue), refused);
  await assert.rejects(pipeline.ensureWorktree(task.issue), refused);
  await assert.rejects(pipeline.runBrowserQa(task.issue), refused);
  await assert.rejects(pipeline.bringMain(task), refused);
  await assert.rejects(pipeline.deleteWorktree(task.issue), refused);
  await assert.rejects(pipeline.generateDemoSteps(task), refused);
  assert.ok(!task.demoBusy, 'se rechaza antes de marcar nada');
  await assert.rejects(pipeline.interruptChat(task.issue, chat.id), (e) => e.status !== 409 && /no turn in progress/.test(e.message),
    'Detener nunca se bloquea por la mudanza');

  // Failed before arriving: the task is whole where it was, and usable.
  task.moving = moving('build_target', 'box caída');
  assert.doesNotThrow(() => pipeline.assertNotMoving(task));
  // Failed after the chats were rewired: usable too.
  task.moving = moving('prewarm', 'raro');
  assert.doesNotThrow(() => pipeline.assertNotMoving(task));
  // Failed at `chats`: the chats may still hold the other machine's sessions.
  task.moving = moving('chats', 'sin home');
  assert.throws(() => pipeline.assertNotMoving(task), (e) => e.status === 409 && /retry it/.test(e.message));
  await assert.rejects(move.removePlace(task, 'local'), refused);
  // Retry would start a pipeline that fails on the move and overwrites the error.
  Object.assign(task, { state: 'error', prevState: 'testing', error: 'lo de antes' });
  assert.throws(() => pipeline.retry(task.issue), refused);
  assert.deepEqual([task.state, task.prevState, task.error], ['error', 'testing', 'lo de antes']);
  assert.equal(pipeline.isPipelineRunning(task.issue), false);
  Object.assign(task, { state: 'started', prevState: null, error: null });
  before = chat.messages.length;
  pipeline.sendChat(task.issue, chat.id, 'sigue');
  await idle(chat);
  assert.equal(sent, 0);
  assert.match(chat.messages.at(-1).text, /retry it/);

  task.moving = null;
  pipeline.sendChat(task.issue, chat.id, 'ahora sí');
  await idle(chat);
  assert.equal(sent, 1, 'sin mudanza, el turno corre');
});

test('una sesión sin transcript en esta máquina se suelta: el mensaje se reenvía una sola vez a una sesión nueva, y ese turno consume el handoff', async () => {
  const { ChatSession } = await import('../src/session.js');
  const task = await taskOnLocal('autocura');
  const chat = task.chats[0];
  chat.handoff = { from: 'box', to: 'local', at: new Date().toISOString(), text: 'lo que dejó box', brief: null, resumed: false, wip: false };
  const trees = [];
  const onChat = (issue, chatId, message) => { if (issue === task.issue && message.role === 'activity') trees.push(message); };
  store.on('chat', onChat);
  // On the prototype: the resend runs on a live entry created inside the turn.
  const sends = [];
  const originalSend = ChatSession.prototype.send;
  ChatSession.prototype.send = async function send(prompt) {
    sends.push({ prompt, session: this });
    return sends.length === 1
      ? { ok: false, sessionId: 'x', resultText: '', toolCounts: {}, error: 'Claude Code process exited with code 1. stderr: No conversation found with session ID: x' }
      : { ok: true, sessionId: 'nueva', resultText: 'hola', toolCounts: {} };
  };
  try {
    pipeline.sendChat(task.issue, chat.id, 'mensaje que no se pierde');
    const limit = Date.now() + 30_000;
    while (sends.length < 2 && Date.now() < limit) await sleep(20);
    await idle(chat);
    await sleep(300);
    assert.equal(sends.length, 2, 'un reenvío, y ninguno más');
    for (const { prompt } of sends) {
      assert.match(prompt, /mensaje que no se pierde/);
      assert.match(prompt, /\[Handoff from the board:/);
      assert.match(prompt, /lo que dejó box/);
      assert.match(prompt, /8080 y 8090/, 'la regla de procesos de local');
    }
    assert.notEqual(sends[1].session, sends[0].session, 'en un proceso nuevo, sin el id viejo');
    assert.equal(chat.sessionId, 'nueva');
    assert.equal(chat.forkPending, false);
    assert.equal(chat.handoff, null, 'consumido por el turno que salió bien');
    assert.ok(chat.messages.some((m) => m.role === 'assistant' && /resent to a new session/.test(m.text)));
    assert.equal(chat.messages.filter((m) => m.role === 'user').length, 1, 'la burbuja del usuario no se duplica');
    assert.equal(trees[0]?.machine, 'local', 'el árbol del turno lleva su máquina');
  } finally {
    ChatSession.prototype.send = originalSend;
    store.off('chat', onChat);
  }
});

test('borrar el worktree conserva las sesiones en places, y crearlo otra vez reanuda las que siguen teniendo transcript', async () => {
  const { addChatTo } = await import('../src/chats.js');
  const task = await taskOnLocal('recrear');
  const chat = task.chats[0];
  const other = addChatTo(task, { title: 'otro' });
  other.sessionId = 'sin-transcript';
  const wt = task.worktreePath;

  await pipeline.deleteWorktree(task.issue);
  assert.equal(existsSync(wt), false);
  assert.equal(task.worktreePath, null);
  assert.equal(chat.sessionId, 'sess-recrear', 'ya no se anula');
  assert.equal(task.places.local.worktreePath, null);
  assert.equal(task.places.local.sessions[chat.id], 'sess-recrear');
  assert.equal(task.places.local.sessions[other.id], 'sin-transcript');
  await assert.rejects(pipeline.setTaskMachine(task.issue, 'box'), (e) => e.status === 409 && /Move to/.test(e.message),
    'con conversaciones apuntadas la máquina no se cambia a mano');

  // As a board from before left them: the chats forgot their sessions.
  chat.sessionId = null;
  other.sessionId = null;
  assert.equal(await pipeline.ensureWorktree(task.issue), wt);
  assert.equal(task.places.local.worktreePath, wt);
  assert.equal(chat.sessionId, 'sess-recrear', 'la conversación de antes vuelve');
  assert.equal(other.sessionId, null, 'la que ya no tiene transcript, no');
  assert.equal(task.state, 'started');
});

test('un plan que llegó de otra máquina se replanifica aquí partiendo de él, también con commits en la rama; sin plan nuevo, se conserva para Reintentar', async () => {
  const task = await taskOnLocal('replan', { sessionId: null });
  task.approvePlan = 'off';
  task.workPlan = {
    id: 'fix-viejo', text: 'PLAN VIEJO: t1 toca src/lib.rs', status: 'approved', selected: ['t1'], forkFrom: null,
    tasks: [{ id: 't1', what: 'tocar lib', files: ['src/lib.rs'], dependsOn: [], status: 'pending', sessionId: null }],
    waves: [['t1']], replan: { from: 'box', at: new Date().toISOString() },
  };
  const issue = { number: task.issue, title: task.title, body: 'cuerpo' };
  const old = task.workPlan;
  const calls = [];
  const original = pipeline.fixHooks.runClaude;
  pipeline.fixHooks.runClaude = async (options) => {
    // Told apart by what they are, not by their order: the planning call is the
    // only one of the phase with a turn limit.
    const kind = options.maxTurns === 30 ? 'plan' : 'fix';
    calls.push({ kind, prompt: options.prompt, workPlan: task.workPlan });
    // The planning call leaves no usable plan; the fix session finds nothing to add.
    return kind === 'plan'
      ? { ok: false, sessionId: null, resultText: '', toolCounts: {}, error: 'sin plan' }
      : { ok: true, sessionId: null, resultText: 'ya estaba', toolCounts: {} };
  };
  const replanFailed = (e) => /Could not replan/.test(e.message) && /Retry/.test(e.message);
  try {
    await assert.rejects(pipeline.fixPhaseOf(task, issue, 'CONTEXTO DE LA RAMA', { continuing: true }), replanFailed);
    assert.deepEqual(calls.map((c) => c.kind), ['plan'], 'planifica aunque la rama tenga commits, y sin plan no sigue en una sola sesión');
    assert.match(calls[0].prompt, /PLAN VIEJO/);
    assert.match(calls[0].prompt, /CONTEXTO DE LA RAMA/);
    assert.match(calls[0].prompt, /en box/);
    assert.equal(calls[0].workPlan, old, 'el registro viejo sigue ahí mientras se planifica');
    assert.equal(task.workPlan, old, 'y se queda, con su marca');
    assert.ok(task.workPlan.replan);
    assert.ok(task.log.some((l) => /replanning on local/.test(l.line)));

    // Retry plans from it again.
    calls.length = 0;
    await assert.rejects(pipeline.fixPhaseOf(task, issue, 'CONTEXTO DE LA RAMA', { continuing: true }), replanFailed);
    assert.deepEqual(calls.map((c) => c.kind), ['plan']);
    assert.match(calls[0].prompt, /PLAN VIEJO/);

    // Without a moved plan, a continuation goes straight to one session.
    task.workPlan = null;
    calls.length = 0;
    await pipeline.fixPhaseOf(task, issue, 'CONTEXTO DE LA RAMA', { continuing: true });
    assert.deepEqual(calls.map((c) => c.kind), ['fix']);
  } finally {
    pipeline.fixHooks.runClaude = original;
  }
});

test('un plan detenido esperando aprobación y luego movido: su burbuja vieja pasa a «caducó» al replanificar', async () => {
  const task = await taskOnLocal('replan-stopped', { sessionId: null });
  task.approvePlan = 'off';
  const chat = task.chats[0];
  const bubble = store.pushChat(task, chat, { role: 'plan', source: 'board', scope: 'task', version: 1, status: 'stopped', ts: new Date().toISOString() });
  task.workPlan = {
    id: 'fix-parado', text: 'PLAN PARADO', status: 'ready', selected: ['t1'], forkFrom: null, messageId: bubble.id, awaitingApproval: true,
    tasks: [{ id: 't1', what: 'tocar lib', files: ['src/lib.rs'], dependsOn: [], status: 'pending', sessionId: null }],
    waves: [['t1']], replan: { from: 'box', at: new Date().toISOString() },
  };
  const original = pipeline.fixHooks.runClaude;
  pipeline.fixHooks.runClaude = async () => ({ ok: false, sessionId: null, resultText: '', toolCounts: {}, error: 'sin plan' });
  try {
    await assert.rejects(pipeline.fixPhaseOf(task, { number: task.issue, title: task.title, body: 'b' }, 'CTX', { continuing: true }));
    assert.equal(chat.messages.find((m) => m.id === bubble.id).status, 'expired', 'ya no dice «Reintentar lo vuelve a preguntar»');
  } finally {
    pipeline.fixHooks.runClaude = original;
  }
});
