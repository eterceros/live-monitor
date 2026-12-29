// `store.flushSliced()`: the save before the hourly snapshot. It must guarantee
// what the synchronous `flush()` does (everything on disk, undeclared changes
// included, failures reported) without holding the event loop, which that one
// did for seconds once an hour on a large board.
import './isolate.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, cpSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { readTasksFileMerged } from '../src/splitfmt.js';
import { listSnapshots } from '../src/snapshotlib.js';
import { DATA_DIR } from './isolate.mjs';
import { tempDir } from './teardown.mjs';

const SNAP = tempDir('hfsmon-sliced-snap-');
process.env.HFSMON_SNAPSHOT_DIR = SNAP;
process.env.HFSMON_PERSIST_DELAY_MS = '60000';
process.env.HFSMON_SWEEP_INTERVAL_MS = '0';
const { store } = await import('../src/store.js');
const pc = await import('../src/projectchats.js');
const snaps = await import('../src/snapshots.js');
const { config } = await import('../src/config.js');
const { durableHooks } = await import('../src/durable.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tasksOn = (dir) => readTasksFileMerged(path.join(dir, 'tasks.json'));
const chatsOn = (dir) => readTasksFileMerged(path.join(dir, 'projectchats.json'), { key: (r) => r.holders }).holders;
const plain = (v) => JSON.parse(JSON.stringify(v));
const inMemory = () => plain(Object.fromEntries(Object.values(store.tasks).map((t) => [t.issue, t])));
const tick = () => new Promise((r) => setImmediate(r));

/** An activity message like the real ones: a tree of small tool calls. */
const activity = (n, items) => ({
  id: `a${n}`, role: 'activity', ts: 'x',
  items: Array.from({ length: items }, (_, i) => ({ id: `t${n}-${i}`, kind: 'tool', name: 'Bash', input: { command: `echo ${i}`, flags: [1, 2, i] }, output: 'x'.repeat(60) })),
});

// Few files (each is a slow open on Windows), each with a lot in it.
const COUNT = 40;
for (let n = 1; n <= COUNT; n++) {
  const t = store.addTask({ number: n, title: `t${n}`, labels: [], url: 'x', closed: false }, 'hfs');
  t.log = Array.from({ length: 200 }, (_, i) => ({ ts: 'x', phase: 'tool', line: `line ${i} of ${n}` }));
  t.chats[0].messages = Array.from({ length: 25 }, (_, i) => activity(`${n}-${i}`, 40));
}
const holder = pc.getHolder('hfs', 'local');
holder.chats[0].messages = Array.from({ length: 300 }, (_, i) => activity(`h${i}`, 40));
pc.persistHolder(holder);
assert.deepEqual(store.flush(), []);
after(() => store.flush());

/** The tasks a test changes when it wants a save with many files (each one is an fsync: not all of them). */
const MANY = Object.values(store.tasks).filter((t) => t.issue <= 15);

/** Runs `fn` and gives its result and the longest time the event loop was held meanwhile. */
async function longestBlock(fn) {
  let on = true;
  let last = performance.now();
  let worst = 0;
  const look = () => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; };
  const beat = () => { look(); if (on) setImmediate(beat); };
  setImmediate(beat);
  await tick();
  const result = await fn();
  await tick();
  on = false;
  look();
  return { result, worst };
}

/** Makes every async write to a file whose path matches `re` fail while `fn` runs. */
async function failingWrites(re, fn) {
  const real = durableHooks.ops.open;
  const realError = console.error;
  durableHooks.ops.open = async (f, ...a) => {
    if (re.test(String(f))) throw Object.assign(new Error('disk full (test)'), { code: 'ENOSPC' });
    return real(f, ...a);
  };
  console.error = () => {};
  try { return await fn(); } finally { durableHooks.ops.open = real; console.error = realError; }
}

/** One tick of the real hourly timer over the real store; gives the new hourly snapshot, or null. */
async function hourlyTick() {
  const known = new Set(listSnapshots(SNAP).map((s) => s.name));
  config.backup = { everyMinutes: 0.0005 };
  let timer;
  try {
    await new Promise((resolve) => {
      timer = snaps.startSnapshotTimer(() => store.flushSliced(), { after: () => { clearInterval(timer); resolve(); } });
      timer.ref();
    });
  } finally {
    clearInterval(timer);
    delete config.backup;
  }
  return listSnapshots(SNAP).find((s) => s.reason === 'hourly' && !known.has(s.name)) ?? null;
}

test('the hourly snapshot holds every undeclared change: core, new item, item edited in place, project chat', async () => {
  store.get(3).title = 'silent title';
  store.get(4).log.push({ ts: 'x', phase: 'silent', line: 'pushed' });
  store.get(5).chats[0].messages[2].items[7].output = 'silent edit';
  holder.head = 'silent-head';
  holder.chats[0].messages[9].items[1].output = 'silent holder edit';
  const snap = await hourlyTick();
  assert.ok(snap, 'a snapshot was taken');
  for (const dir of [DATA_DIR, path.join(snap.dir, 'data')]) {
    const disk = tasksOn(dir);
    assert.equal(disk[3].title, 'silent title');
    assert.equal(disk[4].log.at(-1).line, 'pushed');
    assert.equal(disk[5].chats[0].messages[2].items[7].output, 'silent edit');
    assert.equal(chatsOn(dir)['hfs@local'].head, 'silent-head');
    assert.equal(chatsOn(dir)['hfs@local'].chats[0].messages[9].items[1].output, 'silent holder edit');
  }
  assert.deepEqual(tasksOn(DATA_DIR), inMemory());
});

test('an undeclared edit in a task that is ALSO dirty by an append is saved (its cached text is not trusted)', async () => {
  const t = store.get(6);
  t.chats[0].messages[0].items[0].output = 'hidden behind an append';
  store.addLog(t, 'x', 'declared');
  assert.deepEqual(await store.flushSliced(), []);
  assert.equal(tasksOn(DATA_DIR)[6].chats[0].messages[0].items[0].output, 'hidden behind an append');
});

test('a failed save is reported and no snapshot is taken; the next one, once it can save, has the change', async () => {
  // The main file, one task's data file, and the project chats: each on its own.
  const cases = [
    [/[\\/]tasks\.json\.tmp$/, () => { store.get(7).title = 'kept 1'; }],
    [/[\\/]taskdata[\\/]tasks[\\/]8\.json\.tmp$/, () => { store.get(8).log.push({ ts: 'x', phase: 'x', line: 'kept 2' }); }],
    [/[\\/]projectchats\.json\.tmp$/, () => { holder.head = 'kept 3'; }],
  ];
  for (const [re, change] of cases) {
    change();
    await failingWrites(re, async () => {
      const failures = await store.flushSliced();
      assert.equal(failures.length, 1, String(re));
      assert.match(failures[0].error, /disk full/);
      assert.equal(await hourlyTick(), null, `no snapshot after a failed save (${re})`);
    });
  }
  const snap = await hourlyTick();
  assert.ok(snap);
  const disk = tasksOn(path.join(snap.dir, 'data'));
  assert.equal(disk[7].title, 'kept 1');
  assert.equal(disk[8].log.at(-1).line, 'kept 2');
  assert.equal(chatsOn(path.join(snap.dir, 'data'))['hfs@local'].head, 'kept 3');
});

test('changes during the yields: files stay whole, and what came later is saved by the next write', async () => {
  for (const t of MANY) t.title += ' *';   // all undeclared: a long save
  let done = false;
  const saving = store.flushSliced().finally(() => { done = true; });
  let n = 0;
  let reads = 0;
  while (!done) {
    const t = MANY[n % MANY.length];
    store.addLog(t, 'x', `burst ${n}`);
    if (n % 3 === 0) t.log.splice(0, 5);
    if (n % 20 === 0) { JSON.parse(readFileSync(path.join(DATA_DIR, 'tasks.json'), 'utf8')); reads += 1; }
    n += 1;
    await tick();
  }
  assert.deepEqual(await saving, []);
  assert.ok(n > 5 && reads > 0, `the save yielded (${n} turns)`);
  const disk = tasksOn(DATA_DIR);
  assert.ok(MANY.every((t) => disk[t.issue].title.endsWith(' *')));
  assert.deepEqual(await store.flushSliced(), []);
  assert.deepEqual(tasksOn(DATA_DIR), inMemory());
});

test('a synchronous flush at any point of the sliced one saves everything, and is not overwritten by older text', async () => {
  for (const turns of [1, 8, 60]) {
    for (const t of MANY) t.title = `round ${turns}`;
    holder.head = `round ${turns}`;
    const saving = store.flushSliced();
    for (let i = 0; i < turns; i++) await tick();
    store.get(COUNT).title = 'last word';
    assert.deepEqual(store.flush(), []);
    assert.deepEqual(tasksOn(DATA_DIR), inMemory(), `after ${turns} turns`);
    assert.equal(chatsOn(DATA_DIR)['hfs@local'].head, `round ${turns}`);
    assert.deepEqual(await saving, []);
    assert.deepEqual(tasksOn(DATA_DIR), inMemory(), 'the write in flight did not go back');
  }
});

test('a flush during a yield of the minute sweep still sees a silent core change the sweep has already found', async () => {
  const realError = console.error;
  console.error = () => {};
  try {
    for (const save of [() => store.flush(), () => store.flushSliced()]) {
      const title = `found by the sweep ${Math.random()}`;
      store.get(1).title = title;
      holder.head = title;
      const sweeps = [store.sweep(), pc.sweepProjectChats()];   // both drop the stale text in their first turn
      await save();
      assert.equal(tasksOn(DATA_DIR)[1].title, title);
      assert.equal(chatsOn(DATA_DIR)['hfs@local'].head, title);
      await Promise.all(sweeps);
    }
  } finally {
    console.error = realError;
  }
});

/**
 * Messages that force one order of events: while the sliced check, already inside
 * this owner, is on the first one, the second is edited in silence and the minute
 * sweep starts, drops that one's text and yields; the rest keep the sweep busy (a
 * turn each) long after the sliced check has gone past and saved.
 */
function racing(sweep) {
  const state = { armed: false, sweeping: null, sweepEnded: false };
  const item = (id, onSerialize) => Object.defineProperty({ id, role: 'user', text: 'as saved', ts: 'x' }, 'toJSON', {
    enumerable: false, value() { onSerialize?.(); return { ...this }; },
  });
  const target = item('target');
  const gate = item('gate', () => {
    if (!state.armed) return;
    state.armed = false;
    target.text = 'edited in silence';
    state.sweeping = sweep().then(() => { state.sweepEnded = true; });
  });
  const slowForTheSweep = () => {
    if (!state.sweeping && target.text === 'as saved') return;
    if (!/SerCache\.sweep/.test(new Error().stack)) return;
    for (const until = performance.now() + 10; performance.now() < until;);
  };
  state.messages = [gate, target, ...Array.from({ length: 60 }, (_, i) => item(`slow${i}`, slowForTheSweep))];
  return state;
}

test('an item edited silently whose text the minute sweep drops while the sliced check is inside the same owner is still saved', async () => {
  const realError = console.error;
  const task = store.get(2);
  console.error = () => {};
  try {
    for (const [owner, sweep, save, read] of [
      [task, () => store.sweep(), () => store.flushSliced(), () => tasksOn(DATA_DIR)[2]],
      [holder, () => pc.sweepProjectChats(), () => pc.flushProjectChatsSliced(), () => chatsOn(DATA_DIR)['hfs@local']],
    ]) {
      const what = owner === task ? 'task' : 'project chat';
      const before = owner.chats[0].messages;
      const race = racing(sweep);
      owner.chats[0].messages = race.messages;
      owner.log = [];
      const all = store.tasks;
      if (owner === task) store.tasks = { [store.keyFor(2, 'hfs')]: task };   // the sweep goes straight to it
      store.persist(owner);
      assert.deepEqual(store.flush(), []);
      race.armed = true;
      assert.deepEqual(await save(), []);
      assert.ok(race.sweeping && !race.sweepEnded, `${what}: the sweep was still inside, with the change not announced`);
      assert.equal(read().chats[0].messages[1].text, 'edited in silence', what);
      await race.sweeping;
      store.tasks = all;
      owner.chats[0].messages = before;
      store.persist(owner);
    }
  } finally {
    console.error = realError;
  }
  assert.deepEqual(store.flush(), []);
});

test('the process leaving in the middle of it (signal: flush, exit) loses nothing', () => {
  const dir = tempDir('hfsmon-sliced-exit-');
  cpSync(DATA_DIR, dir, { recursive: true });
  const r = spawnSync(process.execPath, [path.join(HERE, 'persist-child.mjs'), 'sliced-exit'], {
    env: { ...process.env, HFSMON_DATA_DIR: dir, HFSMON_SNAPSHOT_DIR: '' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const disk = tasksOn(dir);
  assert.ok(MANY.every((t) => disk[t.issue].title === 'silent, then exit'));
  assert.equal(Object.keys(disk).length, COUNT);
  assert.equal(chatsOn(dir)['hfs@local'].head, 'silent, then exit');
});

test('the event loop is not held: a fraction of what the synchronous flush holds it for', async () => {
  const change = (v) => { for (const n of [10, 20, 30]) store.get(n).title = v; holder.head = v; };
  await store.flushSliced();
  // The best of three: a collection or a busy machine lengthens a block, never shortens it.
  let sync = Infinity;
  let sliced = Infinity;
  for (let i = 0; i < 3; i++) {
    change(`sync ${i}`);
    sync = Math.min(sync, (await longestBlock(() => store.flush())).worst);
    change(`sliced ${i}`);
    const r = await longestBlock(() => store.flushSliced());
    assert.deepEqual(r.result, []);
    sliced = Math.min(sliced, r.worst);
  }
  process.stderr.write(`[store-flush-sliced] longest block: ${sync.toFixed(0)} ms -> ${sliced.toFixed(0)} ms\n`);
  assert.ok(sliced < sync / 2, `sliced ${sliced.toFixed(1)} ms, synchronous ${sync.toFixed(1)} ms`);
});
