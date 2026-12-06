// The «changed without store.persist» warning names what moved, so the next
// one in the board's log points at its culprit instead of only at a task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_DATA_DIR = tempDir('hfsmon-sweepwhy-');
process.env.HFSMON_NO_AUTOSTART = '1';
process.env.HFSMON_SWEEP_INTERVAL_MS = '0';

const { store, movedFields } = await import('../src/store.js');
const { SerCache } = await import('../src/persistcache.js');

async function warningsOf(fn) {
  const seen = [];
  const orig = console.error;
  console.error = (...a) => { seen.push(a.join(' ')); };
  try { await fn(); } finally { console.error = orig; }
  return seen.filter((l) => l.includes('sin store.persist'));
}

test('movedFields lists the top-level fields that differ', () => {
  assert.deepEqual(movedFields('{"a":1,"b":2}', '{"a":1,"b":3,"c":4}'), ['b', 'c']);
  assert.deepEqual(movedFields('1', '2'), ['(value)']);
  assert.deepEqual(movedFields('{', '{}'), ['?']);
});

test('SerCache tells who moved, with both texts', () => {
  const heard = [];
  const cache = new SerCache(JSON.stringify, { onMoved: (obj, before, after) => heard.push([before, after]) });
  const o = { x: 1 };
  cache.text(o);
  o.x = 2;
  assert.deepEqual(cache.revalidate([['o', o]]), ['o']);
  assert.deepEqual(heard, [['{"x":1}', '{"x":2}']]);
});

test('the sweep warning names a core field changed without persist', async () => {
  const task = store.addTask({ number: 7101, title: 't', labels: [], url: 'u', closed: false }, 'hfs');
  await store.flushAsync();
  task.updatedAt = '2030-01-01T00:00:00.000Z';   // no persist: the bug the warning is for
  const lines = await warningsOf(() => store.sweep());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /#7101 cambió sin store\.persist\(task\); se guarda igualmente \(updatedAt\)/);
  await store.flushAsync();
  assert.deepEqual(await warningsOf(() => store.sweep()), [], 'adopted: the next sweep is quiet');
});

test('the sweep warning names a log line changed in place', async () => {
  const task = store.addTask({ number: 7102, title: 't', labels: [], url: 'u', closed: false }, 'hfs');
  store.addLog(task, 'x', 'first');
  await store.flushAsync();
  task.log[task.log.length - 1].line = 'edited';
  const lines = await warningsOf(() => store.sweep());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\(log\.line\)/);
});

test('a touch is not a warning', async () => {
  const task = store.addTask({ number: 7103, title: 't', labels: [], url: 'u', closed: false }, 'hfs');
  await store.flushAsync();
  store.touch(task);
  assert.deepEqual(await warningsOf(() => store.sweep()), []);
});
