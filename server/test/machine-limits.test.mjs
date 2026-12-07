// Each machine has its own parallel limit; the board's value is the default.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { settings } from '../src/settings.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('a machine follows the board until it gets its own limit, and can go back', () => {
  settings.update({ maxActiveTasks: 3 });
  assert.equal(settings.maxActiveFor('local'), 3);
  settings.update({ machineLimits: { local: 1 } });
  assert.equal(settings.maxActiveFor('local'), 1);
  assert.equal(settings.snapshot().machineLimits.local, 1);
  settings.update({ machineLimits: { local: null } });
  assert.equal(settings.maxActiveFor('local'), 3);
});

test('a bad limit or an unknown machine is refused', () => {
  assert.throws(() => settings.update({ machineLimits: { local: 0 } }), /integer/);
  assert.throws(() => settings.update({ machineLimits: { nowhere: 1 } }), /Unknown machine/);
});

test('every start gate asks the task’s machine, none the board-wide count', () => {
  const src = read('../src/pipeline.js');
  assert.doesNotMatch(src, /activeCount\(\) >= settings\.maxActiveTasks/);
  assert.equal(src.match(/if \(machineFull\(task\)\)/g).length, 4);
});

test('the strip draws one line per machine in the colour of its cards', () => {
  const strip = read('../../web/src/components/kpi/KpiStrip.jsx');
  assert.match(strip, /machineColour\(m\.name, machines\)/);
  assert.match(read('../../web/src/App.jsx'), /machineLimits: \{ \[name\]: n \}/);
});
