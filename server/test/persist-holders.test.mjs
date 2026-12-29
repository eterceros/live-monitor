import './isolate.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { readTasksFileMerged } from '../src/splitfmt.js';
import { DATA_DIR } from './isolate.mjs';

process.env.HFSMON_PERSIST_DELAY_MS = '60000';
process.env.HFSMON_SWEEP_INTERVAL_MS = '0';
const { store } = await import('../src/store.js');
const pc = await import('../src/projectchats.js');
const { listProjects, saveProjects } = await import('../src/projects.js');
const { durableHooks } = await import('../src/durable.js');

const FILE = path.join(DATA_DIR, 'projectchats.json');
const onDisk = () => readTasksFileMerged(FILE, { key: (raw) => raw.holders });
const inMemory = () => ({ version: 1, holders: JSON.parse(JSON.stringify(Object.fromEntries(
  pc.allHolders().map((h) => [pc.holderKey(h.project, h.machine), h])))) });
after(() => store.flush());

test('project chats: burst of addLog/addChat during an async write ends equal on disk', async () => {
  const holder = pc.getHolder('hfs', 'local');
  for (let i = 0; i < 300; i++) store.addChat(holder, null, 'user', `mensaje ${i} ${'z'.repeat(500)}`);
  await pc._flushProjectChatsAsyncForTests();
  assert.deepEqual(onDisk(), inMemory());

  store.touch(holder);
  const writing = pc._flushProjectChatsAsyncForTests();
  for (let i = 0; i < 1000; i++) {
    store.addLog(holder, 'tool', `ráfaga ${i}`);
    store.touch(holder);
    if (i % 50 === 0) await new Promise((r) => setImmediate(r));
  }
  await writing;
  await pc._flushProjectChatsAsyncForTests();
  assert.deepEqual(onDisk(), inMemory(), 'sin flush síncrono de rescate');
});

test('project chats: a change that skips persistHolder is found by the sweep and saved', async () => {
  const holder = pc.getHolder('hfs', 'local');
  await pc._flushProjectChatsAsyncForTests();
  holder.worktreePath = 'C:\\sin\\avisar';           // nobody calls persistHolder
  store.touch(holder);                                // ... until something else does (cache says: unchanged)
  assert.deepEqual(await pc.sweepProjectChats(), [], 'touch invalidates it: nothing hidden');

  await pc._flushProjectChatsAsyncForTests();         // the cache now holds the holder's text
  holder.head = 'abc123';                             // now truly silent
  const moved = await pc.sweepProjectChats();
  assert.deepEqual(moved, ['hfs@local']);
  await pc._flushProjectChatsAsyncForTests();
  assert.equal(onDisk().holders['hfs@local'].head, 'abc123');

  holder.head = 'def456';                             // silent again: the exit flush catches it
  pc.flushProjectChats();
  assert.equal(onDisk().holders['hfs@local'].head, 'def456');
  assert.deepEqual(onDisk(), inMemory());
});

/** Registers project `id`, and gives what a start would fail to read each time the main file lands. */
function watchMainFile(t, ...ids) {
  saveProjects([...listProjects(), ...ids.map((id) => ({ ...listProjects()[0], id, name: id }))]);
  const { open, renameSync } = durableHooks.ops;
  t.after(() => Object.assign(durableHooks.ops, { open, renameSync }));
  const broken = [];
  durableHooks.ops.renameSync = (from, to) => {
    renameSync(from, to);
    if (to === FILE) try { onDisk(); } catch (e) { broken.push(e.message); }
  };
  return broken;
}

test('project chats: one created during a write is not in the main file before its data file', async (t) => {
  await pc._flushProjectChatsAsyncForTests();
  const broken = watchMainFile(t, 'second');
  const { open } = durableHooks.ops;
  let created = false;
  durableHooks.ops.open = async (...args) => {
    if (!created) { created = true; pc.getHolder('second', 'local'); }
    return open(...args);
  };
  store.touch(pc.getHolder('hfs', 'local'));
  await pc._flushProjectChatsAsyncForTests();
  await pc._flushProjectChatsAsyncForTests();
  assert.ok(created);
  assert.deepEqual(broken, []);
  assert.ok(onDisk().holders['second@local']);
});

test('project chats: nor one created in the pause before the text of the main file', async (t) => {
  await pc._flushProjectChatsAsyncForTests();
  const broken = watchMainFile(t, 'third');
  const holder = pc.getHolder('hfs', 'local');
  let created = false;
  // Serializing it uses up the turn: the write yields, and the new one comes in before it goes on.
  holder.slow = {
    toJSON() {
      for (const until = performance.now() + 20; performance.now() < until;);
      if (!created) { created = true; setImmediate(() => pc.getHolder('third', 'local')); }
      return 1;
    },
  };
  store.touch(holder);
  await pc._flushProjectChatsAsyncForTests();
  await pc._flushProjectChatsAsyncForTests();
  delete holder.slow;
  store.touch(holder);
  await pc._flushProjectChatsAsyncForTests();
  assert.ok(created);
  assert.deepEqual(broken, []);
  assert.ok(onDisk().holders['third@local']);
});
