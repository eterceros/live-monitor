import './isolate.mjs'; // first: opencode.js reaches claude.js, and from there the data directory

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { planChangeMcpServers } from '../src/planchange.js';
import { opencodeMcpServers, MAX_TASK_CHARS, DEFAULT_SANDBOX } from '../src/opencode.js';
import { boardMcpServers, DEFAULT_TAIL, MAX_TAIL } from '../src/boardlogs.js';

// The board's own MCP tools (`mcp__plan__propose_change`, `mcp__opencode__delegate`,
// `mcp__board__list_tasks`, `mcp__board__task_log`) as the Claude session sees them: listed and called over MCP, not by calling the
// handler directly. zod turns the schemas into the JSON Schema the model reads,
// and the MCP SDK validates the arguments before the handler runs; a zod or
// @modelcontextprotocol/sdk upgrade can change either without any other test failing.

async function connect(server) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverSide);
  const client = new Client({ name: 'contract-test', version: '1.0.0' });
  await client.connect(clientSide);
  return client;
}

async function only(client) {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 1);
  return tools[0];
}

/** A tools/call that the SDK rejects can come back as an isError result or as a
 *  thrown protocol error, depending on the SDK version; both mean "refused". */
async function refused(client, name, args) {
  try {
    const r = await client.callTool({ name, arguments: args });
    return r.isError === true;
  } catch {
    return true;
  }
}

function fakeMachine(answer) {
  const calls = [];
  return {
    calls,
    path: path.posix,
    exec: async (file, args, opts) => {
      calls.push({ file, args, opts });
      opts.onLine?.(JSON.stringify({ type: 'text', part: { type: 'text', text: answer } }));
      return { ok: true, code: 0, stdout: JSON.stringify({ type: 'text', part: { type: 'text', text: answer } }), stderr: '' };
    },
    zenProxyPort: async () => 4321,
    fs: { exists: async () => false, mkdir: async () => {}, writeFile: async () => {} },
  };
}

test('plan: propose_change advertises its schema as JSON Schema', async () => {
  const client = await connect(planChangeMcpServers({ onPropose: async () => ({ ok: true }) }).plan);
  const t = await only(client);
  assert.equal(t.name, 'propose_change');
  const s = t.inputSchema;
  assert.equal(s.type, 'object');
  assert.deepEqual(s.required, ['reason']);
  assert.deepEqual(Object.keys(s.properties).sort(), ['check', 'newTasks', 'reason']);
  assert.equal(s.properties.reason.type, 'string');
  assert.equal(s.properties.reason.minLength, 1);
  assert.equal(s.properties.newTasks.type, 'array');
  assert.equal(s.properties.newTasks.maxItems, 5);
  const item = s.properties.newTasks.items;
  assert.deepEqual([...item.required].sort(), ['dependsOn', 'files', 'id', 'what']);
  assert.equal(item.properties.files.type, 'array');
  assert.equal(item.properties.files.items.type, 'string');
  // `check` is nullable: the model may send null to clear it
  const check = s.properties.check;
  const types = [check.type, ...(check.anyOf ?? []).map((x) => x.type)].flat().filter(Boolean);
  assert.deepEqual([...new Set(types)].sort(), ['null', 'string']);
});

test('plan: a valid call reaches the handler with the arguments as sent', async () => {
  const seen = [];
  const client = await connect(planChangeMcpServers({
    onPropose: async (args) => { seen.push(args); return { ok: true, text: 'aplicado' }; },
  }).plan);
  const args = {
    reason: 'the check is wrong',
    check: null,
    newTasks: [{ id: 't9', what: 'add x', files: ['a.js'], dependsOn: ['t1'] }],
  };
  const r = await client.callTool({ name: 'propose_change', arguments: args });
  assert.notEqual(r.isError, true);
  assert.deepEqual(r.content, [{ type: 'text', text: 'aplicado' }]);
  assert.deepEqual(seen, [args]);
});

test('plan: a refused proposal comes back as an MCP error result', async () => {
  const client = await connect(planChangeMcpServers({ onPropose: async () => ({ ok: false, text: 'no' }) }).plan);
  const r = await client.callTool({ name: 'propose_change', arguments: { reason: 'x' } });
  assert.equal(r.isError, true);
  assert.deepEqual(r.content, [{ type: 'text', text: 'no' }]);
});

test('plan: invalid arguments never reach the handler', async () => {
  let calls = 0;
  const client = await connect(planChangeMcpServers({ onPropose: async () => { calls += 1; return { ok: true }; } }).plan);
  const task = { id: 't', what: 'w', files: [], dependsOn: [] };
  for (const bad of [
    {},
    { reason: '' },
    { reason: 'x', newTasks: Array.from({ length: 6 }, () => task) },
    { reason: 'x', newTasks: [{ id: 't', what: 'w' }] },
    { reason: 'x', check: 3 },
  ]) {
    assert.equal(await refused(client, 'propose_change', bad), true, JSON.stringify(bad));
  }
  assert.equal(calls, 0);
});

test('opencode: delegate advertises task and sandbox with their limits and default', async () => {
  const client = await connect(opencodeMcpServers({ machine: fakeMachine('hola'), cwd: '/wt/x', configDir: '/scratch/x' }).opencode);
  const t = await only(client);
  assert.equal(t.name, 'delegate');
  const s = t.inputSchema;
  assert.deepEqual(s.required, ['task']);
  assert.equal(s.properties.task.type, 'string');
  assert.equal(s.properties.task.minLength, 1);
  assert.equal(s.properties.task.maxLength, MAX_TASK_CHARS);
  assert.match(s.properties.task.description, /OpenCode/);
  assert.deepEqual(s.properties.sandbox.enum, ['read-only', 'workspace-write']);
  assert.equal(s.properties.sandbox.default, DEFAULT_SANDBOX);
  assert.match(s.properties.sandbox.description, /read-only/);
});

test('opencode: a call without sandbox runs read-only and returns the answer', async () => {
  const machine = fakeMachine('hecho');
  const client = await connect(opencodeMcpServers({ machine, cwd: '/wt/x', configDir: '/scratch/x' }).opencode);
  const r = await client.callTool({ name: 'delegate', arguments: { task: 'revisa esto' } });
  assert.notEqual(r.isError, true, JSON.stringify(r.content));
  assert.match(r.content[0].text, /hecho/);
  assert.equal(machine.calls.length, 1);
  const written = JSON.stringify(machine.calls[0]);
  assert.match(written, /revisa esto/);
});

test('opencode: invalid arguments never start opencode', async () => {
  const machine = fakeMachine('x');
  const client = await connect(opencodeMcpServers({ machine, cwd: '/wt/x', configDir: '/scratch/x' }).opencode);
  for (const bad of [
    {},
    { task: '' },
    { task: 'x'.repeat(MAX_TASK_CHARS + 1) },
    { task: 'x', sandbox: 'danger-full-access' },
  ]) {
    assert.equal(await refused(client, 'delegate', bad), true, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(machine.calls.length, 0);
});

const boardDeps = (tasks = []) => ({ self: { project: 'hfs', issue: 7 }, tasks: () => tasks });
const boardTask = {
  issue: 7, project: 'hfs', title: 'seven', state: 'running', updatedAt: '2026-01-02T00:00:00Z',
  log: [
    { ts: 't1', phase: 'plan', line: 'first' },
    { ts: 't2', phase: 'fix', line: 'second Boom' },
  ],
};

test('board: list_tasks and task_log advertise their schemas, both read only', async () => {
  const client = await connect(boardMcpServers(boardDeps()).board);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['list_tasks', 'task_log']);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  for (const t of tools) {
    assert.equal(t.annotations?.readOnlyHint, true, t.name);
    assert.equal(t.inputSchema.type, 'object', t.name);
  }
  assert.deepEqual(Object.keys(byName.list_tasks.inputSchema.properties ?? {}), []);
  const s = byName.task_log.inputSchema;
  assert.deepEqual(s.required ?? [], []);
  assert.deepEqual(
    Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, v.type])),
    { issue: 'integer', grep: 'string', phase: 'string', run: 'string', tail: 'integer' },
  );
  assert.ok(s.properties.tail.description.includes(`default ${DEFAULT_TAIL}, at most ${MAX_TAIL}`));
});

test('board: valid calls answer from the tasks, errors come back as MCP error results', async () => {
  const client = await connect(boardMcpServers(boardDeps([boardTask])).board);
  const list = await client.callTool({ name: 'list_tasks', arguments: {} });
  assert.notEqual(list.isError, true, JSON.stringify(list.content));
  assert.match(list.content[0].text, /#7 \[running\].*seven/);

  const log = await client.callTool({ name: 'task_log', arguments: { grep: 'boom', phase: 'fix', tail: 1 } });
  assert.notEqual(log.isError, true, JSON.stringify(log.content));
  assert.match(log.content[0].text, /second Boom/);
  assert.doesNotMatch(log.content[0].text, /first/);

  const missing = await client.callTool({ name: 'task_log', arguments: { issue: 8 } });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /No task #8/);
});

test('board: invalid task_log arguments are refused before reading any task', async () => {
  let reads = 0;
  const client = await connect(boardMcpServers({
    self: { project: 'hfs', issue: 7 },
    tasks: () => { reads += 1; return [boardTask]; },
  }).board);
  for (const bad of [{ issue: '7' }, { issue: 1.5 }, { grep: 3 }, { phase: 1 }, { run: 2 }, { tail: 'all' }, { tail: 2.5 }]) {
    assert.equal(await refused(client, 'task_log', bad), true, JSON.stringify(bad));
  }
  assert.equal(reads, 0);
});
