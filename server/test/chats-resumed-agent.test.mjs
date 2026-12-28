// A finished subagent resumed with a message is a `SendMessage` tool row, not
// an agent row. It is still a subagent at work: the guards must count it.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './teardown.mjs';

const dataDir = tempDir('hfsmon-resumed-');
process.env.HFSMON_DATA_DIR = dataDir;
process.env.HFSMON_NO_AUTOSTART = '1';

let chats;
let move;
before(async () => {
  chats = await import('../src/chats.js');
  move = await import('../src/move.js');
});

const NOW = Date.parse('2026-09-14T12:00:00.000Z');
const at = (ms) => new Date(NOW + ms).toISOString();
const agent = (id, status, over = {}) => ({
  id, kind: 'agent', name: 'Agent', summary: 'general-purpose: Review', status, children: [], startedAt: at(-600000),
  ...(status === 'done' ? { endedAt: at(-300000) } : {}), ...over,
});
const resumed = (id, taskId, over = {}) => ({
  id, kind: 'tool', name: 'SendMessage', summary: '{"to":"a1","summary":"Fix the tests","message":"go"}',
  background: true, status: 'running', taskType: 'local_agent', taskId, startedAt: at(-60000), ...over,
});
const tree = (id, items) => ({ role: 'activity', id, items });
const chatWith = (...messages) => Object.assign(chats.makeChat(), { messages });
const agentsOf = (chat) => chats.chatRunning(chat, NOW)?.agents ?? null;

test('a resumed subagent counts as one running agent, and its finished wave does not', () => {
  const chat = chatWith(tree('m1', [agent('a1', 'done', { taskId: 't1' }), agent('a2', 'done')]), tree('m2', [resumed('s1', 't1')]));
  assert.deepEqual(chats.chatRunning(chat, NOW), { agents: { total: 1, done: 0, running: 1 }, commands: 0, servers: 0, estimateMs: null });
});

test('a resumed subagent being stopped still counts; a finished one does not', () => {
  assert.equal(agentsOf(chatWith(tree('m', [resumed('s1', 't1', { status: 'stopping' })]))).running, 1);
  assert.equal(agentsOf(chatWith(tree('m', [resumed('s1', 't1', { status: 'done' })]))), null);
});

test('a plain message, or a task of another type, is not an agent', () => {
  assert.equal(agentsOf(chatWith(tree('m', [resumed('s1', null, { background: false })]))), null);
  assert.equal(agentsOf(chatWith(tree('m', [resumed('s1', 't1', { taskType: 'local_bash' })]))), null);
});

test('several open rows of one task are one agent', () => {
  const chat = chatWith(
    tree('m1', [agent('a1', 'running', { taskId: 't1' })]),
    tree('m2', [resumed('s1', 't1'), resumed('s2', 't1'), resumed('s3', 't2')]),
  );
  assert.deepEqual(agentsOf(chat), { total: 2, done: 0, running: 2 });
});

test('an agent of a live wave that was resumed is running, not done', () => {
  const chat = chatWith(tree('m1', [agent('a1', 'done', { taskId: 't1' }), agent('a2', 'running', { taskId: 't2' }), resumed('s1', 't1')]));
  assert.deepEqual(agentsOf(chat), { total: 2, done: 0, running: 2 });
});

test('a row under a finished agent counts too', () => {
  const chat = chatWith(tree('m1', [agent('boss', 'done', { children: [resumed('s1', 't1')] })]));
  assert.equal(agentsOf(chat).running, 1);
});

test('the name comes from the call, even when its JSON was cut', () => {
  const name = (summary) => chats.agentRowName({ kind: 'tool', name: 'SendMessage', summary });
  assert.equal(name('{"to":"a1","summary":"Say \\"hi\\"","message":"go"}'), 'Say "hi"');
  assert.equal(name('{"to":"a1","summary":"Fix the te…'), 'Fix the te…');
  assert.equal(name('{"to":"a1","message":"a long mess…'), 'a1');
  assert.equal(name('{"mess…'), 'SendMessage');
});

test('moving the checkout is blocked once by a resumed subagent, with a readable name', () => {
  const chat = chatWith(tree('m1', [agent('a1', 'done', { taskId: 't1' })]), tree('m2', [resumed('s1', 't1'), resumed('s2', 't1')]));
  const { background, servers } = move.runningItems({ chats: [chat] }, NOW);
  assert.deepEqual(background.map((b) => [b.name, b.taskId]), [['Fix the tests', 't1']]);
  assert.deepEqual(servers, []);
});
