import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyUpdate, indexItems, keepDetail, upsertItem } from '../../web/src/activityMerge.js';

// How the browser lays `task-chat-update` events over the messages it holds.
// A row repeated by mistake is never closed, and stays «running» in the strip.
const row = (id, over = {}) => ({ id, kind: 'tool', name: 'SendMessage', status: 'running', ...over });
const agent = (id, children, over = {}) => ({ id, kind: 'agent', name: 'Agent', status: 'done', children, ...over });
const message = (id, items) => ({ id, role: 'activity', items });
const flat = (items) => items.flatMap((i) => [i, ...flat(i.children ?? [])]);
const idsOf = (items) => flat(items).map((i) => i.id);
const open = (messages) => messages.flatMap((m) => flat(m.items)).filter((i) => i.status === 'running').map((i) => i.id);

test('the same nested update twice, then done: one row, done', () => {
  let messages = [message('m1', [agent('boss', [row('s1')])])];
  const send = (item) => { messages = applyUpdate(messages, { messageId: 'm1', item, parentId: 'boss' }); };
  send(row('s1', { progress: 'Reading x' }));
  send(row('s1', { progress: 'Reading x' }));
  assert.deepEqual(idsOf(messages[0].items), ['boss', 's1']);
  send(row('s1', { status: 'done' }));
  assert.deepEqual(idsOf(messages[0].items), ['boss', 's1']);
  assert.equal(messages[0].items[0].children[0].status, 'done');
  assert.deepEqual(open(messages), []);
});

test('an unknown parent: one row at the top, updated and not repeated', () => {
  let items = upsertItem([row('a')], row('s1'), 'ghost');
  assert.deepEqual(items.map((i) => i.id), ['a', 's1']);
  items = upsertItem(items, row('s1'), 'ghost');
  items = upsertItem(items, row('s1', { status: 'done' }), 'ghost');
  assert.deepEqual(items.map((i) => [i.id, i.status]), [['a', 'running'], ['s1', 'done']]);
});

test('a row kept at the top moves under its parent once the parent is known', () => {
  const orphan = upsertItem([], row('s1'), 'boss');
  // The parent arrives without it, and the row is updated.
  let items = upsertItem(orphan, agent('boss', []), null);
  items = upsertItem(items, row('s1', { status: 'done' }), 'boss');
  assert.deepEqual(idsOf(items), ['boss', 's1']);
  assert.equal(items[0].children[0].status, 'done');
  // The parent arrives already holding it.
  items = upsertItem(orphan, agent('boss', [row('s1', { status: 'done' })]), null);
  assert.deepEqual(idsOf(items), ['boss', 's1']);
  assert.equal(items[0].children[0].status, 'done');
});

test('a nested row updated without its parent id is updated where it is', () => {
  const items = upsertItem([agent('boss', [row('s1'), row('s2')])], row('s1', { status: 'done' }), null);
  assert.deepEqual(idsOf(items), ['boss', 's1', 's2']);
  assert.equal(items[0].children[0].status, 'done');
});

test('closing rows of two messages, one of them nested: none stays open', () => {
  let messages = [message('m1', [agent('boss', [row('s1')])]), message('m2', [row('s2')])];
  const progress = { messageId: 'm1', item: row('s1', { progress: 'x' }), parentId: 'boss' };
  for (const update of [
    progress, progress,
    { messageId: 'm1', item: row('s1', { status: 'done' }), parentId: 'boss' },
    { messageId: 'm2', item: row('s2', { status: 'done' }), parentId: null },
  ]) messages = applyUpdate(messages, update);
  assert.deepEqual(open(messages), []);
  assert.deepEqual(messages.map((m) => idsOf(m.items)), [['boss', 's1'], ['s2']]);
});

test('an update does not mutate what it was given, and keeps untouched branches', () => {
  const before = [agent('boss', [row('s1')]), agent('other', [row('o1')])];
  const copy = structuredClone(before);
  const after = upsertItem(before, row('s1', { status: 'done' }), 'boss');
  assert.deepEqual(before, copy);
  assert.equal(after[1], before[1]);
});

test('an agent resent with light children keeps the detail its calls had here', () => {
  const end = { status: 'done', endedAt: 't1' };
  const light = { cold: true, lazy: true };
  let messages = [message('m1', [agent('boss', [row('a', { ...end, output: 'read' }), row('b', { ...end, output: 'first run' })], { status: 'running' })])];
  messages = applyUpdate(messages, {
    messageId: 'm1', parentId: null,
    item: agent('boss', [row('a', { ...end, ...light }), row('b', { ...end, endedAt: 't2', ...light }), row('c', { ...end, ...light })], { status: 'running', text: 'on it' }),
  });
  const [boss] = messages[0].items;
  assert.equal(boss.text, 'on it');
  assert.deepEqual(boss.children.map((c) => [c.id, c.output, Boolean(c.cold)]), [['a', 'read', false], ['b', undefined, true], ['c', undefined, true]]);
});

test('held detail stays only while it is what the server has: not after a backfill, nor once it is in the cold store', () => {
  const end = { status: 'done', endedAt: 't1' };
  const call = (id, over = {}) => row(id, { ...end, output: id, ...over });
  const inner = agent('in', undefined, { ...end, hiddenChildren: 2, cold: true, lazy: true, coldCounts: { tools: 3, agents: 0, failed: 1 } });
  const held = agent('boss', [call('a', { status: 'error' }), inner], { ...end, output: 'report' });
  const { children, output, ...light } = held;
  const send = (over) => keepDetail({ ...light, cold: true, lazy: true, coldCounts: { tools: 7, agents: 1, failed: 2 }, ...over }, indexItems([held]));
  assert.deepEqual(send({}), held);
  for (const over of [
    { coldCounts: { tools: 8, agents: 1, failed: 2 } }, { coldCounts: undefined }, { hiddenChildren: 1 },
    { endedAt: 't2' }, { status: 'stopped' }, { lazy: undefined },
  ]) assert.deepEqual([send(over).cold, send(over).output], [true, undefined], JSON.stringify(over));
});
