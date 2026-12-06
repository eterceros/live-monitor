// Plan changes approved by the board. During the fix, a plan task's session
// may propose a change to the plan (`mcp__plan__propose_change`). By default
// the board applies a valid one by itself — logged, and shown on the plan's
// bubble — and asks the person only from the third change to the same task;
// `planChangeApproval: 'ask'` goes back to asking every time. Driven through
// the real fix host with a fake session that calls the real tool handler.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './teardown.mjs';

const dataDir = tempDir('hfsmon-plan-auto-');
process.env.HFSMON_DATA_DIR = dataDir;
process.env.HFSMON_NO_AUTOSTART = '1';

let pipeline;
let store;
let newPlanRecord;
before(async () => {
  pipeline = await import('../src/pipeline.js');
  ({ store } = await import('../src/store.js'));
  ({ newPlanRecord } = await import('../src/planexec.js'));
});

let n = 9700;
function freshTask(fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  task.worktreePath = tempDir(`hfsmon-wt-${n}-`);
  task.branch = `feat/${n}-x`;
  return Object.assign(task, fields);
}

function freshRecord() {
  const record = newPlanRecord({
    id: `p${n}`,
    tasks: [{ id: 't1', what: 'haz algo', files: ['a.txt'], dependsOn: [], check: 'check-0' }],
    waves: [['t1']],
  });
  record.status = 'running';
  const t = record.tasks[0];
  t.sessionId = 'SESSION-1';
  t.attempts = 2;
  t.lastFailure = { kind: 'check', output: 'boom', signature: 'boom', fingerprint: 'f' };
  return { record, t };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i += 1) await tick(); assert.ok(fn(), 'timeout waiting'); };
const toolOf = (mcpServers) => mcpServers.plan.instance._registeredTools.propose_change.handler;

/**
 * One repair turn whose session proposes `check-<k>`. With `answer`, a parked
 * question is answered with it; without, the turn fails the test if anything
 * is parked. Returns the tool's reply and whether a question was parked.
 */
async function proposeOnce(task, host, t, k, { answer = null } = {}) {
  let reply;
  let parked = false;
  pipeline.fixHooks.runClaude = async (options) => {
    const proposing = toolOf(options.mcpServers)({ reason: `intento ${k}`, check: `check-${k}` }, {});
    if (answer) {
      await until(() => task.pending?.id?.startsWith('planchange:'));
      parked = true;
      const q = task.pending.questions[0].question;
      pipeline.answerTaskPending(task.issue, { id: task.pending.id, answers: { [q]: answer } });
    } else {
      // Long enough for a question to be parked, if the host were to park one.
      await tick(20);
      parked = Boolean(task.pending);
    }
    reply = await proposing;
    return { ok: true, sessionId: 'SESSION-1' };
  };
  await host.repair(t);
  return { reply, parked };
}

test('1.º y 2.º cambio de la misma tarea: se aplican solos, sin aparcar pregunta, y quedan en el log y en la burbuja', async () => {
  const task = freshTask();
  const { record, t } = freshRecord();
  const chat = task.chats[0];
  const bubble = store.pushChat(task, chat, { role: 'plan', source: 'board', scope: 'task', version: 1, status: 'approved', ts: new Date().toISOString() });
  record.messageId = bubble.id;
  task.workPlan = record;
  const host = pipeline.planHostsForTest.fixPlanHost(task, record);

  const first = await proposeOnce(task, host, t, 1);
  assert.equal(first.parked, false, 'no se aparcó ninguna pregunta');
  assert.ok(!first.reply.isError);
  assert.match(first.reply.content[0].text, /^Aplicado: el tablero lo aprobó solo/);
  assert.equal(t.check, 'check-1');

  const second = await proposeOnce(task, host, t, 2);
  assert.equal(second.parked, false);
  assert.equal(t.check, 'check-2');
  assert.deepEqual(record.replans, { t1: 2 });
  assert.deepEqual(record.changes.map((c) => c.approvedBy), ['board', 'board']);
  assert.ok(task.log.some((l) => /plan changed .*approved by the board: change 1 to t1/.test(l.line)));
  assert.ok(task.log.some((l) => /approved by the board: change 2 to t1/.test(l.line)));

  const shown = chat.messages.find((m) => m.id === bubble.id);
  assert.equal(shown.changes.length, 2, 'la burbuja del plan lleva los cambios');
  assert.deepEqual(shown.changes.map((c) => [c.taskId, c.after.check, c.approvedBy]), [['t1', 'check-1', 'board'], ['t1', 'check-2', 'board']]);
  assert.ok(shown.progress);
});

test('3.er cambio de la misma tarea: se pregunta a la persona, y se aplica solo con su sí', async () => {
  const task = freshTask();
  const { record, t } = freshRecord();
  const host = pipeline.planHostsForTest.fixPlanHost(task, record);
  await proposeOnce(task, host, t, 1);
  await proposeOnce(task, host, t, 2);

  const third = await proposeOnce(task, host, t, 3, { answer: 'No aplicar' });
  assert.equal(third.parked, true, 'el tercero se pregunta');
  assert.equal(third.reply.isError, true);
  assert.equal(t.check, 'check-2', 'sin su sí no cambia nada');
  assert.deepEqual(record.replans, { t1: 2 });

  // Still the third change of t1: asked again, and applied with the yes.
  const again = await proposeOnce(task, host, t, 3, { answer: 'Aplicar el cambio' });
  assert.equal(again.parked, true);
  assert.equal(t.check, 'check-3');
  assert.equal(record.changes.at(-1).approvedBy, 'person');
  assert.deepEqual(record.replans, { t1: 3 });
});

test('la cuenta es por tarea del plan: otra tarea empieza de cero', async () => {
  const task = freshTask();
  const { record, t } = freshRecord();
  record.replans = { other: 5 };
  const host = pipeline.planHostsForTest.fixPlanHost(task, record);
  const r = await proposeOnce(task, host, t, 1);
  assert.equal(r.parked, false);
  assert.deepEqual(record.replans, { other: 5, t1: 1 });
});

test('en modo «preguntar siempre», el primer cambio ya se pregunta', async () => {
  const task = freshTask({ planChangeApproval: 'ask' });
  const { record, t } = freshRecord();
  const host = pipeline.planHostsForTest.fixPlanHost(task, record);
  const r = await proposeOnce(task, host, t, 1, { answer: 'Aplicar el cambio' });
  assert.equal(r.parked, true);
  assert.equal(t.check, 'check-1');
  assert.equal(record.changes.at(-1).approvedBy, 'person');
});

test('una propuesta inválida se rechaza también con aprobación automática', async () => {
  const task = freshTask();
  const { record, t } = freshRecord();
  const host = pipeline.planHostsForTest.fixPlanHost(task, record);
  let reply;
  pipeline.fixHooks.runClaude = async (options) => {
    reply = await toolOf(options.mcpServers)({ reason: 'x', check: 'check-0' }, {});   // same check: no change
    return { ok: true, sessionId: 'S' };
  };
  await host.repair(t);
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /Corrígelo y vuelve a proponerlo/);
  assert.equal(record.changes ?? undefined, undefined);
  assert.equal(record.replans ?? undefined, undefined);
});

test('la cuenta vive en el registro del plan: tras recargar la tarea, el tercer cambio se sigue preguntando', async () => {
  const task = freshTask();
  const { record, t } = freshRecord();
  task.workPlan = record;
  const host = pipeline.planHostsForTest.fixPlanHost(task, record);
  await proposeOnce(task, host, t, 1);
  await proposeOnce(task, host, t, 2);
  store.touch(task);

  // What a restart reads back: the record as it was written.
  const reloaded = JSON.parse(JSON.stringify(task.workPlan));
  assert.deepEqual(reloaded.replans, { t1: 2 });
  task.workPlan = reloaded;
  const host2 = pipeline.planHostsForTest.fixPlanHost(task, reloaded);
  const t2 = reloaded.tasks.find((x) => x.id === 't1');
  const r = await proposeOnce(task, host2, t2, 3, { answer: 'Aplicar el cambio' });
  assert.equal(r.parked, true, 'tras recargar, el tercero se pregunta');
  assert.equal(t2.check, 'check-3');
});

test('setPlanChangeApproval acepta auto, ask o follow, y nada más', () => {
  const task = freshTask();
  const key = `hfs#${task.issue}`;
  assert.equal(pipeline.planChangeApprovalOf(task), 'auto', 'por defecto, el tablero aprueba');
  assert.equal(pipeline.setPlanChangeApproval(key, 'ask'), 'ask');
  assert.equal(task.planChangeApproval, 'ask');
  assert.equal(pipeline.planChangeApprovalOf(task), 'ask');
  assert.equal(pipeline.setPlanChangeApproval(key, 'auto'), 'auto');
  assert.throws(() => pipeline.setPlanChangeApproval(key, 'on'), /mode must be auto, ask or follow/);
  assert.throws(() => pipeline.setPlanChangeApproval('hfs#999999999', 'ask'), /Unknown task/);
});

test('las tareas que añade un cambio heredan la cuenta de la tarea que lo propuso', async () => {
  const task = freshTask();
  const { record, t } = freshRecord();
  const host = pipeline.planHostsForTest.fixPlanHost(task, record);
  pipeline.fixHooks.runClaude = async (options) => {
    await toolOf(options.mcpServers)({
      reason: 'falta un paso',
      newTasks: [{ id: 'n1', what: 'paso nuevo', files: ['b.txt'], dependsOn: ['t1'] }],
    }, {});
    return { ok: true, sessionId: 'S' };
  };
  await host.repair(t);
  assert.deepEqual(record.replans, { t1: 1, n1: 1 }, 'n1 no empieza de cero');
  assert.equal(record.changes.at(-1).approvedBy, 'board');
});

test(`tope por plan: tras ${4} cambios aprobados por el tablero, el siguiente se pregunta aunque sea el 1.º de su tarea`, async () => {
  const task = freshTask();
  const { record, t } = freshRecord();
  assert.equal(pipeline.PLAN_AUTO_CHANGES_MAX, 4);
  record.changes = Array.from({ length: pipeline.PLAN_AUTO_CHANGES_MAX }, (_, i) => ({ taskId: `x${i}`, approvedBy: 'board' }));
  const host = pipeline.planHostsForTest.fixPlanHost(task, record);
  const r = await proposeOnce(task, host, t, 1, { answer: 'Aplicar el cambio' });
  assert.equal(r.parked, true, 'se pregunta a la persona');
  assert.equal(record.changes.at(-1).approvedBy, 'person');
});

test('el prompt de reparación dice quién aprueba, según el modo de la tarea', async () => {
  const prompts = [];
  for (const mode of ['auto', 'ask']) {
    const task = freshTask({ planChangeApproval: mode });
    const { record, t } = freshRecord();
    const host = pipeline.planHostsForTest.fixPlanHost(task, record);
    pipeline.fixHooks.runClaude = async (options) => { prompts.push(options.prompt); return { ok: true, sessionId: 'S' }; };
    await host.repair(t);
  }
  assert.match(prompts[0], /El tablero aprueba solo los primeros cambios \(hasta 2 por tarea, 4 en todo el plan\)/);
  assert.doesNotMatch(prompts[0], /nada cambia sin su sí/);
  assert.match(prompts[1], /La persona decide; nada cambia sin su sí/);
});

test('con «Aprobar plan» activado, los cambios del plan se preguntan por defecto; el interruptor de la tarjeta manda', async () => {
  const task = freshTask({ approvePlan: 'on' });
  assert.equal(pipeline.planChangeApprovalOf(task), 'ask', 'quien aprueba el plan aprueba sus cambios');
  const { record, t } = freshRecord();
  const host = pipeline.planHostsForTest.fixPlanHost(task, record);
  const r = await proposeOnce(task, host, t, 1, { answer: 'Aplicar el cambio' });
  assert.equal(r.parked, true, 'el primer cambio ya se pregunta');

  task.planChangeApproval = 'auto';
  assert.equal(pipeline.planChangeApprovalOf(task), 'auto', 'elegido en la tarjeta, gana');
  assert.equal(pipeline.planChangeApprovalOf(freshTask({ approvePlan: 'off' })), 'auto');
});

test('«follow» devuelve la tarea a seguir «Aprobar plan»; ask y auto la fijan', () => {
  const task = freshTask({ approvePlan: 'on' });
  const key = `hfs#${task.issue}`;
  pipeline.setPlanChangeApproval(key, 'auto');
  assert.equal(pipeline.planChangeApprovalOf(task), 'auto', 'fijado en la tarjeta');
  pipeline.setPlanChangeApproval(key, 'follow');
  assert.equal(task.planChangeApproval, undefined, 'sin elección propia');
  assert.equal(pipeline.planChangeApprovalOf(task), 'ask', 'vuelve a seguir «Aprobar plan»');
  assert.throws(() => pipeline.setPlanChangeApproval(key, 'on'), /mode must be auto, ask or follow/);
});
