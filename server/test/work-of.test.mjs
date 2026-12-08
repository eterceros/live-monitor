// The agent's work: phases minus the pauses inside them, over every cycle.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { workOf } from '../src/metrics.js';

const at = (min) => new Date(Date.UTC(2026, 0, 1, 0, min)).toISOString();
const s = (kind, name, from, to, meta = {}, outcome = 'ok') => ({
  kind, name, startedAt: at(from), endedAt: at(to), ms: (to - from) * 60000, outcome, meta,
});

test('queue, parks and waiting for a person are not work', () => {
  const r = workOf({
    timings: [
      s('wait', 'slot', 0, 300),
      s('phase', 'triage', 300, 302),
      s('phase', 'fixing', 302, 332),
      s('wait', 'person', 310, 330, { within: 'fixing' }),
      s('session', 'fix', 302, 332, { costUsd: 1.5 }),
    ],
  });
  assert.equal(r.workMs, 12 * 60000);
  assert.deepEqual(r.byPhase, { triage: 2 * 60000, fixing: 10 * 60000 });
  assert.equal(r.costUsd, 1.5);
  assert.equal(r.reworked, false);
  assert.equal(r.failed, false);
});

test('rework and failures are told apart; an ignored request is not rework', () => {
  assert.equal(workOf({ metricsCycle: 2 }).reworked, true);
  assert.equal(workOf({ changeRequests: [{ status: 'resolved' }] }).reworked, true);
  assert.equal(workOf({ changeRequests: [{ status: 'superseded' }, { status: 'pending' }] }).reworked, false);
  assert.equal(workOf({ timings: [s('phase', 'pr', 0, 1, {}, 'error')] }).failed, true);
});
