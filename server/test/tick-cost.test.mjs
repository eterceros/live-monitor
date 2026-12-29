// A pass of the scheduler must not scan every task once per task: on a board
// with 1,900 tasks that held the event loop for seconds, at the end of each poll.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/store.js';
import { tick } from '../src/pipeline.js';

test('tick reads the whole task list a fixed number of times, however long it is', () => {
  delete process.env.HFSMON_NO_AUTOSTART;
  for (let n = 1; n <= 300; n += 1) {
    const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
    task.state = 'done';
  }
  const all = store.all.bind(store);
  let reads = 0;
  store.all = () => { reads += 1; return all(); };
  try { tick(); } finally { store.all = all; }
  assert.ok(reads > 0, 'the pass ran');
  assert.ok(reads <= 6, `${reads} reads of every task`);
});
