// The parking of questions and plans, driven against the real pipeline module
// with an isolated data directory: the callback the SDK would call, the
// routes' functions, and what the chat and the task look like in between.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tempDir } from './teardown.mjs';
import path from 'node:path';

const dataDir = tempDir('hfsmon-pending-');
process.env.HFSMON_DATA_DIR = dataDir;
process.env.HFSMON_NO_AUTOSTART = '1';

let pipeline;
let store;
let config;
let chats;
before(async () => {
  pipeline = await import('../src/pipeline.js');
  ({ store } = await import('../src/store.js'));
  ({ config } = await import('../src/config.js'));
  chats = await import('../src/chats.js');
  pipeline.planHooks.runChatPlan = async () => {};   // an approval must not launch sessions here
});

let n = 9000;
function freshTask() {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  task.worktreePath = tempDir(`hfsmon-wt-${n}-`);
  task.branch = `feat/${n}-x`;
  return task;
}

const ctx = (id) => ({ toolUseID: id, requestId: `r-${id}`, signal: new AbortController().signal });
// Waits until a callback has parked its question. ExitPlanMode reads the plan
// file before parking, so a fixed delay is a race under load.
async function until(ok, what, ms = 3000) {
  const start = Date.now();
  while (!ok()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}
const questions = [{ question: '¿Qué enfoque?', header: 'Enfoque', multiSelect: false, options: [{ label: 'A (Recomendado)', description: 'a' }, { label: 'B', description: 'b' }] }];

test('una pregunta del modelo se aparca en el chat y la respuesta vuelve como updatedInput', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = pipeline.liveEntryOf(task, chat);
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q1'));
  await until(() => chat.pending?.id === 'q1', 'q1');
  assert.equal(chat.pending?.id, 'q1');
  assert.equal(chat.pending.kind, 'question');
  const message = chat.messages.find((m) => m.id === chat.pending.messageId);
  assert.equal(message.role, 'question');
  assert.equal(message.status, 'pending');
  assert.equal(chat.activity, 'waiting for your answer…');

  // A second question while one waits is refused, and so is a subagent's.
  const second = await pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q2'));
  assert.equal(second.behavior, 'deny');
  const fromAgent = await pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, { ...ctx('q3'), agentID: 'a1' });
  assert.match(fromAgent.message, /hilo principal/);

  // The wrong id is 409-shaped; the right one settles the callback.
  await assert.rejects(pipeline.answerChatPending(task.issue, chat.id, { id: 'nope', answers: {} }), (e) => e.code === 'PENDING_GONE');
  await assert.rejects(pipeline.answerChatPending(task.issue, chat.id, { id: 'q1', answers: { '¿Qué enfoque?': '' } }), /sin responder/);
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'q1', answers: { '¿Qué enfoque?': 'mi idea' } });
  const result = await parked;
  assert.deepEqual(result, { behavior: 'allow', updatedInput: { questions, answers: { '¿Qué enfoque?': 'mi idea' } } });
  assert.equal(chat.pending, null);
  assert.equal(message.status, 'answered');
  assert.deepEqual(message.answers, { '¿Qué enfoque?': 'mi idea' });
  await assert.rejects(pipeline.answerChatPending(task.issue, chat.id, { id: 'q1', answers: {} }), (e) => e.code === 'PENDING_GONE', 'la primera respuesta gana');
});

test('«Que decida Claude» devuelve un deny con la instrucción, y el mensaje queda como saltado', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = pipeline.liveEntryOf(task, chat);
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q1'));
  await until(() => chat.pending?.id === 'q1', 'q1');
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'q1', decision: 'skip' });
  const result = await parked;
  assert.equal(result.behavior, 'deny');
  assert.match(result.message, /mejor criterio/);
  assert.equal(chat.messages.find((m) => m.role === 'question').status, 'skipped');
});

test('ExitPlanMode lee el plan del archivo, valida el WORK_PLAN, y aprobar lo convierte en el plan del chat', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = pipeline.liveEntryOf(task, chat);
  // A plan without its WORK_PLAN is sent back to the model, not to the person.
  const noGraph = await pipeline.chatCanUseTool(task, chat, live, 'ExitPlanMode', { plan: '# Plan\nsolo texto' }, ctx('x0'));
  assert.equal(noGraph.behavior, 'deny');
  assert.match(noGraph.message, /WORK_PLAN/);
  assert.equal(chat.pending, null);

  const graph = 'WORK_PLAN: {"tasks":[{"id":"t1","what":"uno","files":["a.rs"],"dependsOn":[],"check":"true"},{"id":"t2","what":"dos","files":["b.rs"],"dependsOn":["t1"]}]}\n';
  // …and one whose WORK_PLAN is fine but that opens with a file list instead
  // of prose goes back to the model too: the person approving reads the top.
  const noBrief = await pipeline.chatCanUseTool(task, chat, live, 'ExitPlanMode', { plan: `# Plan\n\nDos tareas.\n\n${graph}` }, ctx('x0b'));
  assert.equal(noBrief.behavior, 'deny');
  assert.match(noBrief.message, /De un vistazo/);
  assert.equal(chat.pending, null);

  const dir = path.join(task.worktreePath, 'tmp', 'hfsmon-plans', chat.id);
  mkdirSync(dir, { recursive: true });
  const planText = `## De un vistazo

Hoy el importador se traga el fichero entero en memoria antes de escribir nada,
y con un bundle grande el servidor se queda sin RAM y muere a media importación.
Después del cambio lo lee por trozos y va escribiendo, así que la memoria deja
de crecer con el tamaño del fichero. Se toca la capa de persistencia, en el
camino de escritura por lotes.

${graph}`;
  writeFileSync(path.join(dir, 'mi-plan.md'), planText);
  live.planFile = path.join(dir, 'mi-plan.md');   // what the turn's Write named

  const parked = pipeline.chatCanUseTool(task, chat, live, 'ExitPlanMode', {}, ctx('x1'));
  await until(() => chat.pending?.id === 'x1', 'x1');
  assert.equal(chat.pending?.kind, 'plan');
  const message = chat.messages.find((m) => m.role === 'plan');
  assert.equal(message.plan, planText);
  assert.deepEqual(message.waves, [['t1'], ['t2']]);
  assert.equal(message.tasks[0].check, 'true');

  // Revise: a deny with the feedback, still in plan mode, nothing executed.
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'x1', decision: 'revise', feedback: 'quita t2' });
  const revised = await parked;
  assert.equal(revised.behavior, 'deny');
  assert.match(revised.message, /quita t2[\s\S]*ExitPlanMode/);
  assert.equal(message.status, 'revise');
  assert.equal(chat.plan, null);

  // Approve two of two: the chat's turn is cut, and the record is the chat's plan.
  const again = pipeline.chatCanUseTool(task, chat, live, 'ExitPlanMode', {}, ctx('x2'));
  await until(() => chat.pending?.id === 'x2', 'x2');
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'x2', decision: 'approve', selected: ['t2'] });
  const approved = await again;
  assert.equal(approved.behavior, 'deny');
  assert.equal(approved.interrupt, true);
  assert.equal(chat.plan.status, 'approved');
  assert.deepEqual(chat.plan.selected, ['t1', 't2'], 't2 arrastra a t1');
  assert.deepEqual(chat.plan.tasks.map((t) => t.status), ['pending', 'pending']);
});

test('el modo plan se guarda por chat, y /plan on|off contesta en el chat', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  assert.equal(pipeline.setChatPlanMode(task.issue, chat.id, true), true);
  assert.equal(chat.planMode, true);
  pipeline.sendChat(task.issue, chat.id, '/plan off');
  assert.equal(chat.planMode, false);
  assert.match(chat.messages.at(-1).text, /Plan mode off|Modo plan desactivado/);
  pipeline.sendChat(task.issue, chat.id, '/plan');
  assert.match(chat.messages.at(-1).text, /Plan mode: off.*\/plan on/);
});

test('una pregunta de una sesión del pipeline se aparca en la tarea y vence sola: Claude decide', async () => {
  const task = freshTask();
  const previous = config.ask?.timeoutMinutes;
  config.ask = { ...(config.ask ?? {}), timeoutMinutes: 0.001 };   // 60 ms
  try {
    const cb = pipeline.taskCanUseTool(task, 'triage');
    assert.deepEqual(await cb('Bash', {}, ctx('b')), { behavior: 'allow' });
    const parked = cb('AskUserQuestion', { questions }, ctx('tq1'));
    await until(() => task.pending?.id === 'tq1', 'tq1');
    assert.equal(task.pending?.id, 'tq1');
    assert.equal(task.pending.phase, 'triage');
    assert.deepEqual(task.pending.questions[0].options.map((o) => o.label), ['A (Recomendado)', 'B']);
    const result = await parked;
    assert.equal(result.behavior, 'deny');
    assert.match(result.message, /no contestó/);
    assert.equal(task.pending, null);
    assert.ok(task.log.some((l) => /no answer/.test(l.line)));
  } finally {
    config.ask.timeoutMinutes = previous;
  }
});

test('una pregunta de la tarea respondida a tiempo vuelve a la sesión', async () => {
  const task = freshTask();
  const cb = pipeline.taskCanUseTool(task, 'fix');
  const parked = cb('AskUserQuestion', { questions }, ctx('tq2'));
  await until(() => task.pending?.id === 'tq2', 'tq2');
  assert.throws(() => pipeline.answerTaskPending(task.issue, { id: 'otra' }), (e) => e.code === 'PENDING_GONE');
  pipeline.answerTaskPending(task.issue, { id: 'tq2', answers: { '¿Qué enfoque?': 'B' } });
  const result = await parked;
  assert.deepEqual(result.updatedInput.answers, { '¿Qué enfoque?': 'B' });
  assert.equal(task.pending, null);
});

test('aprobar el plan: por tarea manda sobre el tablero, y la decisión sin pipeline aparcado se guarda', async () => {
  const task = freshTask();
  const { settings } = await import('../src/settings.js');
  // Una tarea nace con el valor copiado (on/off); `auto` es lo de las tareas anteriores.
  task.approvePlan = 'auto';
  assert.equal(pipeline.approvePlanWanted(task), settings.approvePlan, 'auto sigue al tablero');
  pipeline.setApprovePlan(task.issue, 'on');
  assert.equal(pipeline.approvePlanWanted(task), true);
  pipeline.setApprovePlan(task.issue, 'off');
  assert.equal(pipeline.approvePlanWanted(task), false);
  assert.throws(() => pipeline.setApprovePlan(task.issue, 'maybe'), /auto, on or off/);
  assert.throws(() => pipeline.decideTaskPlan(task.issue, { decision: 'approve' }), (e) => e.code === 'PENDING_GONE');
});

test('parar una tarea de fondo la marca «stopping» y le pide a la sesión un TaskStop', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  // Con el plan en marcha, `sendChat` aparca el mensaje como nota en vez de
  // abrir un turno: el aviso queda en el chat sin arrancar ninguna sesión.
  chat.plan = { id: 'p1', status: 'running', selected: [], tasks: [] };
  const now = new Date().toISOString();
  const tree = store.pushChat(task, chat, {
    role: 'activity', ts: now, dropped: 0,
    items: [
      { id: 'b1', kind: 'bash', name: 'Bash', background: true, status: 'running', command: 'node serve.js dist 18003', taskId: 'bg_1', startedAt: now },
      { id: 'b2', kind: 'bash', name: 'Bash', background: true, status: 'running', command: 'cargo test -p helios-ui', startedAt: now },
    ],
  });

  assert.deepEqual(await pipeline.stopBackground(task.issue, chat.id, 'b1'), { taskId: 'bg_1', status: 'stopping' });
  assert.equal(tree.items[0].status, 'stopping');
  const asked = chat.messages.filter((m) => m.role === 'user').at(-1);
  assert.match(asked.text, /TaskStop/);
  assert.match(asked.text, /bg_1/);
  assert.match(asked.text, /node serve\.js dist 18003/, 'el comando describe qué se para');

  // Sin identificador de tarea no hay nada que la sesión pueda parar, y lo
  // que ya no está en el chat tampoco: las dos cosas son 400, no un 500.
  await assert.rejects(pipeline.stopBackground(task.issue, chat.id, 'b2'), (e) => e.status === 400);
  assert.equal(tree.items[1].status, 'running');
  await assert.rejects(pipeline.stopBackground(task.issue, chat.id, 'no-existe'), (e) => e.status === 400);
});

// Un diálogo pendiente nunca bloquea seguir conversando: lo que se escribe
// libera la herramienta aparcada como «omitida» y el mensaje sigue su camino.
function liveTurn(task, chat) {
  const live = pipeline.liveEntryOf(task, chat);
  live.session = { alive: true, close() {}, setPermissionMode: async () => {} };   // un turno vivo, como mientras la herramienta espera
  chat.busy = true;
  return live;
}
const lastUser = (chat) => chat.messages.filter((m) => m.role === 'user').at(-1);

test('escribir con una pregunta de Claude abierta la libera como omitida y el mensaje llega como uno normal', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = liveTurn(task, chat);
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q1'));
  await until(() => chat.pending?.id === 'q1', 'q1');
  const card = chat.messages.find((m) => m.role === 'question');

  pipeline.sendChat(task.issue, chat.id, 'mejor cuéntame otra cosa');
  const result = await parked;
  assert.equal(result.behavior, 'deny');
  // El mensaje viaja dentro de la suelta, con la instrucción de la marca: Claude
  // ve la pregunta y lo escrito a la vez, y su siguiente texto es la respuesta.
  assert.match(result.message, /escribió en el chat:\n\nmejor cuéntame otra cosa\n/);
  assert.match(result.message, /empieza tu respuesta con la marca exacta <respondida\/>; si no, no la pongas/);
  assert.equal(chat.pending, null);
  assert.equal(card.status, 'skipped');
  assert.equal(card.via, 'chat');
  assert.equal(card.awaitsMark, true);
  assert.equal(card.answeredViaChat, undefined);
  assert.equal(card.questions[0].question, '¿Qué enfoque?', 'el texto de las preguntas se conserva');
  // No queda además como nota: ya llegó, en línea.
  assert.equal((chat.notes ?? []).length, 0);
  assert.equal(lastUser(chat).delivery, 'inline');
  // La tarjeta ya no se puede responder: 409.
  await assert.rejects(pipeline.answerChatPending(task.issue, chat.id, { id: 'q1', answers: { '¿Qué enfoque?': 'A' } }), (e) => e.code === 'PENDING_GONE');
});

test('el hook de AskUserQuestion o ExitPlanMode no recoge notas: nada sale «entregado a mitad de turno» antes de tiempo', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = liveTurn(task, chat);
  pipeline.sendChat(task.issue, chat.id, 'una nota');
  const hook = pipeline.chatHooks(task, chat, live).PreToolUse[0].hooks[0];
  for (const tool_name of ['AskUserQuestion', 'ExitPlanMode']) {
    assert.deepEqual(await hook({ tool_name, tool_use_id: 'x', tool_input: {} }), {});
    assert.equal(chat.notes.length, 1);
    assert.equal(lastUser(chat).delivery, 'pending');
  }
});

test('una pregunta del tablero no se toca: un texto suelto no aprueba nada y va a la cola', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  liveTurn(task, chat);
  const runs = [];
  const saved = pipeline.adminHooks.run;
  pipeline.adminHooks.run = async (machine, command) => { runs.push(command); return { ok: true, code: 0, stdout: '', stderr: '' }; };
  try {
    pipeline.setChatSuperuser(task.issue, chat.id, true);
    const call = pipeline.adminToolOf(task, chat).handler({ command: 'whoami', reason: 'x' }, {});
    await until(() => String(chat.pending?.id ?? '').startsWith('admin:'), 'the admin card');
    const id = chat.pending.id;
    pipeline.sendChat(task.issue, chat.id, 'Run it');
    assert.equal(chat.pending?.id, id, 'la pregunta del tablero sigue esperando');
    assert.equal(chat.notes.length, 1);
    assert.equal(lastUser(chat).delivery, 'pending');
    assert.deepEqual(runs, []);
    const card = chat.messages.find((m) => m.id === chat.pending.messageId);
    await pipeline.answerChatPending(task.issue, chat.id, { id, answers: { [card.questions[0].question]: 'Reject' } });
    assert.match((await call).content[0].text, /did not approve/);
    assert.deepEqual(runs, []);
  } finally {
    pipeline.adminHooks.run = saved;
    pipeline.setChatSuperuser(task.issue, chat.id, false);
  }
});

test('un comando con la pregunta abierta no la libera; el plan pendiente tampoco', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = liveTurn(task, chat);
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q1'));
  await until(() => chat.pending?.id === 'q1', 'q1');
  pipeline.sendChat(task.issue, chat.id, '/compact');
  assert.equal(chat.pending?.id, 'q1');
  assert.equal(chat.notes.length, 0);
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'q1', decision: 'skip' });
  await parked;

  const dir = path.join(task.worktreePath, 'tmp', 'hfsmon-plans', chat.id);
  mkdirSync(dir, { recursive: true });
  const plan = `## De un vistazo\n\nHoy el importador se traga el fichero entero en memoria antes de escribir nada, y con un bundle grande el servidor se queda sin RAM y muere a media importación. Después lo lee por trozos y va escribiendo, así que la memoria deja de crecer con el tamaño del fichero. Se toca la capa de persistencia, en el camino de escritura por lotes.\n\nWORK_PLAN: {"tasks":[{"id":"t1","what":"uno","files":["a.rs"],"dependsOn":[],"check":"true"}]}\n`;
  writeFileSync(path.join(dir, 'p.md'), plan);
  live.planFile = path.join(dir, 'p.md');
  const planCall = pipeline.chatCanUseTool(task, chat, live, 'ExitPlanMode', {}, ctx('x1'));
  await until(() => chat.pending?.id === 'x1', 'x1');
  pipeline.sendChat(task.issue, chat.id, 'Dale, apruébalo');
  assert.equal(chat.pending?.id, 'x1', 'un texto suelto nunca aprueba el plan');
  assert.equal(chat.notes.length, 1);
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'x1', decision: 'revise', feedback: 'no' });
  assert.equal((await planCall).behavior, 'deny');
});

test('carrera: lo primero en llegar gana, el diálogo o el mensaje', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = liveTurn(task, chat);
  // El diálogo gana: el mensaje es una nota normal y la respuesta queda como es.
  const first = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q1'));
  await until(() => chat.pending?.id === 'q1', 'q1');
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'q1', answers: { '¿Qué enfoque?': 'B' } });
  pipeline.sendChat(task.issue, chat.id, 'y otra cosa');
  assert.equal((await first).behavior, 'allow');
  assert.equal(chat.messages.find((m) => m.toolUseId === 'q1').status, 'answered');
  assert.equal(chat.notes.length, 1);
  // El mensaje gana: la respuesta tardía del diálogo se rechaza con 409.
  const second = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q2'));
  await until(() => chat.pending?.id === 'q2', 'q2');
  pipeline.sendChat(task.issue, chat.id, 'otra más');
  await assert.rejects(pipeline.answerChatPending(task.issue, chat.id, { id: 'q2', answers: { '¿Qué enfoque?': 'A' } }), (e) => e.code === 'PENDING_GONE');
  assert.equal((await second).behavior, 'deny');
});

test('la pregunta de un chat no se libera por lo que se escribe en otro', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = liveTurn(task, chat);
  const other = chats.addChatTo(task, {});
  liveTurn(task, other);
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q1'));
  await until(() => chat.pending?.id === 'q1', 'q1');
  pipeline.sendChat(task.issue, other.id, 'en el otro chat');
  assert.equal(chat.pending?.id, 'q1');
  assert.equal(other.notes.length, 1);
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'q1', decision: 'skip' });
  await parked;
});

// La marca <respondida/>: Claude la pone al principio de su respuesta cuando lo
// escrito contestaba la pregunta soltada. El tablero la quita siempre y solo la
// lee mientras una tarjeta soltada la espera.
const say = (task, chat, live, text) => pipeline.onChatEventOf(task, chat, live, { kind: 'text', text });
const lastSaid = (chat) => chat.messages.filter((m) => m.role === 'assistant').at(-1)?.text;
async function released(text = 'la A, la rápida', id = 'q1', setup = null) {
  const task = setup?.task ?? freshTask();
  const chat = setup?.chat ?? task.chats[0];
  const live = setup?.live ?? liveTurn(task, chat);
  live.ownTurn = true;
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx(id));
  await until(() => chat.pending?.id === id, id);
  const card = chat.messages.find((m) => m.toolUseId === id);
  pipeline.sendChat(task.issue, chat.id, text);
  const result = await parked;
  return { task, chat, live, card, result };
}

test('marca presente: se quita del texto y la tarjeta pasa a «respondida por el chat» con lo escrito', async () => {
  const { task, chat, live, card } = await released();
  say(task, chat, live, '<respondida/>\n\nVale, voy con la A.');
  assert.equal(lastSaid(chat), 'Vale, voy con la A.');
  assert.equal(card.status, 'skipped', 'no es una respuesta del diálogo');
  assert.equal(card.via, 'chat');
  assert.equal(card.answeredViaChat, true);
  assert.equal(card.awaitsMark, false);
  assert.equal(card.chatText, 'la A, la rápida');
  assert.ok(!chat.messages.some((m) => /respondida/i.test(m.text ?? '')), 'la marca no llega al chat');
  assert.doesNotMatch(chat.title, /respondida/i);
});

test('marca ausente: la tarjeta sigue esperando mientras dura el turno y al cerrarse queda neutra («soltada»)', async () => {
  const { task, chat, live, card } = await released('y el deploy de ayer?');
  say(task, chat, live, 'El deploy de ayer salió bien.');
  assert.equal(card.awaitsMark, true, 'un texto sin marca no cierra la ventana');
  assert.equal(card.answeredViaChat, undefined);
  live.session.busy = true;
  pipeline.onChatEventOf(task, chat, live, { kind: 'turn_end' });
  assert.equal(card.awaitsMark, false);
  say(task, chat, live, '<respondida/> otra cosa');
  assert.equal(lastSaid(chat), 'otra cosa', 'fuera de la ventana solo se quita');
  assert.equal(card.answeredViaChat, undefined);
});

test('marca en un bloque posterior del mismo turno (tras una frase y una herramienta): cambia la tarjeta', async () => {
  const { task, chat, live, card } = await released('la A');
  say(task, chat, live, 'Lo miro un momento.');
  pipeline.onChatEventOf(task, chat, live, { kind: 'tool', id: 't1', name: 'Read', parentId: null, input: 'a.js', args: { file_path: 'a.js' } });
  say(task, chat, live, '<respondida/>Vale, voy con la A.');
  assert.equal(card.answeredViaChat, true);
  assert.equal(card.awaitsMark, false);
  assert.equal(lastSaid(chat), 'Vale, voy con la A.');
});

test('marca con espacios y saltos delante, en mayúsculas o con espacio antes de la barra', async () => {
  for (const text of ['  \n <RESPONDIDA/> Sí.', '\n<Respondida />\nSí.', '<respondida>Sí.']) {
    const { task, chat, live, card } = await released();
    say(task, chat, live, text);
    assert.equal(lastSaid(chat), 'Sí.', JSON.stringify(text));
    assert.equal(card.answeredViaChat, true, JSON.stringify(text));
  }
});

test('marca sola en el bloque: no deja burbuja vacía y la tarjeta cambia igual', async () => {
  const { task, chat, live, card } = await released();
  const before = chat.messages.filter((m) => m.role === 'assistant').length;
  say(task, chat, live, '  <respondida/>  ');
  assert.equal(chat.messages.filter((m) => m.role === 'assistant').length, before);
  assert.equal(card.answeredViaChat, true);
});

test('marca justo tras un <voz> inicial: cuenta, y el resumen hablado se conserva', async () => {
  const { task, chat, live, card } = await released();
  say(task, chat, live, '<voz>Hecho, voy con la A.</voz>\n<respondida/>\nEl detalle va aquí.');
  assert.equal(lastSaid(chat), '<voz>Hecho, voy con la A.</voz>\n\nEl detalle va aquí.');
  assert.equal(card.answeredViaChat, true);
});

test('marca en medio del texto: no es la marca, se conserva tal cual y la tarjeta queda neutra', async () => {
  const { task, chat, live, card } = await released();
  say(task, chat, live, 'Si contestaba, pondría <respondida/> al principio.');
  assert.equal(lastSaid(chat), 'Si contestaba, pondría <respondida/> al principio.');
  assert.equal(card.answeredViaChat, undefined);
  assert.equal(card.awaitsMark, true, 'no era la marca: la tarjeta sigue esperando hasta que acabe el turno');
});

test('sin tarjeta soltada: la marca se quita y no pasa nada más', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = liveTurn(task, chat);
  live.ownTurn = true;
  say(task, chat, live, '<respondida/>Hola.');
  assert.equal(lastSaid(chat), 'Hola.');
  assert.ok(!chat.messages.some((m) => m.role === 'question'));
});

test('un texto de Claude antes de la suelta no cambia nada; la tarjeta soltada sigue esperando la marca', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = liveTurn(task, chat);
  live.ownTurn = true;
  say(task, chat, live, '<respondida/>Antes de preguntar.');
  assert.equal(lastSaid(chat), 'Antes de preguntar.');
  const { card } = await released('la B', 'q1', { task, chat, live });
  assert.equal(card.awaitsMark, true);
  assert.equal(card.answeredViaChat, undefined);
});

test('dos sueltas seguidas: solo la última espera la marca y solo ella cambia', async () => {
  const first = await released('nada de eso');
  const second = await released('la A', 'q2', first);
  assert.equal(first.card.awaitsMark, false, 'la primera ya no espera');
  assert.equal(second.card.awaitsMark, true);
  say(first.task, first.chat, first.live, '<respondida/>Vale, la A.');
  assert.equal(second.card.answeredViaChat, true);
  assert.equal(first.card.answeredViaChat, undefined);
});

test('en un turno que el proceso arrancó solo (ownTurn falso) la marca se lee antes del deduplicado', async () => {
  const { task, chat, live, card } = await released();
  live.ownTurn = false;
  say(task, chat, live, '<respondida/>Voy con la A.');
  assert.equal(card.answeredViaChat, true);
  assert.equal(lastSaid(chat), 'Voy con la A.');
  // Lo mismo dicho otra vez, con o sin marca, sigue siendo un repetido.
  const count = chat.messages.length;
  say(task, chat, live, '<respondida/>Voy con la A.');
  assert.equal(chat.messages.length, count);
});

test('fin de turno o cierre de la sesión con la tarjeta esperando: queda neutra y una marca tardía no cuenta', async () => {
  for (const ev of [{ kind: 'turn_end' }, { kind: 'session_closed' }]) {
    const { task, chat, live, card } = await released();
    live.session.busy = true;   // un turn_end con la sesión aún ocupada: sin el resto del cierre
    pipeline.onChatEventOf(task, chat, live, ev);
    assert.equal(card.awaitsMark, false, ev.kind);
    live.ownTurn = true;
    say(task, chat, live, '<respondida/>Tarde.');
    assert.equal(card.answeredViaChat, undefined, ev.kind);
    assert.equal(lastSaid(chat), 'Tarde.', ev.kind);
  }
});

test('lo escrito lleva sus adjuntos y la regla de voz dentro de la suelta', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = liveTurn(task, chat);
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q1'));
  await until(() => chat.pending?.id === 'q1', 'q1');
  pipeline.sendChat(task.issue, chat.id, 'mira esto', [{ name: 'shot.png', path: '/att/shot.png' }], { voice: true });
  const { message } = await parked;
  assert.match(message, /mira esto\n\nEl usuario adjuntó estos archivos[\s\S]*- \/att\/shot\.png/);
  assert.match(message, /\[Modo voz\]/);
  assert.ok(message.indexOf('<respondida/>') < message.indexOf('[Modo voz]'), 'la regla de voz va al final');
  assert.deepEqual(lastUser(chat).attachments, ['shot.png']);
  assert.equal((chat.notes ?? []).length, 0);
});

test('en un runner, los adjuntos de lo escrito llegan con la ruta de esa máquina (putAttachment)', async () => {
  const { machineOf } = await import('../src/machine.js');
  const task = freshTask();
  const chat = task.chats[0];
  const live = liveTurn(task, chat);
  const proto = Object.getPrototypeOf(machineOf(task));
  const saved = proto.putAttachment;
  const calls = [];
  proto.putAttachment = async (scope, localPath, name) => { calls.push([scope, localPath, name]); return `/runner/att/${scope}/${name}`; };
  try {
    const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q1'));
    await until(() => chat.pending?.id === 'q1', 'q1');
    pipeline.sendChat(task.issue, chat.id, 'mira esto', [{ name: 'shot.png', path: 'C:/board/uploads/shot.png' }]);
    assert.equal(chat.pending, null, 'la pregunta se suelta ya, sin esperar a la copia');
    await assert.rejects(pipeline.answerChatPending(task.issue, chat.id, { id: 'q1', answers: { '¿Qué enfoque?': 'A' } }), (e) => e.code === 'PENDING_GONE');
    const { message } = await parked;
    assert.deepEqual(calls, [[String(task.issue), 'C:/board/uploads/shot.png', 'shot.png']]);
    assert.match(message, new RegExp(`- /runner/att/${task.issue}/shot\\.png`));
    assert.doesNotMatch(message, /C:\/board\/uploads/);

    // Una copia que falla suelta la pregunta igual, y lo dice sin rutas.
    proto.putAttachment = async () => { throw new Error('runner caído'); };
    const again = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q2'));
    await until(() => chat.pending?.id === 'q2', 'q2');
    pipeline.sendChat(task.issue, chat.id, 'y esta', [{ name: 'otra.png', path: 'C:/board/uploads/otra.png' }]);
    const failed = await again;
    assert.equal(failed.behavior, 'deny');
    assert.match(failed.message, /y esta/);
    assert.match(failed.message, /no se pudieron copiar[^\n]*otra\.png/);
    assert.doesNotMatch(failed.message, /C:\/board\/uploads/);
  } finally {
    proto.putAttachment = saved;
  }
});

test('el estado de la tarjeta (neutra o respondida por el chat) llega al disco como el resto', async () => {
  const marked = await released('la A');
  say(marked.task, marked.chat, marked.live, '<respondida/>Vale.');
  const neutral = await released('otra cosa');
  say(neutral.task, neutral.chat, neutral.live, 'Bien.');
  store.flush();
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const all = [];
  const walk = (dir) => { for (const n of readdirSync(dir)) { const f = path.join(dir, n); if (statSync(f).isDirectory()) walk(f); else all.push(readFileSync(f, 'utf8')); } };
  walk(dataDir);
  const disk = all.join('\n');
  const m = JSON.stringify(marked.card);
  const n = JSON.stringify(neutral.card);
  assert.ok(disk.includes(m), 'la respondida se guarda con su campo');
  assert.ok(disk.includes(n), 'la neutra se guarda tal cual');
  assert.match(m, /"awaitsMark":false/);
  assert.match(m, /"answeredViaChat":true/);
  assert.doesNotMatch(n, /answeredViaChat/);
  assert.ok(disk.includes('"text":"Vale."') && !disk.includes('<respondida/>Vale'), 'la marca no se guarda en el historial');
});

// La herramienta soltada por el chat, en el grupo de actividad: su resultado es
// la instrucción para Claude (con la marca), que no se muestra ni se guarda, y
// no es un fallo. Otra pregunta rechazada sigue contando como tal.
test('la AskUserQuestion soltada por el chat sale en la actividad como hecha, con lo escrito, en vivo y en disco', async () => {
  const task = freshTask();
  const chat = task.chats[0];
  const live = liveTurn(task, chat);
  pipeline.onChatEventOf(task, chat, live, { kind: 'turn_start' });
  const tree = live.activity;
  const ev = (e) => pipeline.onChatEventOf(task, chat, live, e);
  ev({ kind: 'tool', id: 'q1', name: 'AskUserQuestion', parentId: null, input: '¿Qué enfoque?', args: { questions } });
  const parked = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q1'));
  await until(() => chat.pending?.id === 'q1', 'q1');
  pipeline.sendChat(task.issue, chat.id, 'la rápida, la A');
  const { message } = await parked;
  assert.match(message, /<respondida\/>/, 'Claude recibe la instrucción entera');
  ev({ kind: 'tool_end', id: 'q1', parentId: null, ok: false, output: message, structured: message, denied: false });

  // Otra pregunta rechazada por otro motivo («Que decida Claude») sigue siendo un error.
  ev({ kind: 'tool', id: 'q2', name: 'AskUserQuestion', parentId: null, input: '¿Qué enfoque?', args: { questions } });
  const other = pipeline.chatCanUseTool(task, chat, live, 'AskUserQuestion', { questions }, ctx('q2'));
  await until(() => chat.pending?.id === 'q2', 'q2');
  await pipeline.answerChatPending(task.issue, chat.id, { id: 'q2', decision: 'skip' });
  const skipped = await other;
  ev({ kind: 'tool_end', id: 'q2', parentId: null, ok: false, output: skipped.message, structured: null, denied: false });

  const q1 = tree.items.find((i) => i.id === 'q1');
  const q2 = tree.items.find((i) => i.id === 'q2');
  assert.equal(q1.status, 'done', 'no cuenta como fallida');
  assert.equal(q1.output, 'la rápida, la A');
  assert.doesNotMatch(JSON.stringify(q1), /respondida|escribió en el chat/);
  assert.equal(q2.status, 'error');
  assert.match(q2.output, /mejor criterio/);

  store.flush();
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const all = [];
  const walk = (dir) => { for (const n of readdirSync(dir)) { const f = path.join(dir, n); if (statSync(f).isDirectory()) walk(f); else all.push(readFileSync(f, 'utf8')); } };
  walk(dataDir);
  const disk = all.join('\n');
  assert.ok(disk.includes(JSON.stringify(q1)), 'el elemento se guarda como se ve: hecho y con lo escrito');
  assert.ok(!disk.includes('escribió en el chat:'), 'la instrucción no llega al disco');
});
