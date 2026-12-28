import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentRowName, collect, isAgentRow } from '../../web/src/backgroundRows.js';
import { agentRowName as serverName } from '../src/chats.js';

// What the strip above the composer lists, and how it names a resumed subagent.
const NOW = Date.parse('2026-09-14T12:00:00.000Z');
const at = (ms) => new Date(NOW + ms).toISOString();
const resumed = (id, over = {}) => ({
  id, kind: 'tool', name: 'SendMessage', summary: '{"to":"a1","summary":"Fix the tests","message":"go"}',
  background: true, status: 'running', taskType: 'local_agent', taskId: 't1', startedAt: at(-60000), ...over,
});
const agent = (id, status, over = {}) => ({
  id, kind: 'agent', name: 'Agent', summary: 'Explore: Look', background: true, status, taskId: 't1', startedAt: at(-90000), ...over,
});
const tree = (id, items) => ({ role: 'activity', id, items });
const ids = (rows) => rows.map((r) => r.item.id);

test('only agents, and live background rows of an agent task, are agents', () => {
  assert.equal(isAgentRow(agent('a', 'done')), true);
  assert.equal(isAgentRow(resumed('s')), true);
  assert.equal(isAgentRow(resumed('s', { status: 'stopping' })), true);
  assert.equal(isAgentRow(resumed('s', { status: 'done' })), false);
  assert.equal(isAgentRow(resumed('s', { background: false })), false);
  assert.equal(isAgentRow(resumed('s', { taskType: undefined })), false);
});

test('one line per task: the newest message, or the agent row while it is open', () => {
  const twice = [tree('m1', [agent('a', 'done')]), tree('m2', [resumed('s1'), resumed('s2', { startedAt: at(-1000) })])];
  const out = collect(twice, NOW);
  assert.deepEqual(ids(out.working), ['s2']);
  assert.equal(out.working[0].messageId, 'm2');
  assert.deepEqual([out.waves.done, out.waves.total], [0, 1]);
  assert.deepEqual(ids(collect([tree('m1', [agent('a', 'running')]), tree('m2', [resumed('s1')])], NOW).working), ['a']);
});

test('commands and servers keep their own lines', () => {
  const bash = (id, command) => ({ id, kind: 'bash', name: 'Bash', command, background: true, status: 'running', startedAt: at(-1000) });
  const out = collect([tree('m', [bash('b1', 'cargo test'), bash('b2', 'npx serve'), resumed('s1')])], NOW);
  assert.deepEqual(ids(out.working), ['b1', 's1']);
  assert.deepEqual(ids(out.serving), ['b2']);
});

test('the name is the summary field, whole or cut, and never raw JSON', () => {
  const cases = [
    ['{"to":"a1","summary":"Fix the tests","message":"go"}', 'Fix the tests'],
    ['{"to":"a1","summary":"Say \\"hi\\"","message":"a lo…', 'Say "hi"'],
    ['{"to":"a1","summary":"Fix the te…', 'Fix the te…'],
    ['{"to":"a1","summary":"Fix \\…', 'Fix…'],
    ['{"to":"a1","summary":"Caf\\u00…', 'Caf…'],
    ['{"to":"a1","message":"write \\"summary\\":\\"no\\" and mo…', 'a1'],
    ['{"to":"a1","summary":"","message":"go"}', 'a1'],
    ['{"mess…', 'SendMessage'],
    ['', 'SendMessage'],
    ['Look at the logs', 'Look at the logs'],
  ];
  for (const [summary, want] of cases) {
    assert.equal(agentRowName(resumed('s', { summary })), want, summary);
    assert.equal(serverName(resumed('s', { summary })), want, `server: ${summary}`);
  }
  assert.equal(agentRowName(agent('a', 'running')), 'Look');
});
