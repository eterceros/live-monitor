// The per-task design mark is gone: whether a session gets the canvas tools is
// the project's `canvases` setting and nothing else. What GitHub says about an
// issue neither turns them on nor off, and a task stored with the old mark
// behaves like any other.
import './isolate.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.HFSMON_NO_AUTOSTART = '1';

const { store } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
const { migrateTask } = await import('../src/mode.js');
let pipeline;
before(async () => { pipeline = await import('../src/pipeline.js'); });

let n = 880000;
const born = (fields = {}) => {
  n += 1;
  return Object.assign(store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs'), fields);
};

test('an existing task behaves the same whatever its old mark said', () => {
  for (const design of [false, true, undefined]) {
    const task = migrateTask(born({ design }));
    assert.equal('design' in task, false);
    assert.equal(pipeline.tunedSession(task, 'fix', { stage: 'triage', record: false }).design, true, String(design));
  }
});

test('nothing writes a mark on a task any more', () => {
  for (const f of ['poller', 'github', 'mode', 'store', 'pipeline']) {
    assert.doesNotMatch(readFileSync(new URL(`../src/${f}.js`, import.meta.url), 'utf8'), /\btask\.design\s*=[^=]/, f);
  }
  assert.equal(pipeline.setDesign, undefined);
});
