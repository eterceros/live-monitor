// Each machine has a vivid colour of its own on the cards and the task tabs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { machineColourIndex, machineColour, MACHINE_COLOURS } from '../../web/src/machineColor.js';

const WEB = path.resolve(import.meta.dirname, '..', '..', 'web', 'src');
const read = (...p) => readFileSync(path.join(WEB, ...p), 'utf8');

test('machines of one board get different colours, in the order of its list', () => {
  const machines = [{ name: 'local' }, { name: 'dev-worker1' }, { name: 'msi' }];
  const got = machines.map((m) => machineColourIndex(m.name, machines));
  assert.deepEqual(got, [1, 2, 3]);
  assert.equal(machineColour('msi', machines), 'var(--machine-3)');
  assert.equal(machineColourIndex(undefined, machines), 1, 'no machine is the local one');
});

test('a machine the list does not know gets a stable colour in range', () => {
  const a = machineColourIndex('far-away', []);
  assert.equal(machineColourIndex('far-away', ['x']), a);
  assert.ok(a >= 1 && a <= MACHINE_COLOURS);
});

test('every machine colour exists in both themes and none is a state colour', () => {
  const tokens = read('tokens.css');
  const at = tokens.indexOf('\n:root[data-theme="light"] {');
  assert.ok(at > 0);
  const light = tokens.slice(at);
  const dark = tokens.slice(0, at);
  const state = ['--accent', '--amber', '--green', '--red'].map((n) => dark.match(new RegExp(`${n}: (#[0-9a-f]+)`))[1]);
  for (let i = 1; i <= MACHINE_COLOURS; i += 1) {
    const d = dark.match(new RegExp(`--machine-${i}: (#[0-9a-f]+)`));
    assert.ok(d, `--machine-${i} (dark)`);
    assert.ok(light.match(new RegExp(`--machine-${i}: #[0-9a-f]+`)), `--machine-${i} (light)`);
    assert.ok(!state.includes(d[1]), `--machine-${i} is not a state colour`);
  }
});

test('the card shows its machine always, as a bar on top and a chip of its colour', () => {
  const card = read('components', 'TaskCard.jsx');
  assert.match(card, /busy && 'tc-live',[^\]]*'tc-machine'\]/);
  assert.match(card, /className=\{cls\} style=\{\{ '--mc': machineColour\(machine, machines\) \}\}/);
  assert.match(card, /<span className="tc-machine-chip" title=\{fill\(t\.runsOn, \{ machine \}\)\}>/);
  assert.doesNotMatch(card, /machine !== 'local' \|\| otherPlaces\.length > 0/, 'shown for the local machine too');
  const css = read('styles', 'card.css');
  assert.match(css, /\.tc-machine::before \{[^}]*background: var\(--mc, var\(--muted\)\)/);
  const tabs = read('components', 'TaskTabs.jsx');
  assert.match(tabs, /className="tt-machine" style=\{\{ '--mc': machineColour\(task\.machine \?\? 'local', machines\) \}\}/);
  assert.match(read('App.jsx'), /<TaskTabs\s+machines=\{machines\}/);
});
