// «Detener» a task's pipeline run. The run goes through the real launcher
// (`startPipelineOf`, with its catch and its finally) and opens real
// `runClaude` sessions over a fake SDK query that, like a busy CLI, never ends
// by itself: what ends it is the stop. Nothing here reaches gh, git or a model.
import './isolate.mjs';   // first: the pipeline reaches the data directory
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { runClaude, claudeHooks } from '../src/claude.js';
import { withRetries } from '../src/retry.js';
import { StoppedByUser } from '../src/stop.js';

let pipeline;
let store;
let settings;
let newPlanRecord;
const original = { query: claudeHooks.query, graceEndMs: claudeHooks.graceEndMs, killTree: claudeHooks.killTree };
const originalRun = { run: null, fix: null };

before(async () => {
  pipeline = await import('../src/pipeline.js');
  ({ store } = await import('../src/store.js'));
  ({ settings } = await import('../src/settings.js'));
  ({ newPlanRecord } = await import('../src/planexec.js'));
  settings.update({ autoStart: false, maxActiveTasks: settings.ceiling });
  originalRun.run = pipeline.pipelineHooks.run;
  originalRun.fix = pipeline.fixHooks.runClaude;
});
beforeEach(() => {
  Object.assign(claudeHooks, original);
  claudeHooks.graceEndMs = 20;
  pipeline.pipelineHooks.run = originalRun.run;
  pipeline.fixHooks.runClaude = originalRun.fix;
});
after(() => Object.assign(claudeHooks, original));
// The product unrefs its timers; keep the loop alive while a test awaits one.
const keepAlive = setInterval(() => {}, 60_000);
after(() => clearInterval(keepAlive));

const T = { timeout: 5000 };
const tick = (ms = 5) => new Promise((r) => { setTimeout(r, ms); });
const until = async (fn, what = 'condition') => {
  for (let i = 0; i < 400 && !fn(); i += 1) await tick();
  assert.ok(fn(), `timeout waiting for ${what}`);
};

let n = 8800;
function freshTask(fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  return Object.assign(task, { branch: `feat/${n}-x`, worktreePath: `/tmp/hfsmon-stop-wt-${n}` }, fields);
}
const keyOf = (task) => `hfs#${task.issue}`;

/**
 * A fake SDK: every query hangs (no frame after `init`) until `endsOn` is
 * called on it — 'interrupt' or 'close' — and records the order of what the
 * board called. `pid` is reported as the CLI's, so the kill seam is reached.
 */
function hungSdk({ endsOn = 'interrupt', pid = 4242 } = {}) {
  const sdk = { queries: 0, order: [], kills: [] };
  claudeHooks.killTree = async (p) => { sdk.kills.push(p); sdk.order.push('kill'); };
  // Never the real process table for a made-up pid.
  claudeHooks.captureTree = async () => [];
  claudeHooks.query = ({ prompt, options }) => {
    sdk.queries += 1;
    (async () => { for await (const _ of prompt) { /* the prompt is consumed */ } })();
    if (pid != null) options.onProcessSpawned?.(pid);
    let wake = null;
    let ended = false;
    let sentInit = false;
    const end = () => { ended = true; wake?.(); };
    return {
      interrupt: async () => { sdk.order.push('interrupt'); if (endsOn === 'interrupt') end(); },
      close: () => { sdk.order.push('close'); if (endsOn === 'close') end(); },
      next: async () => {
        if (!sentInit) { sentInit = true; return { value: { type: 'system', subtype: 'init', session_id: 'sess-stop', model: 'm' }, done: false }; }
        while (!ended) await new Promise((r) => { wake = r; });
        return { value: undefined, done: true };
      },
      return: async () => ({ value: undefined, done: true }),
      [Symbol.asyncIterator]() { return this; },
    };
  };
  return sdk;
}

const session = () => runClaude({ cwd: '/wt/x', model: 'haiku', prompt: 'haz algo', trackQuota: false, machine: { name: 'local' } });

test('detener corta la sesión (interrupt → kill → close) y deja la tarea en error, en su fase, con código stopped', T, async () => {
  const sdk = hungSdk({ endsOn: 'close' });
  const task = freshTask();
  let thrown = null;
  pipeline.pipelineHooks.run = async (t) => {
    t.phase = 'testing';
    try { await session(); } catch (e) { thrown = e; throw e; }
  };
  pipeline.startPipelineOf(task, 'testing');
  await until(() => sdk.queries === 1, 'the session');
  assert.equal(pipeline.isStoppable(keyOf(task)), true);

  assert.deepEqual(pipeline.stopTask(keyOf(task)), { stopping: true });
  assert.equal(pipeline.isStopping(keyOf(task)), true);
  await until(() => !pipeline.isRunning(keyOf(task)), 'the run to end');

  assert.ok(thrown instanceof StoppedByUser, 'runClaude throws the stop');
  assert.deepEqual(sdk.order, ['interrupt', 'kill', 'close']);
  assert.deepEqual(sdk.kills, [4242]);
  assert.equal(task.state, 'error');
  assert.equal(task.phase, 'testing');
  assert.equal(task.errorCode, 'stopped');
  assert.match(task.error, /^Stopped by you at the e2e tests\. Use Retry\.$/);
  assert.equal(pipeline.isStoppable(keyOf(task)), false);
  assert.equal(pipeline.isStopping(keyOf(task)), false);
});

test('una sesión que termina con el interrupt no se mata', T, async () => {
  const sdk = hungSdk({ endsOn: 'interrupt' });
  const task = freshTask();
  pipeline.pipelineHooks.run = async (t) => { t.phase = 'triage'; await session(); };
  pipeline.startPipelineOf(task, 'triage');
  await until(() => sdk.queries === 1);
  pipeline.stopTask(keyOf(task));
  await until(() => !pipeline.isRunning(keyOf(task)));
  assert.deepEqual(sdk.order, ['interrupt']);
  assert.equal(task.errorCode, 'stopped');
  assert.equal(task.phase, 'triage');
});

test('Reintentar reanuda desde la fase en que se detuvo, y tick() no la vuelve a arrancar', T, async () => {
  const sdk = hungSdk();
  const task = freshTask({ classified: true, mode: 'auto' });
  pipeline.pipelineHooks.run = async (t) => { t.phase = 'browser_qa'; await session(); };
  pipeline.startPipelineOf(task, 'browser_qa');
  await until(() => sdk.queries === 1);
  pipeline.stopTask(keyOf(task));
  await until(() => !pipeline.isRunning(keyOf(task)));
  assert.equal(task.state, 'error');

  // With auto-start on, a tick has every chance to start it: it must not.
  const starts = [];
  const control = [];
  pipeline.pipelineHooks.run = async (t, resumeFrom) => {
    (t === task ? starts : control).push(resumeFrom);
    // Off the queue once started, or every tick would start it again.
    if (t !== task) t.state = 'pr_draft';
  };
  // A queued task next to it, so the tick is shown to start what it may.
  const queued = freshTask({ classified: true, mode: 'auto', state: 'assigned' });
  const before = { autoStart: settings.autoStart };
  const noAuto = process.env.HFSMON_NO_AUTOSTART;
  delete process.env.HFSMON_NO_AUTOSTART;
  settings.update({ autoStart: true });
  try {
    pipeline.tick();
    await tick(20);
    assert.ok(control.length >= 1, 'the tick did start the queued task');
    assert.deepEqual(starts, [], 'tick() does not restart a stopped task');
    assert.equal(task.state, 'error');
    await until(() => !pipeline.isRunning(keyOf(queued)));
  } finally {
    settings.update(before);
    if (noAuto !== undefined) process.env.HFSMON_NO_AUTOSTART = noAuto;
  }

  assert.equal(pipeline.retry(keyOf(task)), true);
  await until(() => starts.length === 1);
  assert.deepEqual(starts, ['browser_qa']);
  assert.equal(task.errorCode, null, 'a new run starts without the stop');
  await until(() => !pipeline.isRunning(keyOf(task)));
});

test('tras detener no hay reintento ni ronda de reparación: ninguna sesión nueva arranca', T, async () => {
  const sdk = hungSdk();
  const task = freshTask();
  const seen = { attempts: 0, repair: null };
  pipeline.pipelineHooks.run = async (t) => {
    t.phase = 'fixing';
    try {
      await withRetries(async () => { seen.attempts += 1; await session(); return { ok: true }; }, { max: 3, shouldRetry: () => true });
    } catch (e) {
      // A repair round after the failure, as a phase would try it.
      try { await session(); } catch (again) { seen.repair = again; }
      throw e;
    }
  };
  pipeline.startPipelineOf(task, 'fixing');
  await until(() => sdk.queries === 1);
  pipeline.stopTask(keyOf(task));
  await until(() => !pipeline.isRunning(keyOf(task)));
  assert.equal(seen.attempts, 1, 'withRetries does not retry a stop');
  assert.ok(seen.repair instanceof StoppedByUser, 'the repair session is refused');
  assert.equal(sdk.queries, 1, 'no session after the stop');
  assert.equal(task.errorCode, 'stopped');
});

test('detener durante el plan del fix: el plan queda detenido, sin reintentos de la tarea, y Reintentar lo continúa', T, async () => {
  const sdk = hungSdk();
  const task = freshTask();
  const record = newPlanRecord({
    id: `p${n}`, tasks: [{ id: 't1', what: 'haz algo', files: ['a.txt'], dependsOn: [], check: null }], waves: [['t1']],
  });
  task.workPlan = record;
  pipeline.pipelineHooks.run = async (t) => {
    t.phase = 'fixing';
    await pipeline.fixPhaseOf(t, { number: t.issue, title: t.title, body: '' });
  };
  pipeline.startPipelineOf(task, 'fixing');
  await until(() => sdk.queries === 1, 'the plan task session');
  assert.equal(record.status, 'running');
  pipeline.stopTask(keyOf(task));
  await until(() => !pipeline.isRunning(keyOf(task)));

  assert.equal(record.status, 'stopped');
  assert.equal(sdk.queries, 1, 'the plan task was not retried');
  assert.equal(record.tasks[0].attempts, 1);
  assert.equal(task.state, 'error');
  assert.equal(task.phase, 'fixing');
  assert.equal(task.errorCode, 'stopped');

  const starts = [];
  pipeline.pipelineHooks.run = async (t, resumeFrom) => { starts.push(resumeFrom); };
  assert.equal(pipeline.retry(keyOf(task)), true);
  await until(() => starts.length === 1);
  assert.deepEqual(starts, ['fixing']);
  await until(() => !pipeline.isRunning(keyOf(task)));
});

test('la pregunta aparcada por la ejecución se resuelve al detener: nada queda colgado', T, async () => {
  hungSdk();
  const task = freshTask();
  const record = newPlanRecord({
    id: `q${n}`, tasks: [{ id: 't1', what: 'haz algo', files: ['a.txt'], dependsOn: [], check: 'false' }], waves: [['t1']],
  });
  record.status = 'running';
  record.tasks[0].attempts = 3;
  let answer = null;
  pipeline.pipelineHooks.run = async (t) => {
    t.phase = 'fixing';
    // The board asking what to do with a failed plan task, as the executor does.
    answer = await pipeline.planHostsForTest.fixPlanHost(t, record).ask(record.tasks[0]);
  };
  pipeline.startPipelineOf(task, 'fixing');
  await until(() => task.pending?.kind === 'question', 'the parked question');
  pipeline.stopTask(keyOf(task));
  await until(() => !pipeline.isRunning(keyOf(task)));
  assert.deepEqual(answer, { action: 'stop' });
  assert.equal(task.pending, null);
  assert.equal(task.errorCode, 'stopped', 'a run the person stopped ends stopped even if its body returned');
});

test('409 si la tarea no tiene una ejecución en marcha; detener dos veces no corta dos veces', T, async () => {
  const task = freshTask();
  assert.throws(() => pipeline.stopTask(keyOf(task)), (e) => e.status === 409 && /not running a pipeline/.test(e.message));
  assert.throws(() => pipeline.stopTask('hfs#999999999'), (e) => e.status === 404);

  // `running` without a pipeline run of its own (a move holds it so): not stoppable.
  pipeline.markRunning(keyOf(task), true);
  try {
    assert.throws(() => pipeline.stopTask(keyOf(task)), (e) => e.status === 409);
  } finally {
    pipeline.markRunning(keyOf(task), false);
  }

  const sdk = hungSdk();
  pipeline.pipelineHooks.run = async (t) => { t.phase = 'triage'; await session(); };
  pipeline.startPipelineOf(task, 'triage');
  await until(() => sdk.queries === 1);
  pipeline.stopTask(keyOf(task));
  assert.deepEqual(pipeline.stopTask(keyOf(task)), { stopping: true });
  await until(() => !pipeline.isRunning(keyOf(task)));
  assert.deepEqual(sdk.order, ['interrupt']);
});

test('con el lock de git del worktree tomado, el corte espera a que se suelte', T, async () => {
  const sdk = hungSdk();
  const task = freshTask();
  pipeline.pipelineHooks.run = async (t) => { t.phase = 'triage'; await session(); };
  pipeline.startPipelineOf(task, 'triage');
  await until(() => sdk.queries === 1);
  let release;
  const held = pipeline.gitMutex.runExclusive(task.worktreePath, () => new Promise((r) => { release = r; }));
  await tick();
  pipeline.stopTask(keyOf(task));
  await tick(30);
  assert.deepEqual(sdk.order, [], 'nothing is cut while the lock is held');
  assert.equal(pipeline.isStopping(keyOf(task)), true);
  release();
  await held;
  await until(() => !pipeline.isRunning(keyOf(task)));
  assert.deepEqual(sdk.order, ['interrupt']);
  assert.equal(task.errorCode, 'stopped');
});

test('detener con el plan esperando tu aprobación: la burbuja queda «detenida» y la marca en disco se limpia al terminar', T, async () => {
  hungSdk();
  const task = freshTask();
  const chat = task.chats[0];
  const bubble = store.pushChat(task, chat, { role: 'plan', source: 'board', scope: 'task', version: 1, status: 'pending', ts: new Date().toISOString() });
  pipeline.pipelineHooks.run = async (t) => {
    t.phase = 'fixing';
    t.workPlan = { id: `w${n}`, status: 'ready', version: 1, messageId: bubble.id, awaitingApproval: true };
    await new Promise((resolve) => { t.__wait = resolve; });   // parked like awaitPlanApproval
  };
  pipeline.startPipelineOf(task, 'fixing');
  await until(() => pipeline.isRunning(keyOf(task)), 'the run');
  pipeline.stopTask(keyOf(task));
  assert.ok(task.stopRequestedAt, 'la parada pedida queda en la tarea (y en disco)');
  task.__wait();
  await until(() => !pipeline.isRunning(keyOf(task)), 'the end of the run');
  assert.equal(task.errorCode, 'stopped');
  assert.equal(chat.messages.find((m) => m.id === bubble.id).status, 'stopped', 'sin «esperando tu decisión»');
  assert.equal(task.stopRequestedAt, undefined);
});
