// After a restart the board logged batches of «ehr#1998 cambió sin
// store.persist(task); se guarda igualmente (log/messages length)» for tasks
// nobody had changed behind the store's back. Every one of them had been
// persisted properly; the sweep merely ran while the timer's async write was
// still on its way through them. That write takes the keys off `#heavyDirty`
// when it starts and only serializes each task (which records the array
// lengths and caches each item's text) when it reaches it, so in between the
// sweep saw a task that was neither «known dirty» nor serialized, and flagged it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_DATA_DIR = tempDir('hfsmon-sweepinflight-');
process.env.HFSMON_NO_AUTOSTART = '1';
process.env.HFSMON_SWEEP_INTERVAL_MS = '0';

const { store } = await import('../src/store.js');

async function warningsOf(fn) {
  const seen = [];
  const orig = console.error;
  console.error = (...a) => { seen.push(a.join(' ')); };
  try { await fn(); } finally { console.error = orig; }
  return seen.filter((l) => l.includes('sin store.persist'));
}

const tasks = [];
for (let n = 0; n < 12; n++) {
  const t = store.addTask({ number: 7200 + n, title: 't', labels: [], url: 'u', closed: false }, n % 2 ? 'hfs' : 'ehr');
  store.addLog(t, 'x', `first ${n}`);
  store.addChat(t, null, 'user', `hello ${n}`);
  tasks.push(t);
}
await store.flushAsync();

test('a sweep during the async write does not flag the tasks that write is carrying', async () => {
  // Properly persisted changes: a new line (append) and a full touch.
  for (const t of tasks) {
    store.addLog(t, 'x', 'a line, persisted');
    store.touch(t);
  }
  const write = store.flushAsync();          // started, not awaited: the timer's write in flight
  const lines = await warningsOf(() => store.sweep());
  await write;
  assert.deepEqual(lines, []);
  assert.deepEqual(await warningsOf(() => store.sweep()), [], 'and quiet once it landed');
});

test('a real push without persist is still caught once the write has landed', async () => {
  const t = tasks[3];
  store.addLog(t, 'x', 'persisted');
  const write = store.flushAsync();
  t.log.push({ ts: new Date().toISOString(), phase: 'x', line: 'silent' });   // no persist
  await warningsOf(() => store.sweep());
  await write;
  const lines = await warningsOf(() => store.sweep());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /#7203 cambió sin store\.persist\(task\); se guarda igualmente \(log\/messages length\)/);
  await store.flushAsync();
  assert.deepEqual(await warningsOf(() => store.sweep()), [], 'adopted: the next sweep is quiet');
});
