// A project kept in the old one-file format (an older copy restored over newer
// data files: see `#adopt`) is written whole, never through `#heavyOf`, so the
// sweep had no recorded lengths or item texts for its tasks and flagged every
// one of them as «changed without store.persist (log/messages length)» at every
// sweep, rewriting the file each time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';

const DATA_DIR = tempDir('hfsmon-sweepnosplit-');
process.env.HFSMON_DATA_DIR = DATA_DIR;
process.env.HFSMON_NO_AUTOSTART = '1';
process.env.HFSMON_SWEEP_INTERVAL_MS = '0';

// Old format main file, older than the data files next to it.
const legacy = {};
for (const issue of [301, 302]) {
  legacy[issue] = {
    issue, title: `t${issue}`, labels: [], url: 'u', state: 'done', machine: 'local',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    log: [{ ts: '2026-01-01T00:00:00.000Z', phase: 'x', line: `line ${issue}` }],
    chats: [{ id: 'c1', title: 'Principal', messages: [{ id: `m${issue}`, role: 'user', text: 'hi', ts: '2026-01-01T00:00:00.000Z' }] }],
  };
}
const main = path.join(DATA_DIR, 'tasks.json');
writeFileSync(main, JSON.stringify(legacy));
const old = new Date(Date.now() - 3600_000);
utimesSync(main, old, old);
mkdirSync(path.join(DATA_DIR, 'taskdata', 'tasks'), { recursive: true });
for (const issue of Object.keys(legacy)) {
  writeFileSync(path.join(DATA_DIR, 'taskdata', 'tasks', `${issue}.json`), JSON.stringify({ v: 1, key: issue, log: [], messages: {} }));
}

const orig = console.error;
console.error = () => {};   // the boot reports the restored copy; not what this test is about
const { store } = await import('../src/store.js');
console.error = orig;

async function warningsOf(fn) {
  const lines = [];
  console.error = (...a) => { lines.push(a.join(' ')); };
  try { await fn(); } finally { console.error = orig; }
  return lines.filter((l) => l.includes('sin store.persist'));
}

test('the project really is kept in the old format', () => {
  assert.equal(Object.keys(store.tasks).length, 2);
  const onDisk = JSON.parse(readFileSync(main, 'utf8'));
  assert.equal(onDisk[301].persistSplit, undefined);
  assert.equal(onDisk[301].log.length, 1, 'the log is still in the main file');
});

test('the sweep after boot is quiet for a project kept in the old format', async () => {
  assert.deepEqual(await warningsOf(() => store.sweep()), []);
  const t = Object.values(store.tasks)[0];
  store.addLog(t, 'x', 'persisted');
  await store.flushAsync();
  assert.deepEqual(await warningsOf(() => store.sweep()), [], 'and after a write of it');
});

test('a push without persist is still caught there', async () => {
  const t = Object.values(store.tasks)[1];
  t.log.push({ ts: new Date().toISOString(), phase: 'x', line: 'silent' });
  const lines = await warningsOf(() => store.sweep());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /#302 cambió sin store\.persist\(task\); se guarda igualmente \(log\/messages length\)/);
  await store.flushAsync();
  assert.deepEqual(await warningsOf(() => store.sweep()), [], 'adopted: the next sweep is quiet');
});
