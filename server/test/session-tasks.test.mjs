import './isolate.mjs';   // first: isolates the data directory
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ChatSession } from '../src/session.js';

/** A session whose process says exactly what the test feeds it, frame by frame. */
async function liveSession(t, { idleMs = 0 } = {}) {
  const events = [];
  const processes = [];
  const queryFn = ({ prompt }) => {
    const frames = [];
    let wake = null;
    let closed = false;
    const poke = () => { wake?.(); wake = null; };
    const gen = (async function* run() {
      for (;;) {
        while (frames.length) yield frames.shift();
        if (closed) return;
        await new Promise((r) => { wake = r; });
      }
    }());
    gen.close = () => { closed = true; poke(); };
    (async () => {
      for await (const user of prompt) {
        frames.push(init, { type: 'result', subtype: 'success', result: 'ok', session_id: 's1', user_message_uuid: user.uuid });
        poke();
      }
    })();
    processes.push({ feed(...list) { frames.push(...list); poke(); } });
    return gen;
  };
  const session = new ChatSession({ cwd: '.', model: 'm', idleMs, queryFn, onEvent: (e) => events.push(e.kind) });
  t.after(() => session.close());
  await session.send('go');
  const feed = async (...frames) => {
    processes.at(-1).feed(...frames);
    await new Promise((r) => setTimeout(r, 5));
  };
  return { session, events, feed };
}

const init = { type: 'system', subtype: 'init', session_id: 's1', model: 'm' };
const result = { type: 'result', subtype: 'success', result: 'reacted', session_id: 's1' };
const row = (task_id, run_id, extra = {}) => ({ task_id, run_id, task_type: 'local_agent', description: task_id, ...extra });
const level = (...tasks) => ({ type: 'system', subtype: 'background_tasks_changed', tasks });
const started = (task_id, run_id, is_backgrounded = true, extra = {}) => ({
  type: 'system', subtype: 'task_started', task_id, run_id, is_backgrounded, description: task_id, ...extra,
});
const ended = (task_id, run_id) => ({ type: 'system', subtype: 'task_notification', task_id, run_id, status: 'completed' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a task that leaves the level with no notification stops counting, and the session idles out', async (t) => {
  const { session, events, feed } = await liveSession(t, { idleMs: 30 });
  await feed(level(row('a', 'r1')), started('a', 'r1'));
  await wait(60);
  assert.equal(session.working, true);
  assert.equal(session.alive, true);
  await feed(level());
  assert.equal(session.working, false);
  await wait(60);
  assert.equal(session.alive, false);
  assert.equal(events.filter((k) => k === 'session_closed').length, 1);
});

test('the level replaces the set: it adds what no edge announced and drops only what left', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(level(row('a', 'r1'), row('b', 'r1')));
  assert.equal(session.working, true);
  await feed(level(row('b', 'r1')));
  assert.equal(session.working, true);
  await feed(level());
  assert.equal(session.working, false);
});

test('a task_started that comes before its level survives a level that does not list it yet', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(started('a', 'r1'), level());
  assert.equal(session.working, true);
  await feed(level(row('a', 'r1')));
  assert.equal(session.working, true);
  await feed(level());
  assert.equal(session.working, false);
});

test('a task_started that comes after its run already left the level does not revive it', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(level(row('a', 'r1')), level(), started('a', 'r1'));
  assert.equal(session.working, false);
});

test('a level never drops a foreground task while an agent may be blocked on it', async (t) => {
  const { session, feed } = await liveSession(t);
  // The process runs a turn of its own, and its foreground subagent is in no level.
  await feed(init, started('fg', 'r1', false), level(row('a', 'r1')), level());
  await feed(ended('other', 'r1'));
  assert.equal(session.working, true);
  await feed(ended('fg', 'r1'), result);
  assert.equal(session.working, false);
});

test('a foreground command of a background subagent outlives a turn that ends', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(level(row('a', 'r1')), started('a', 'r1'), init, started('sh', 'r2', false), result);
  await feed(ended('a', 'r1'));      // the level has not said so yet
  assert.equal(session.working, true);
});

test('a foreground task whose end was lost goes once no turn and no background task is left', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(level(row('a', 'r1')), started('a', 'r1'), started('sh', 'r2', false), ended('a', 'r1'), level());
  assert.equal(session.working, false);

  await feed(init, started('sh2', 'r3', false));
  assert.equal(session.working, true);
  await feed(result);
  assert.equal(session.working, false);
});

test('a foreground task moved to the background follows the level from then on', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(init, started('a', 'r1', false), level(row('a', 'r1')), result);
  assert.equal(session.working, true);
  await feed(level());
  assert.equal(session.working, false);
});

test('a late notification of an earlier run does not end the current one', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(started('a', 'r1'), started('a', 'r2'), ended('a', 'r1'));
  assert.equal(session.working, true);
  await feed(ended('a', 'r2'));
  assert.equal(session.working, false);
  await feed(started('a', 'r1'));
  assert.equal(session.working, false, 'nor does a late start of that run revive it');
});

test('the run is also learned from the level, and a late level does not bring back the earlier one', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(level(row('a', 'r1')), level(row('a', 'r2')), ended('a', 'r1'));
  assert.equal(session.working, true);
  await feed(ended('a', 'r2'), level(row('a', 'r1')));
  assert.equal(session.working, false);
});

test('ambient tasks never count, and one that turns ambient stops counting', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(started('w', 'r1', true, { ambient: true }), level(row('w', 'r1', { ambient: true })));
  assert.equal(session.working, false);
  await feed(started('a', 'r1'));
  assert.equal(session.working, true);
  await feed(level(row('a', 'r1', { ambient: true })));
  assert.equal(session.working, false);
});

test('a CLI with no level and no run ids still works on the edges alone', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(started('a', undefined, undefined), ended('a'));
  assert.equal(session.working, false);
  await feed(started('a', undefined, undefined));
  assert.equal(session.working, true, 'resumed under the same id');
  await feed(ended('a'));
  assert.equal(session.working, false);
});

test('a new process starts with an empty set and no memory of runs', async (t) => {
  const { session, feed } = await liveSession(t);
  await feed(level(row('a', 'r5')), started('sh', 'r6', false));
  session.close();
  assert.equal(session.working, false);
  await session.send('again');
  assert.equal(session.working, false);
  await feed(started('a', 'r1'));
  assert.equal(session.working, true);
});
