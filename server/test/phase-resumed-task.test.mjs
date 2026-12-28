// A resumed task keeps its `task_id` and gets a new `run_id`. A phase must not
// close the channel because of a late frame of an earlier run, and a late frame
// must not bring back a task that is over (the phase would wait ten minutes).
// No real session: `claudeHooks.query` is the seam, as in `phase-channel.test.mjs`.
import './isolate.mjs';   // first: `claude.js` reaches the data directory
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

import { runClaude, claudeHooks } from '../src/claude.js';

const original = { query: claudeHooks.query, taskGraceMs: claudeHooks.taskGraceMs, reportSettleMs: claudeHooks.reportSettleMs };
const restore = () => Object.assign(claudeHooks, original);
beforeEach(() => {
  restore();
  // Long enough for every script here, short enough for a hang to show as a warning.
  claudeHooks.taskGraceMs = 300;
  claudeHooks.reportSettleMs = 30;
});
after(restore);

const tick = () => new Promise((resolve) => { setImmediate(resolve); });
const sys = (subtype, extra) => ({ type: 'system', subtype, session_id: 's1', ...extra });
const init = sys('init', { model: 'haiku' });
const started = (task_id, run_id, extra = {}) => sys('task_started', { task_id, run_id, description: 'x', task_type: 'local_bash', is_backgrounded: true, ...extra });
const done = (task_id, run_id) => sys('task_notification', { task_id, run_id, status: 'completed', summary: '' });
const level = (...rows) => sys('background_tasks_changed', {
  tasks: rows.map(([task_id, run_id, task_type = 'local_bash']) => ({ task_id, run_id, task_type, description: 'x' })),
});
const result = (text, uuid) => ({
  type: 'result', subtype: 'success', result: text, num_turns: 1, total_cost_usd: 0, session_id: 's1',
  ...(uuid ? { user_message_uuid: uuid } : {}),
});

/** `before` runs inside the sealed turn; `later` maps a label to a frame, and
 *  the answer says, per label, whether the channel was closed after it. */
async function phase(before, later, tail = []) {
  let closed = false;
  const at = {};
  const warnings = [];
  claudeHooks.query = ({ prompt }) => (async function* stream() {
    const sent = [];
    (async () => { for await (const m of prompt) sent.push(m); closed = true; })();
    await tick();
    yield init;
    yield* before;
    yield result('SEALED', sent[0].uuid);
    await tick();
    at.sealed = closed;
    for (const [label, frame] of later) {
      yield frame;
      await tick();
      at[label] = closed;
    }
    yield* tail;
    for (let i = 0; i < 1000 && !closed; i += 1) await new Promise((r) => { setTimeout(r, 1); });
  })();
  const r = await runClaude({
    cwd: '/wt/x', model: 'haiku', prompt: 'go', trackQuota: false,
    onEvent: (ev) => { if (ev.kind === 'warn') warnings.push(ev.warning); },
  });
  return { r, at, warnings };
}

test('a late notification of an earlier run does not end the phase while the resumed run works', async () => {
  const { at, warnings } = await phase(
    [started('T', 'r1'), started('T', 'r2'), level(['T', 'r2'])],
    [['late', done('T', 'r1')], ['own', done('T', 'r2')]],
  );
  assert.deepEqual(at, { sealed: false, late: false, own: true });
  assert.deepEqual(warnings, [], 'the grace cap did not fire');
});

test('a run known only from the level also makes the earlier notification late', async () => {
  const { at } = await phase(
    [started('T', 'r1'), level(['T', 'r2'])],
    [['late', done('T', 'r1')], ['gone', level()]],
  );
  assert.deepEqual(at, { sealed: false, late: false, gone: true });
});

test('the answer of a resumed subagent is awaited, not given up at the late notification', async () => {
  const agent = { task_type: 'local_agent' };
  const { r, at } = await phase(
    [started('A', 'r1', agent), started('A', 'r2', agent)],
    [['late', done('A', 'r1')], ['ownTurn', init], ['waiting', result('STILL WAITING')], ['report', done('A', 'r2')]],
    [init, result('PLAN')],
  );
  assert.equal(at.waiting, false);
  assert.equal(r.resultText, 'PLAN');
  assert.equal(r.stats.answerFrom, 'post');
});

test('a level that still names the earlier run neither drops the resumed one nor revives it', async () => {
  const { at, warnings } = await phase(
    [started('T', 'r1'), started('T', 'r2'), started('U', 'u1')],
    [['stale', level(['T', 'r1'])], ['own', done('T', 'r2')]],
  );
  assert.deepEqual(at, { sealed: false, stale: false, own: true });
  assert.deepEqual(warnings, []);

  const over = await phase(
    [started('T', 'r2'), started('U', 'u1')],
    [['one', done('T', 'r2')], ['stale', level(['T', 'r1'])]],
  );
  assert.deepEqual(over.at, { sealed: false, one: false, stale: true });
});

test('a task_started that arrives late does not bring a finished task back', async () => {
  for (const [name, before] of [
    ['of an earlier run', [started('T', 'r2'), done('T', 'r2'), started('T', 'r1')]],
    ['of the run that is over', [level(['T', 'r1']), done('T', 'r1'), level(), started('T', 'r1')]],
  ]) {
    const { at, warnings } = await phase(before, []);
    assert.equal(at.sealed, true, name);
    assert.deepEqual(warnings, [], name);
  }
});

test('a task resumed after it ended counts again', async () => {
  const { at } = await phase(
    [started('T', 'r1'), done('T', 'r1'), started('T', 'r2')],
    [['own', done('T', 'r2')]],
  );
  assert.deepEqual(at, { sealed: false, own: true });
});

test('the level still wins: a resumed run that leaves with no notification frees the phase', async () => {
  const { at } = await phase(
    [started('T', 'r1'), started('T', 'r2')],
    [['late', done('T', 'r1')], ['gone', level()]],
  );
  assert.deepEqual(at, { sealed: false, late: false, gone: true });
});

test('frames without run_id work as before', async () => {
  const { at } = await phase(
    [started('T'), done('T'), started('T')],
    [['own', done('T')]],
  );
  assert.deepEqual(at, { sealed: false, own: true });
});

// The level lists background tasks only, so it drops a foreground one. That is
// wanted here: the turn that a foreground task blocks holds the channel, and a
// foreground task kept after a lost notification would cost the grace cap.
test('a foreground task dropped by the level: its turn holds the channel, and it leaves no wait behind', async () => {
  const fg = { is_backgrounded: false, task_type: 'local_agent' };
  const { at, warnings } = await phase(
    [started('B', 'b1')],
    [['turn', init], ['fg', started('F', 'f1', fg)], ['drop', level()], ['end', result('later')]],
  );
  assert.deepEqual(at, { sealed: false, turn: false, fg: false, drop: false, end: true });
  assert.deepEqual(warnings, []);
});
