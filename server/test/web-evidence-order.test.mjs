import test from 'node:test';
import assert from 'node:assert/strict';
import { orderEvidence, nextFailing, tapZone } from '../../web/src/components/evidenceOrder.js';

const steps = [
  { id: 's1', scenario: 'A', what: 'one', expect: 'e1' },
  { id: 's2', scenario: 'A', what: 'two', expect: 'e2' },
  { id: 's3', scenario: 'B', what: 'three', expect: 'e3' },
];
const results = [
  { id: 's1', status: 'pass', note: 'n1' },
  { id: 's2', status: 'fail', note: 'n2' },
  { id: 's3', status: 'unverified', note: 'n3' },
];
const image = (path, ...ids) => ({ path, kind: 'image', steps: ids });
const video = (path, ...ids) => ({ path, kind: 'video', steps: ids });
const paths = (rows) => rows.map((r) => r.path);

test('plan order: each step\'s screenshots, then the videos that end there, unclaimed last', () => {
  const evidence = [
    image('loose'), image('c', 's3'), video('vA', 's2', 's1'), image('b', 's2'), image('a1', 's1'), image('a2', 's1'),
    image('unknown', 'zz'),
  ];
  const rows = orderEvidence(evidence, steps, results);
  assert.deepEqual(paths(rows), ['a1', 'a2', 'b', 'vA', 'c', 'loose', 'unknown']);
  assert.equal(rows.length, evidence.length);
  assert.ok(rows.every((r) => !('key' in r)));
});

test('a screenshot takes its first step, with its texts and result', () => {
  const [row] = orderEvidence([image('x', 's3', 's1')], steps, results);
  assert.deepEqual(
    [row.step, row.scenario, row.what, row.expect, row.status, row.note],
    ['s1', 'A', 'one', 'e1', 'pass', 'n1'],
  );
});

test('a video is as bad as the worst step it records and is named by its last', () => {
  const [row] = orderEvidence([video('v', 's1', 's2', 's3')], steps, results);
  assert.equal(row.step, 's3');
  assert.equal(row.status, 'fail');
  assert.equal(row.note, 'n2');
  const [unsure] = orderEvidence([video('v', 's1', 's3')], steps, results);
  assert.equal(unsure.status, 'unverified');
});

test('the old stored shape (`step`), unclaimed files and missing plan or results', () => {
  assert.equal(orderEvidence([{ path: 'o', kind: 'image', step: 's2' }], steps, results)[0].status, 'fail');
  const [loose] = orderEvidence([{ path: 'l', kind: 'image' }], steps, results);
  assert.deepEqual([loose.step, loose.status, loose.note, loose.scenario], [null, null, '', '']);
  assert.equal(orderEvidence([image('a', 's1')], steps)[0].status, null);
  assert.deepEqual(paths(orderEvidence([image('b', 's2'), image('a', 's1')])), ['b', 'a']);
  assert.deepEqual(orderEvidence([], steps, results), []);
});

test('nextFailing walks forward over fail and unverified, wrapping; -1 when there is no other', () => {
  const items = ['pass', 'fail', 'pass', 'unverified', null].map((status) => ({ status }));
  assert.equal(nextFailing(items, 0), 1);
  assert.equal(nextFailing(items, 1), 3);
  assert.equal(nextFailing(items, 3), 1);
  assert.equal(nextFailing([{ status: 'fail' }, { status: 'pass' }], 0), -1);
  assert.equal(nextFailing([{ status: 'fail' }], 0), -1);
  assert.equal(nextFailing([], 0), -1);
});

test('tapZone: the side quarters walk, the middle does not', () => {
  assert.deepEqual([0, 0.249, 0.25, 0.5, 0.749, 0.75, 1].map(tapZone),
    ['prev', 'prev', 'middle', 'middle', 'middle', 'next', 'next']);
});
