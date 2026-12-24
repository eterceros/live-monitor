// The board's log tools as the pipeline wires them into a chat: a task chat and
// a project chat both get the `board` MCP server, each scoped to its own
// project, and plan mode allows both tools.
import './isolate.mjs'; // first: isolates the data directory
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';

const { saveProjects } = await import('../src/projects.js');
const who = { assignee: 'a', reviewer: 'r' };
const entry = (id) => ({ id, name: id, ...who, repo: `o/${id}`, repoPath: `/board/${id}`, worktreeRoot: `/board/${id}-wt` });
saveProjects([entry('hfs'), entry('ehr')]);

const pipeline = await import('../src/pipeline.js');
const { store } = await import('../src/store.js');
const projectchats = await import('../src/projectchats.js');
const { BOARD_TOOL_NAMES } = await import('../src/boardlogs.js');

const addTask = (number, project) => {
  const task = store.addTask({ number, title: `title-${number}`, labels: [], url: `https://x/${number}`, closed: false }, project);
  task.worktreePath = tempDir(`hfsmon-bl-${number}-`);
  task.log = [{ ts: '2026-01-01T00:00:00Z', phase: 'fix', line: `line of ${number}` }];
  return task;
};
const task = addTask(9701, 'hfs');
const sibling = addTask(9702, 'hfs');
const foreign = addTask(9703, 'ehr');
const holder = projectchats.getHolder('hfs', 'local');
holder.worktreePath = tempDir('hfsmon-bl-holder-');

const opened = [];
after(() => {
  for (const [key, chatId] of opened) pipeline.closeLiveSession(key, chatId);
});

function liveFor(owner) {
  const chat = owner.chats[0];
  opened.push([pipeline.ownerKeyOf(owner), chat.id]);
  return { chat, live: pipeline.liveEntryOf(owner, chat) };
}

async function connect(server) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverSide);
  const client = new Client({ name: 'boardlogs-chat-test', version: '1.0.0' });
  await client.connect(clientSide);
  return client;
}

const call = async (client, name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: r.isError === true, text: r.content[0].text };
};

test('a task chat gets the board server, scoped to its project and defaulting to its task', async () => {
  const { live } = liveFor(task);
  assert.ok(live.session.mcpServers.board, 'no board MCP server');
  const client = await connect(live.session.mcpServers.board);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => `mcp__board__${t.name}`).sort(), [...BOARD_TOOL_NAMES].sort());

  const list = await call(client, 'list_tasks');
  assert.equal(list.isError, false, list.text);
  assert.match(list.text, /#9701 \[[^\]]*\] \(this chat's task\)/);
  assert.match(list.text, new RegExp(`#${sibling.issue} `));
  assert.doesNotMatch(list.text, new RegExp(`#${foreign.issue} |#undefined|#null`));

  const own = await call(client, 'task_log');
  assert.equal(own.isError, false, own.text);
  assert.match(own.text, /line of 9701/);
  assert.equal((await call(client, 'task_log', { issue: foreign.issue })).isError, true);
});

test('a project chat gets the board server, with no task of its own', async () => {
  const { live } = liveFor(holder);
  assert.ok(live.session.mcpServers.board, 'no board MCP server');
  const client = await connect(live.session.mcpServers.board);

  const list = await call(client, 'list_tasks');
  assert.equal(list.isError, false, list.text);
  assert.match(list.text, /#9701 /);
  assert.match(list.text, /#9702 /);
  assert.doesNotMatch(list.text, /#9703 |this chat's task/);

  const bare = await call(client, 'task_log');
  assert.equal(bare.isError, true);
  assert.match(bare.text, /pass `issue`/);
  assert.match((await call(client, 'task_log', { issue: sibling.issue })).text, /line of 9702/);
});

for (const [kind, owner] of [['task', task], ['project', holder]]) {
  test(`plan mode allows both board tools in a ${kind} chat`, async () => {
    const { chat, live } = liveFor(owner);
    chat.planMode = true;
    try {
      const decide = (name) => pipeline.chatCanUseTool(owner, chat, live, name, {}, { toolUseID: 'x', signal: new AbortController().signal });
      for (const name of BOARD_TOOL_NAMES) assert.deepEqual(await decide(name), { behavior: 'allow' }, name);
      // Not a blanket yes: a write, and an unknown tool of the same server, are refused.
      for (const name of ['Write', 'mcp__board__delete_task']) assert.equal((await decide(name)).behavior, 'deny', name);
    } finally {
      chat.planMode = false;
    }
  });
}
