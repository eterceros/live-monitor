// The Artifact gate as the board wires it: a PreToolUse hook inside
// `ghGateHooks` (a `canUseTool` rule never runs under bypass), the
// confirmation parked on the chat or the task, and plan mode.
import { test, before, after } from 'node:test';
import { ARTIFACT_MATCHER } from '../src/artifactgate.js';
import assert from 'node:assert/strict';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_DATA_DIR = tempDir('hfsmon-artifact-');
process.env.HFSMON_NO_AUTOSTART = '1';

let pipeline;
let store;
let config;
before(async () => {
  pipeline = await import('../src/pipeline.js');
  ({ store } = await import('../src/store.js'));
  ({ config } = await import('../src/config.js'));
});

// The product unrefs its timers (the server stays alive through its own
// handles); a test awaiting one of them would otherwise find the event loop
// empty and be cancelled, with every test queued behind it.
const keepAlive = setInterval(() => {}, 60_000);
after(() => clearInterval(keepAlive));

let n = 9500;
function freshTask(fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  task.worktreePath = tempDir(`hfsmon-art-wt-${n}-`);
  task.branch = `feat/${n}-x`;
  return Object.assign(task, fields);
}

const ENTRY = 1;   // PreToolUse[0] is Bash; the Artifact entry sits behind it.
const decisionOf = (out) => out?.hookSpecificOutput?.permissionDecision ?? 'allow';
const until = async (ok, what, ms = 3000) => {
  const start = Date.now();
  while (!ok()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1));
  }
};
const call = (hooks, tool_input, extra = {}) => hooks.PreToolUse[ENTRY].hooks[0](
  { hook_event_name: 'PreToolUse', tool_name: 'Artifact', tool_input, tool_use_id: `u${Math.random().toString(36).slice(2)}`, ...extra },
  undefined,
  { signal: new AbortController().signal },
);

test('the hook is an entry of ghGateHooks, behind Bash, with an explicit timeout', () => {
  const hooks = pipeline.ghGateHooks(freshTask(), 'fix');
  assert.equal(hooks.PreToolUse[0].matcher, 'Bash');
  assert.equal(hooks.PreToolUse[ENTRY].matcher, ARTIFACT_MATCHER);
  assert.ok(hooks.PreToolUse[ENTRY].timeout > (config.ask?.timeoutMinutes ?? 20) * 60, 'longer than the board\'s own timer');
});

test('with no manual step, every phase reads, and so do its subagents', async () => {
  const task = freshTask();
  for (const phase of ['triage', 'advisor', 'plan', 'fix', 'fix:t1', 'gaps', 'qa', 'pr', 'cr', 'chat', 'plan:t1']) {
    for (const extra of [{}, { agent_id: 'sub1' }]) {
      const hooks = pipeline.ghGateHooks(task, phase);
      assert.equal(decisionOf(await call(hooks, { action: 'list', scope: 'mine' }, extra)), 'allow', `${phase} list`);
      assert.equal(decisionOf(await call(hooks, { action: 'read' }, extra)), 'allow', `${phase} read`);
    }
  }
  assert.equal(task.canvasWarning, null);
});

const mcp = (name) => `mcp__claude-artifacts__${name}`;
const callTool = (hooks, tool_name, tool_input = {}, extra = {}) => hooks.PreToolUse[ENTRY].hooks[0](
  { hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: `u${Math.random().toString(36).slice(2)}`, ...extra },
  undefined,
  { signal: new AbortController().signal },
);
const SLUG = '11111111-1111-4111-8111-111111111111';
const seen = (hooks, title) => hooks.PostToolUse[0].hooks[0]({
  hook_event_name: 'PostToolUse', tool_name: mcp('get_artifact'),
  tool_response: [{ type: 'text', text: JSON.stringify({ slug: SLUG, title }) }],
});
const answer = (task, label) => {
  const [q] = task.pending.questions;
  pipeline.answerTaskPending(`hfs#${task.issue}`, { id: task.pending.id, answers: { [q.question]: label } });
};

test('every phase creates and publishes with nothing parked, and so do its subagents', async () => {
  for (const phase of ['triage', 'plan', 'fix', 'gaps', 'qa', 'cr', 'chat', 'plan:t1']) {
    const task = freshTask();
    const hooks = pipeline.ghGateHooks(task, phase);
    for (const extra of [{}, { agent_id: 's1' }]) {
      assert.equal(decisionOf(await call(hooks, { action: 'publish' }, extra)), 'allow', phase);
      assert.equal(decisionOf(await callTool(hooks, mcp('publish_files'), { title: 'T', files: [] }, extra)), 'allow', phase);
    }
    assert.ok(!task.pending, phase);
    assert.ok(task.log.some((l) => /publicar y cambiar no se pregunta/.test(l.line)), 'the auto-yes leaves a trace');
  }
});

test('the lock: unread is denied, read and unlocked passes, locked parks a question', async () => {
  const task = freshTask();
  const hooks = pipeline.ghGateHooks(task, 'fix');
  const write = () => callTool(hooks, mcp('publish_files'), { slug: SLUG, files: [] });
  assert.equal(decisionOf(await write()), 'deny', 'never read');
  await seen(hooks, 'Login');
  assert.equal(decisionOf(await write()), 'allow');
  await seen(hooks, '\u{1F512} Login');
  assert.equal(decisionOf(await callTool(hooks, mcp('publish_files'), { slug: SLUG }, { agent_id: 's1' })), 'deny');
  const held = write();
  await until(() => task.pending, 'the lock question');
  assert.match(task.pending.questions[0].question, /Login».*locked with/, 'it names the canvas by its title');
  answer(task, 'No');
  assert.equal(decisionOf(await held), 'deny');
  const allowed = write();
  await until(() => task.pending, 'asked again');
  answer(task, 'Sí, publicar');
  assert.equal(decisionOf(await allowed), 'allow');
});

test('a lock in a chat is asked in that chat', async () => {
  const task = freshTask();
  const chat = { id: 'c-lock', planMode: false, pending: null, messages: [], title: 't' };
  task.chats = [chat];
  const live = { pending: new Map(), opencodeCalls: [], artifactOk: new Set() };
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  await seen(hooks, '\u{1F512} Login');
  const held = callTool(hooks, mcp('db_write'), { slug: SLUG, ops: [] });
  await until(() => chat.pending, 'the chat question');
  live.pending.get(chat.pending.id).resolve({ behavior: 'allow', answers: { q: 'No' } });
  assert.equal(decisionOf(await held), 'deny');
});

test('an unattended phase holds a deletion and lets it through only on a yes', async () => {
  const task = freshTask();
  const hooks = pipeline.ghGateHooks(task, 'fix');
  const held = call(hooks, { action: 'delete_asset', asset_id: 'a' });
  await until(() => task.pending?.kind === 'question', 'the pending');
  assert.equal(task.pending.source, 'board');
  answer(task, 'Sí, publicar');
  assert.equal(decisionOf(await held), 'allow');
  const refused = call(hooks, { action: 'delete_asset', asset_id: 'a' });
  await until(() => task.pending, 'the second pending');
  answer(task, 'Otro: sí, claro');
  assert.equal(decisionOf(await refused), 'deny', '«Otro» is a no');
});

test('nobody answering in time is a no, and a gate that breaks denies', async () => {
  const task = freshTask();
  const saved = config.ask?.timeoutMinutes;
  config.ask = { ...(config.ask ?? {}), timeoutMinutes: 0.001 };
  try {
    assert.equal(decisionOf(await call(pipeline.ghGateHooks(task, 'gaps'), { action: 'delete_asset' })), 'deny');
    assert.equal(task.pending, null);
  } finally {
    config.ask = { ...config.ask, timeoutMinutes: saved };
  }
  const broken = {};
  Object.defineProperty(broken, 'action', { get() { throw new Error('boom'); } });
  assert.equal(decisionOf(await call(pipeline.ghGateHooks(task, 'fix'), broken)), 'deny', 'fails closed');
});

test('in a chat the question is parked on the chat, a second one waits, and a yes is remembered', async () => {
  const task = freshTask();
  const chat = { id: 'c-art', planMode: false, pending: null, messages: [], title: 't' };
  task.chats = [chat];
  const live = { pending: new Map(), opencodeCalls: [], artifactOk: new Set() };
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  const held = call(hooks, { action: 'delete_asset' }, { tool_use_id: 'tu-1' });
  await until(() => chat.pending, 'the chat pending');
  assert.ok(chat.pending.id.startsWith('artifact:'));
  assert.equal(decisionOf(await call(hooks, { action: 'delete_asset' })), 'deny');
  live.pending.get(chat.pending.id).resolve({ behavior: 'allow', answers: { q: 'Sí, publicar' } });
  assert.equal(decisionOf(await held), 'allow');
  assert.ok(live.artifactOk.has('tu-1'));
  // A chat without its context cannot ask, so it denies.
  assert.equal(decisionOf(await call(pipeline.ghGateHooks(task, 'chat'), { action: 'delete_asset' })), 'deny');
});

test('plan mode: chatCanUseTool lets through reads, new artifacts and what the hook said yes to', async () => {
  const task = freshTask();
  const chat = { id: 'c-plan', planMode: true, pending: null, messages: [], title: 't' };
  task.chats = [chat];
  const live = { pending: new Map(), opencodeCalls: [], artifactOk: new Set() };
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  const can = (tool, input, id) => pipeline.chatCanUseTool(task, chat, live, tool, input, { toolUseID: id, signal: new AbortController().signal });
  assert.equal((await can(mcp('read_artifact'), {}, 'r')).behavior, 'allow');
  assert.equal((await can(mcp('publish_version'), {}, 'new')).behavior, 'allow');
  assert.equal((await can(mcp('publish_version'), { slug: SLUG }, 'p1')).behavior, 'deny', 'not seen by the hook');
  await seen(hooks, 'Login');
  assert.equal(decisionOf(await callTool(hooks, mcp('publish_version'), { slug: SLUG }, { tool_use_id: 'p1' })), 'allow');
  assert.equal((await can(mcp('publish_version'), { slug: SLUG }, 'p1')).behavior, 'allow');
  assert.equal((await can('Write', {}, 'w')).behavior, 'deny');
});

test('delete outside plan mode is refused at once in a chat: no question is parked', async () => {
  const task = freshTask();
  const chat = { id: 'c-del', planMode: false, pending: null, messages: [], title: 't' };
  task.chats = [chat];
  const live = { pending: new Map(), opencodeCalls: [], artifactOk: new Set() };
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  const out = await call(hooks, { action: 'delete', url: 'https://claude.ai/artifact/x' }, { tool_use_id: 'tu-del' });
  assert.equal(decisionOf(out), 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /claude\.ai/);
  assert.equal(chat.pending, null);
  assert.equal(live.pending.size, 0);
  assert.equal(live.artifactOk.has('tu-del'), false);
  // Another deletion still asks.
  const held = call(hooks, { action: 'delete_asset' });
  await until(() => chat.pending, 'still asks');
  live.pending.get(chat.pending.id).resolve({ behavior: 'allow', answers: { q: 'No' } });
  assert.equal(decisionOf(await held), 'deny');
});

test('delete is refused at once in an unattended phase and in a plan:<id> run', async () => {
  const task = freshTask();
  assert.equal(decisionOf(await call(pipeline.ghGateHooks(task, 'fix'), { action: 'delete' })), 'deny');
  assert.ok(!task.pending, 'nothing parked on the task');
  // plan:<id> runs run under bypass even though chat.planMode is true.
  const chat = { id: 'c-del-plan', planMode: true, pending: null, messages: [], title: 't' };
  task.chats = [chat];
  const live = { pending: new Map(), opencodeCalls: [], artifactOk: new Set() };
  const hooks = pipeline.ghGateHooks(task, 'plan:t1', { chat, live });
  assert.equal(decisionOf(await call(hooks, { action: 'delete' })), 'deny');
  assert.equal(chat.pending, null);
});

test('delete in a chat in plan mode still asks, a yes is memoized and chatCanUseTool lets it through', async () => {
  const task = freshTask();
  const chat = { id: 'c-del-pm', planMode: true, pending: null, messages: [], title: 't' };
  task.chats = [chat];
  const live = { pending: new Map(), opencodeCalls: [], artifactOk: new Set() };
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  const input = { action: 'delete', url: 'https://claude.ai/artifact/x' };
  const held = call(hooks, input, { tool_use_id: 'tu-pm' });
  await until(() => chat.pending, 'the plan-mode pending');
  assert.ok(chat.pending.id.startsWith('artifact:'));
  live.pending.get(chat.pending.id).resolve({ behavior: 'allow', answers: { q: 'Sí, publicar' } });
  assert.equal(decisionOf(await held), 'allow');
  assert.ok(live.artifactOk.has('tu-pm'));
  const ctx = (id) => ({ toolUseID: id, signal: new AbortController().signal });
  assert.equal((await pipeline.chatCanUseTool(task, chat, live, 'Artifact', input, ctx('tu-pm'))).behavior, 'allow');
  assert.equal((await pipeline.chatCanUseTool(task, chat, live, 'Artifact', input, ctx('other'))).behavior, 'deny');
});

