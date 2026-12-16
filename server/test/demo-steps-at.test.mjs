// When the demo steps were written (`task.demoStepsAt`): stamped where the
// pipeline saves them, cleared with them, and returned by the demo routes so
// the panel can show the date. The stamp itself is pinned end to end in
// pipeline-nudge.test.mjs («demo, end to end»).
import './isolate.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.HFSMON_NO_AUTOSTART = '1';

const { store } = await import('../src/store.js');
const { migrateTask, } = await import('../src/mode.js');
const { USAGE_LIMIT_ERROR_PREFIXES } = await import('../src/usage-limit.js');
const pipeline = await import('../src/pipeline.js');

const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'latin1');

test('a new cycle clears the stamp with the steps', () => {
  const task = store.addTask({ number: 9711, title: 't', labels: [], url: 'https://x/9711', closed: false }, 'hfs');
  task.demoSteps = '## Pasos\n\n1. Abre.';
  task.demoStepsAt = '2026-12-01T10:00:00.000Z';
  pipeline.beginNewCycle(task, 'test');
  assert.equal(task.demoSteps, null);
  assert.equal(task.demoStepsAt, null);
});

test('the migration that drops usage-limit steps drops their stamp too', () => {
  const t = migrateTask({ state: 'done', demoSteps: `${USAGE_LIMIT_ERROR_PREFIXES[0]} resets 5pm`, demoStepsAt: '2026-12-01T10:00:00.000Z' });
  assert.equal(t.demoSteps, null);
  assert.equal(t.demoStepsAt, null);
  const kept = migrateTask({ state: 'done', demoSteps: '## Pasos', demoStepsAt: '2026-12-01T10:00:00.000Z' });
  assert.equal(kept.demoStepsAt, '2026-12-01T10:00:00.000Z', 'real steps keep their stamp');
});

test('the pipeline stamps the steps where it saves them, and the routes return it', () => {
  const p = src('pipeline.js');
  assert.match(p, /task\.demoSteps = start > 0 \? steps\.slice\(start\) : steps;\s*\n(?:\s*\/\/.*\n)*\s*task\.demoStepsAt = new Date\(\)\.toISOString\(\);/);
  const i = src('index.js');
  assert.match(i, /res\.json\(\{ demoSteps: task\.demoSteps, demoStepsAt: task\.demoStepsAt \?\? null, busy: task\.demoBusy/);
  assert.match(i, /res\.json\(\{ demoSteps: task\.demoSteps, demoStepsAt: task\.demoStepsAt \?\? null \}\);/);
});
