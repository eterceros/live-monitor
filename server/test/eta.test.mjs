// Time left until the draft PR: history by complexity, a starting figure, overruns.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_MS, etaHistory, etaOf } from '../src/eta.js';

const MIN = 60_000;
const now = Date.now();
const ago = (min) => new Date(now - min * MIN).toISOString();
const running = (name, min, extra = {}) => ({
  project: 'p', complexity: 'simple',
  timings: [{ kind: 'phase', name, startedAt: ago(min), endedAt: null, ms: null, meta: {} }],
  ...extra,
});
const past = (ms) => ({ project: 'p', complexity: 'simple', ms: ms * MIN, prMs: 2 * MIN });
const left = (eta) => Math.round(eta.remainingMs / MIN);

test('with no history the starting figure of the complexity counts down', () => {
  const eta = etaOf(running('fixing', 2), [], { now });
  assert.equal(left(eta), BASE_MS.simple / MIN - 2);
  assert.deepEqual(eta.phases, ['triage', 'fixing', 'testing', 'pr']);
  assert.equal(eta.current, 1);
  assert.equal(etaOf(running('browser_qa', 1), [], { qa: true, now }).current, 3);
});

test('history takes over as it grows', () => {
  assert.equal(left(etaOf(running('fixing', 0), Array(5).fill(past(20)), { now })), 16);
});

test('a plan with more left than usual raises the figure, never lowers it', () => {
  assert.equal(left(etaOf(running('fixing', 2), [], { planMs: 30 * MIN, now })), 33);
  assert.equal(left(etaOf(running('fixing', 2), [], { planMs: MIN, now })), 10);
});

test('past the usual it says so and looks at the tasks that also ran long', () => {
  const eta = etaOf(running('fixing', 30), [past(8), past(35), past(40), past(50)], { now });
  assert.equal(eta.over, true);
  assert.equal(left(eta), 10);
  assert.equal(left(etaOf(running('fixing', 40), [], { now })), 20);
});

test('in the PR phase only the PR is left; waiting for a person has no figure', () => {
  assert.equal(left(etaOf(running('pr', 1), [past(10)], { now })), 1);
  const asked = running('fixing', 5);
  asked.timings.push({ kind: 'wait', name: 'person', startedAt: ago(1), endedAt: null, meta: { within: 'fixing' } });
  assert.equal(etaOf(asked, [], { now }).remainingMs, null);
  assert.equal(etaOf({ timings: [] }, []), null);
});

test('only finished first-time tasks that reached the PR are history', () => {
  const t = (extra) => ({ state: 'done', timings: [{ kind: 'phase', name: 'pr', startedAt: ago(5), endedAt: ago(2), ms: 3 * MIN, meta: {} }], ...extra });
  assert.equal(etaHistory([t(), t({ metricsCycle: 2 }), t({ state: 'fixing' })]).length, 1);
});
