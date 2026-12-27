// The finished tasks a snapshot brings reduced, asked for whole when something opens them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applySnapshot, createHydrator, fetchTask } from '../../web/src/hydrate.js';
import { noteSnapshot, noteTask, resetSeq } from '../../web/src/taskSeq.js';
import { slimTask } from '../src/slimtask.js';

const KEY = 'p#1';
const slim = (extra = {}) => ({ project: 'p', issue: 1, state: 'done', slim: true, ...extra });
const full = (extra = {}) => ({ project: 'p', issue: 1, state: 'done', ...extra });
const settle = () => new Promise((r) => setImmediate(r));

/** A board of one task list, whose fetches are answered by hand. */
function board({ accept = () => true } = {}) {
  const b = { tasks: [], wanted: new Set([KEY]), calls: [], errors: new Map() };
  b.hydrator = createHydrator({
    fetchOne: () => new Promise((resolve, reject) => b.calls.push({ resolve, reject })),
    accept: (...a) => accept(...a),
    apply: (key, task) => b.set([task]),
    onErrors: (e) => { b.errors = e; },
  });
  b.set = (tasks, wanted = b.wanted) => { b.tasks = tasks; b.wanted = wanted; b.hydrator.sync(tasks, wanted); };
  return b;
}

test('only a wanted slim task is asked for, once while in flight', async () => {
  const b = board();
  b.set([slim()], new Set());
  assert.equal(b.calls.length, 0);
  b.set(b.tasks, new Set([KEY]));
  b.set([...b.tasks]);
  assert.equal(b.calls.length, 1);
  b.calls[0].resolve({ task: full({ title: 'whole' }), seq: 1 });
  await settle();
  assert.equal(b.tasks[0].title, 'whole');
  assert.equal(b.calls.length, 1, 'a full task is not asked for again');
});

test('a later snapshot brings it slim again: it is asked for again', async () => {
  const b = board();
  b.set([slim()]);
  b.calls[0].resolve({ task: full(), seq: 1 });
  await settle();
  b.set(applySnapshot(b.tasks, [slim()], b.wanted));
  assert.equal(b.tasks[0].stale, true);
  assert.equal(b.calls.length, 2);
});

test('a late answer never replaces a newer full task', async () => {
  const b = board({ accept: () => false });
  b.set([slim()]);
  b.set([full({ title: 'live' })]);
  b.calls[0].resolve({ task: full({ title: 'old' }), seq: 1 });
  await settle();
  assert.equal(b.tasks[0].title, 'live');
  assert.equal(b.errors.size, 0);
  assert.equal(b.calls.length, 1);
});

test('an answer older than a new slim copy asks again', async () => {
  let ok = false;
  const b = board({ accept: () => ok });
  b.set([slim()]);
  b.set([slim({ n: 2 })]);
  b.calls[0].resolve({ task: full(), seq: 1 });
  await settle();
  assert.equal(b.calls.length, 2);
  ok = true;
  b.calls[1].resolve({ task: full({ title: 'new' }), seq: 3 });
  await settle();
  assert.equal(b.tasks[0].title, 'new');
});

test('a failure is told and not repeated until retry, a newer copy or a new opening', async () => {
  const b = board();
  b.set([slim()]);
  const failLast = async () => { b.calls.at(-1).reject(new Error('boom')); await settle(); };
  await failLast();
  assert.equal(b.errors.get(KEY), 'boom');
  b.set([...b.tasks]);
  assert.equal(b.calls.length, 1, 'no loop');
  b.hydrator.retry(KEY);
  assert.equal(b.calls.length, 2);
  assert.equal(b.errors.size, 0);
  await failLast();
  b.set([slim()]);
  assert.equal(b.calls.length, 3, 'a newer copy');
  await failLast();
  b.set(b.tasks, new Set());
  assert.equal(b.errors.size, 0);
  b.set(b.tasks, new Set([KEY]));
  assert.equal(b.calls.length, 4, 'opened again');
});

test('refused by a newer copy the board has not drawn yet: no error, the next sync decides', async () => {
  for (const newer of [full({ title: 'live' }), slim({ n: 2 })]) {
    const b = board({ accept: () => false });
    b.set([slim()]);
    b.calls[0].resolve({ task: full({ title: 'old' }), seq: 1 });
    await settle();
    assert.equal(b.errors.size, 0);
    b.set([newer]);
    assert.equal(b.errors.size, 0);
    assert.equal(b.calls.length, newer.slim ? 2 : 1);
  }
});

test('an answer refused again for the same copy is an error, not a loop', async () => {
  const b = board({ accept: () => false });
  b.set([slim()]);
  b.calls[0].resolve({ task: full(), seq: 1 });
  await settle();
  assert.equal(b.calls.length, 1);
  assert.equal(b.errors.size, 0);
  b.set([...b.tasks]);
  b.calls[1].resolve({ task: full(), seq: 1 });
  await settle();
  b.set([...b.tasks]);
  assert.equal(b.calls.length, 2);
  assert.equal(b.errors.size, 1);
});

test('what is on screen survives a reconnection whole, with what the stub says now', () => {
  const held = full({
    title: 'old', phaseModels: { fix: 'x' }, branchStatus: { behind: 1 }, lastLine: 'l', workPlan: { status: 'done' },
    timing: { workMs: 1, spans: 3 }, existingWork: { branches: ['b'], prs: [1] }, branch: 'b',
    chats: [{ id: 'a', title: 't', model: 'opus', busy: true, pending: { id: 'q' } }, { id: 'gone' }],
  });
  const now = { ...held, title: 'new', chats: [{ id: 'a', title: 't2', model: 'opus', busy: false, pending: null }, { id: 'fresh' }] };
  const [out] = applySnapshot([held], [JSON.parse(JSON.stringify(slimTask(now)))], new Set([KEY]));
  assert.equal(out.slim, undefined);
  assert.equal(out.title, 'new');
  for (const k of ['phaseModels', 'branchStatus', 'lastLine', 'workPlan', 'timing', 'existingWork']) assert.deepEqual(out[k], held[k], k);
  assert.deepEqual(out.chats, [{ id: 'a', title: 't2', model: 'opus', busy: false, pending: null }]);
  // Not open: the reduced one is enough.
  assert.equal(applySnapshot([held], [slimTask(now)], new Set())[0].slim, true);
});

test('a chat freed while the page was away is not left blocked, running or busy with something', () => {
  const chat = { id: 'a', title: 't', busy: false, pending: null, model: 'opus' };
  const held = full({ chats: [{ ...chat, busy: true, blocked: { code: 'not_authorised' }, running: { commands: 1 }, activity: 'Bash' }] });
  const now = full({ chats: [{ ...chat, blocked: null, running: null, activity: null }] });
  const [out] = applySnapshot([held], [JSON.parse(JSON.stringify(slimTask(now)))], new Set([KEY]));
  assert.deepEqual(out.chats, now.chats);
});

test('an answer asked for before the numbering started over is dropped, however high its seq', async () => {
  const b = board({ accept: noteTask });
  resetSeq();
  noteSnapshot(9000);
  b.set([slim()]);
  // The board restarts with its clock moved back; the old answer lands after the new snapshot.
  resetSeq();
  noteSnapshot(100);
  b.set(applySnapshot(b.tasks, [slim({ title: 'new' })], b.wanted));
  assert.equal(b.calls.length, 1, 'still the one in flight');
  b.calls[0].resolve({ task: full({ title: 'old' }), seq: 9001 });
  await settle();
  assert.equal(b.tasks[0].title, 'new');
  assert.equal(b.errors.size, 0);
  assert.equal(b.calls.length, 2, 'asked for again');
  b.calls[1].resolve({ task: full({ title: 'whole' }), seq: 101 });
  await settle();
  assert.equal(b.tasks[0].title, 'whole');
  assert.equal(noteTask(KEY, 102), true, 'later changes are taken');
  resetSeq();
});

test('fetchTask: slow is not dead, and each way to fail says which', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const answer = (body, status = 200) => { globalThis.fetch = async () => new Response(body, { status }); };
  /** The body in pieces, 60 ms apart; `end` at piece `at`: 'stall' or 'cut'. */
  const stream = (at = -1, end = null) => {
    const parts = ['{"seq":3,', '"task":', '{"issue":1}', ' ', '}'].map((p) => new TextEncoder().encode(p));
    globalThis.fetch = async (_url, { signal }) => {
      let i = 0;
      return new Response(new ReadableStream({
        start(c) { signal.addEventListener('abort', () => { try { c.error(new Error('aborted')); } catch { /* done */ } }); },
        async pull(c) {
          if (i === at && end === 'stall') return new Promise(() => {});
          if (i === at) return c.error(new TypeError('network error'));
          await new Promise((ok) => { setTimeout(ok, 60); });
          if (i < parts.length) c.enqueue(parts[i++]); else c.close();
        },
      }));
    };
  };
  stream(); // 360 ms in all, against 200 without a byte
  assert.deepEqual(await fetchTask('p', 1, { idleMs: 200 }), { seq: 3, task: { issue: 1 } });
  stream(2, 'stall');
  await assert.rejects(fetchTask('p', 1, { idleMs: 200 }), { message: 'timeout' });
  stream(2, 'cut');
  await assert.rejects(fetchTask('p', 1), { message: 'cut' });
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(fetchTask('p', 1), { message: 'cut' });
  for (const body of ['<html>', '{}', 'null', '{"task":{"slim":true}}']) {
    answer(body);
    await assert.rejects(fetchTask('p', 1), { message: 'unreadable' });
  }
  answer('{"error":"boom"}', 500);
  await assert.rejects(fetchTask('p', 1), { message: 'boom' });
  answer('bad gateway', 502);
  await assert.rejects(fetchTask('p', 1), { message: 'HTTP 502' });
});
