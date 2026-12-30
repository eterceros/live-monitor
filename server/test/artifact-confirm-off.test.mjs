// «Confirmar Claude Design» (`artifactConfirm`) as the board ships it: off.
// A known write runs without a question, in a chat, in plan mode, in a work
// phase and in a subagent of any of them. What stays as it was: reads pass, a
// project with its canvases off is denied, delete asks (plan mode) or is denied (elsewhere), an
// unknown action asks, and a project that turns the setting on asks again.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_DATA_DIR = tempDir('hfsmon-artifact-off-');
process.env.HFSMON_NO_AUTOSTART = '1';

let pipeline;
let store;
let settings;
let gate;
before(async () => {
  pipeline = await import('../src/pipeline.js');
  ({ store } = await import('../src/store.js'));
  ({ settings } = await import('../src/settings.js'));
  gate = await import('../src/artifactgate.js');
});

const keepAlive = setInterval(() => {}, 60_000);
after(() => clearInterval(keepAlive));

let n = 9700;
function freshTask(fields = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  task.worktreePath = tempDir(`hfsmon-artoff-wt-${n}-`);
  task.branch = `feat/${n}-x`;
  return Object.assign(task, fields);
}

const ENTRY = 1;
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
const chatOf = (task, id, planMode = false) => {
  const chat = { id, planMode, pending: null, messages: [], title: 't' };
  task.chats = [chat];
  const live = { pending: new Map(), opencodeCalls: [], artifactOk: new Set() };
  return { chat, live };
};

test('the setting is off by default, board-wide and per project', () => {
  assert.equal(settings.artifactConfirm, false);
  assert.equal(settings.artifactConfirmFor('hfs'), false);
  assert.equal(settings.artifactConfirmFor(undefined), false);
});

test('the verdict: only an explicit confirm:false lets a known write through', () => {
  const base = { tool: 'Artifact', design: true };
  assert.equal(gate.artifactVerdict({ ...base, input: { action: 'publish' } }).decision, 'ask', 'a caller that forgets the flag still asks');
  const off = (input, extra = {}) => gate.artifactVerdict({ ...base, input, confirm: false, ...extra });
  for (const action of gate.WRITE_ACTIONS) {
    const v = off({ action });
    assert.equal(v.decision, 'allow', action);
    assert.equal(v.auto, true, action);
  }
  assert.equal(off({}).decision, 'allow', 'no action = publish');
  assert.equal(off({ action: 'delete' }).decision, 'deny', 'delete outside plan mode');
  assert.equal(off({ action: 'delete' }, { planMode: true }).decision, 'ask', 'delete in plan mode asks');
  assert.equal(off({ action: 'delete_asset' }).decision, 'ask', 'an unknown action asks');
  assert.equal(off({ action: 'PUBLISH' }).decision, 'ask', 'compared exactly');
  assert.equal(off({ action: 'publish' }, { subagent: true }).auto, true, 'a subagent too');
  assert.equal(off({ action: 'delete_asset' }, { subagent: true }).decision, 'deny', 'but it cannot ask');
  assert.equal(off({ action: 'publish' }, { design: false }).decision, 'deny', 'not a design session');
  assert.equal(off({ action: 'list' }).auto, undefined, 'a read is not an auto-yes');
  assert.equal(gate.READ_ACTIONS.some((a) => gate.WRITE_ACTIONS.includes(a)), false);
  assert.equal(gate.WRITE_ACTIONS.includes('delete'), false);
});

test('in a chat a publish runs with no question and is logged', async () => {
  const task = freshTask();
  const { chat, live } = chatOf(task, 'c-off');
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  assert.equal(decisionOf(await call(hooks, { action: 'publish', file_path: 'x.html' }, { tool_use_id: 'tu-off' })), 'allow');
  assert.equal(chat.pending, null);
  assert.equal(live.pending.size, 0);
  assert.equal(live.artifactOk.has('tu-off'), false, 'recorded only in plan mode, its one reader');
  assert.ok(task.log.some((l) => /Confirmar Claude Design/.test(l.line ?? l.text ?? String(l))), 'the auto-yes leaves a trace');
});

test('in plan mode the hook\'s auto-yes lets chatCanUseTool through; delete still asks', async () => {
  const task = freshTask();
  const { chat, live } = chatOf(task, 'c-off-pm', true);
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  const ctx = (id) => ({ toolUseID: id, signal: new AbortController().signal });
  assert.equal(decisionOf(await call(hooks, { action: 'publish' }, { tool_use_id: 'pm-1' })), 'allow');
  assert.equal((await pipeline.chatCanUseTool(task, chat, live, 'Artifact', { action: 'publish' }, ctx('pm-1'))).behavior, 'allow');
  assert.equal((await pipeline.chatCanUseTool(task, chat, live, 'Artifact', { action: 'publish' }, ctx('pm-other'))).behavior, 'deny', 'only the call the hook saw');

  const held = call(hooks, { action: 'delete', url: 'https://claude.ai/artifact/x' }, { tool_use_id: 'pm-del' });
  await until(() => chat.pending, 'the delete question');
  live.pending.get(chat.pending.id).resolve({ behavior: 'allow', answers: { q: 'No' } });
  assert.equal(decisionOf(await held), 'deny');
});

test('a work phase and its subagents publish with nothing parked; with the canvases off, neither', async () => {
  const task = freshTask();
  const hooks = pipeline.ghGateHooks(task, 'fix');
  assert.equal(decisionOf(await call(hooks, { action: 'publish' })), 'allow');
  assert.equal(decisionOf(await call(hooks, { action: 'publish' }, { agent_id: 'sub-1' })), 'allow');
  assert.equal(decisionOf(await call(hooks, { action: 'delete' }, { agent_id: 'sub-1' })), 'deny');
  assert.ok(!task.pending, 'nothing parked on the task');
  settings.updateProject('hfs', { canvases: false });
  try {
    assert.equal(decisionOf(await call(hooks, { action: 'publish' })), 'deny', 'read at each call');
    assert.equal(decisionOf(await call(hooks, { action: 'publish' }, { agent_id: 'sub-1' })), 'deny');
  } finally {
    settings.updateProject('hfs', { canvases: null });
  }
});

test('a project that turns the setting on asks again, read at each call', async () => {
  const task = freshTask();
  const { chat, live } = chatOf(task, 'c-on');
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  settings.updateProject('hfs', { artifactConfirm: true });
  try {
    const held = call(hooks, { action: 'publish' });
    await until(() => chat.pending, 'the question');
    live.pending.get(chat.pending.id).resolve({ behavior: 'allow', answers: { q: 'No' } });
    assert.equal(decisionOf(await held), 'deny');
  } finally {
    settings.updateProject('hfs', { artifactConfirm: null });
  }
  assert.equal(decisionOf(await call(hooks, { action: 'publish' })), 'allow', 'back to the board value');
});

test('a project can drop the question while the board keeps it', async () => {
  const task = freshTask();
  const { chat, live } = chatOf(task, 'c-proj-off');
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  settings.update({ artifactConfirm: true });
  settings.updateProject('hfs', { artifactConfirm: false });
  try {
    assert.equal(decisionOf(await call(hooks, { action: 'publish' })), 'allow');
    assert.equal(chat.pending, null);
  } finally {
    settings.updateProject('hfs', { artifactConfirm: null });
    settings.update({ artifactConfirm: false });
  }
});

test('a setting lookup that throws fails closed: the publish asks', async () => {
  const task = freshTask();
  const { chat, live } = chatOf(task, 'c-throw');
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  const real = settings.artifactConfirmFor;
  settings.artifactConfirmFor = () => { throw new Error('boom'); };
  try {
    const held = call(hooks, { action: 'publish' });
    await until(() => chat.pending, 'the question');
    live.pending.get(chat.pending.id).resolve({ behavior: 'allow', answers: { q: 'No' } });
    assert.equal(decisionOf(await held), 'deny');
  } finally {
    settings.artifactConfirmFor = real;
  }
});

// The Claude Design connector (an MCP server): one tool per action, same gate.
const mcp = (name) => `mcp__claude-artifacts__${name}`;
const callTool = (hooks, tool_name, tool_input = {}, extra = {}) => hooks.PreToolUse[ENTRY].hooks[0](
  { hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: `u${Math.random().toString(36).slice(2)}`, ...extra },
  undefined,
  { signal: new AbortController().signal },
);

test('the connector\'s tools go through the same verdict', () => {
  const v = (name, extra = {}) => gate.artifactVerdict({ tool: mcp(name), input: {}, design: true, confirm: false, ...extra });
  assert.equal(gate.isArtifactTool(mcp('publish_files')), true);
  assert.equal(gate.isArtifactTool('mcp__claude_artifacts__publish_files'), true);
  assert.equal(gate.isArtifactTool('mcp__other__publish_files'), false);
  for (const n of gate.CONNECTOR_READS) assert.equal(v(n).decision, 'allow', n);
  for (const n of gate.CONNECTOR_WRITES) {
    assert.equal(v(n).auto, true, `${n} off`);
    assert.equal(v(n, { confirm: true }).decision, 'ask', `${n} on`);
    assert.equal(v(n, { subagent: true }).auto, true, `${n} subagent`);
    assert.equal(v(n, { subagent: true, confirm: true }).decision, 'deny', `${n} subagent, on`);
  }
  assert.equal(v('delete_artifact', { subagent: true }).decision, 'deny');
  for (const n of ['delete_artifact', 'delete_asset', 'something_new']) assert.equal(v(n).decision, 'ask', `${n} asks`);
  assert.equal(v('read_artifact', { design: false }).decision, 'deny', 'not a design session');
  assert.equal(gate.CONNECTOR_READS.some((n) => gate.CONNECTOR_WRITES.includes(n)), false);
  const q = gate.artifactQuestion(mcp('delete_artifact'), { slug: 's', artifact_title: 'Mi lienzo' });
  assert.match(q.questions[0].question, /Claude Design delete_artifact \(«Mi lienzo»\)/);
});

test('the hook matcher is anchored and matches exactly the gated names', () => {
  const re = new RegExp(gate.ARTIFACT_MATCHER);
  for (const t of ['Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck', mcp('publish_files'), mcp('delete_artifact'), mcp('foo-bar')]) assert.ok(re.test(t), t);
  // A plain name list would be compared name by name, not as this pattern (CLI rule).
  assert.equal(/^[a-zA-Z0-9_|, -]+$/.test(gate.ARTIFACT_MATCHER), false, 'read by the CLI as a regex');
  // Every name the matcher sends to the hook is one the gate judges.
  for (const t of ['ArtifactCheck', mcp('foo-bar')]) assert.equal(gate.isArtifactTool(t), true, t);
  assert.equal(gate.artifactVerdict({ tool: mcp('foo-bar'), input: {}, design: true, confirm: false }).decision, 'ask', 'an unknown name asks');
  assert.equal(gate.artifactVerdict({ tool: 'ArtifactCheck', input: { action: 'verify' }, design: true }).decision, 'allow');
  assert.equal(gate.artifactVerdict({ tool: 'ArtifactCheck', input: { action: 'verify' }, design: false }).decision, 'deny');
  for (const t of ['Bash', 'readArtifact', 'ArtifactX', 'mcp__other__publish_files', `x${mcp('read_file')}`]) assert.equal(re.test(t), false, t);
});

test('in a chat the connector publishes without a question and its delete asks', async () => {
  const task = freshTask();
  const { chat, live } = chatOf(task, 'c-mcp');
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  assert.equal(decisionOf(await callTool(hooks, mcp('publish_files'), { title: 'x' })), 'allow');
  assert.equal(chat.pending, null);
  const held = callTool(hooks, mcp('delete_artifact'), { slug: 's', artifact_title: 'x' });
  await until(() => chat.pending, 'the delete question');
  live.pending.get(chat.pending.id).resolve({ behavior: 'allow', answers: { q: 'No' } });
  assert.equal(decisionOf(await held), 'deny');
  // A work phase reads and publishes through the connector with no manual step.
  const phase = pipeline.ghGateHooks(freshTask(), 'fix');
  assert.equal(decisionOf(await callTool(phase, mcp('list_artifacts'))), 'allow');
  assert.equal(decisionOf(await callTool(phase, mcp('publish_files'), {}, { agent_id: 's1' })), 'allow');
});

test('in plan mode the connector\'s auto-yes reaches chatCanUseTool', async () => {
  const task = freshTask();
  const { chat, live } = chatOf(task, 'c-mcp-pm', true);
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  const ctx = (id) => ({ toolUseID: id, signal: new AbortController().signal });
  assert.equal(decisionOf(await callTool(hooks, mcp('publish_version'), {}, { tool_use_id: 'mpm-1' })), 'allow');
  assert.equal((await pipeline.chatCanUseTool(task, chat, live, mcp('publish_version'), {}, ctx('mpm-1'))).behavior, 'allow');
  assert.equal((await pipeline.chatCanUseTool(task, chat, live, mcp('read_artifact'), {}, ctx('mpm-2'))).behavior, 'allow', 'a read');
  assert.equal((await pipeline.chatCanUseTool(task, chat, live, mcp('publish_version'), {}, ctx('mpm-3'))).behavior, 'deny', 'not seen by the hook');
});

// The Claude Docs connector: same rules, but not a design tool.
const docs = (name) => `mcp__claude_ai_Claude_Docs__${name}`;

test('Claude Docs: reads pass, writes follow the setting, delete asks, subagents never ask', () => {
  const v = (name, extra = {}, input = name === 'batch' ? { batch: [{ verb: 'create' }] } : {}) => gate.artifactVerdict({ tool: docs(name), input, design: true, confirm: false, ...extra });
  assert.equal(gate.isArtifactTool(docs('create')), true);
  for (const n of gate.DOCS_READS) assert.equal(v(n).decision, 'allow', n);
  for (const n of gate.DOCS_WRITES) {
    assert.equal(v(n).auto, true, `${n} off`);
    assert.equal(v(n, { confirm: true }).decision, 'ask', `${n} on`);
    assert.equal(v(n, { subagent: true }).auto, true, `${n} subagent`);
    assert.equal(v(n, { subagent: true, confirm: true }).decision, 'deny', `${n} subagent, on`);
  }
  for (const n of ['delete', 'something_new']) assert.equal(v(n).decision, 'ask', `${n} asks`);
  assert.equal(v('delete', { confirm: true }).decision, 'ask');
  // Not a design tool: a project with its canvases off keeps it.
  assert.equal(v('read', { design: false }).decision, 'allow');
  assert.equal(v('create', { design: false }).auto, true);
  assert.equal(v('delete', { design: false }).decision, 'ask');
  assert.equal(v('delete', { design: false, subagent: true }).decision, 'deny');
  assert.equal(gate.DOCS_READS.some((n) => gate.DOCS_WRITES.includes(n)), false);
  const q = gate.artifactQuestion(docs('delete'), { ref: { object: 'project', id: 'doc-1' } });
  assert.match(q.questions[0].question, /Claude Docs delete \(«project doc-1»\)/);
  assert.match(gate.artifactQuestion(docs('batch'), { container: { kind: 'project', create: { name: 'Mi doc' } } }).questions[0].question, /«Mi doc»/);
  assert.ok(new RegExp(gate.ARTIFACT_MATCHER).test(docs('batch')));
  assert.equal(new RegExp(gate.ARTIFACT_MATCHER).test('mcp__claude_ai_Other__create'), false);
});

test('Claude Docs in a chat: a write runs, a delete asks; in a work phase the delete parks on the task', async () => {
  const task = freshTask();
  const { chat, live } = chatOf(task, 'c-docs');
  const hooks = pipeline.ghGateHooks(task, 'chat', { chat, live });
  assert.equal(decisionOf(await callTool(hooks, docs('create'), { container: { kind: 'project' } })), 'allow');
  assert.equal(chat.pending, null);
  const held = callTool(hooks, docs('delete'), { ref: { object: 'project', id: 'd1' } });
  await until(() => chat.pending, 'the delete question');
  live.pending.get(chat.pending.id).resolve({ behavior: 'allow', answers: { q: 'No' } });
  assert.equal(decisionOf(await held), 'deny');
  // A work phase reads and writes documents.
  const plain = freshTask();
  assert.equal(decisionOf(await callTool(pipeline.ghGateHooks(plain, 'fix'), docs('read'))), 'allow');
  assert.equal(decisionOf(await callTool(pipeline.ghGateHooks(plain, 'fix'), docs('update'), {})), 'allow');
  assert.equal(decisionOf(await callTool(pipeline.ghGateHooks(plain, 'fix'), docs('update'), {}, { agent_id: 's1' })), 'allow', 'and its subagents');
});

test('Claude Docs batch: only create, update and read members are a plain write', () => {
  const v = (input, extra = {}) => gate.artifactVerdict({ tool: docs('batch'), input, design: true, confirm: false, ...extra });
  assert.equal(v({ batch: [{ verb: 'create' }, { verb: 'update' }, { verb: 'read' }] }).auto, true);
  assert.equal(v({ batch: [{ verb: 'create' }, { verb: 'delete', ref: { object: 'file', id: 'f' } }] }).decision, 'ask', 'a delete member asks');
  assert.equal(v({ batch: [{ verb: 'create' }, { verb: 'DELETE' }] }).decision, 'ask', 'compared exactly');
  assert.equal(v({ batch: [{ verb: 'create' }, {}] }).decision, 'ask', 'a member with no verb asks');
  for (const bad of [{}, { batch: 'x' }, { batch: null }, undefined]) assert.equal(v(bad).decision, 'ask', JSON.stringify(bad));
  assert.equal(v({ batch: [{ verb: 'delete' }] }, { design: false }).decision, 'ask');
  assert.equal(v({ batch: [{ verb: 'delete' }] }, { confirm: true }).decision, 'ask');
  assert.equal(v({ batch: [{ verb: 'delete' }] }, { subagent: true }).decision, 'deny');
  assert.equal(gate.DOCS_READS.includes('export'), true, 'export only returns a tab inline');
  assert.match(gate.artifactQuestion(docs('delete'), { ref: { object: 'file', id: 'f-1' } }).questions[0].question, /«file f-1»/);
});

test('Claude Docs: a delete parks on the task in an unattended phase, and plan mode follows the hook', async () => {
  const task = freshTask();
  const held = callTool(pipeline.ghGateHooks(task, 'fix'), docs('delete'), { ref: { object: 'project', id: 'd9' } });
  await until(() => task.pending, 'the question on the task');
  assert.ok(task.pending.id.startsWith('artifact:'));
  assert.match(JSON.stringify(task.pending.questions), /Claude Docs delete/);
  const [q] = task.pending.questions;
  pipeline.answerTaskPending(`hfs#${task.issue}`, { id: task.pending.id, answers: { [q.question]: 'No' } });
  assert.equal(decisionOf(await held), 'deny');

  const t2 = freshTask();
  const { chat, live } = chatOf(t2, 'c-docs-pm', true);
  const hooks = pipeline.ghGateHooks(t2, 'chat', { chat, live });
  const ctx = (id) => ({ toolUseID: id, signal: new AbortController().signal });
  assert.equal((await pipeline.chatCanUseTool(t2, chat, live, docs('read'), {}, ctx('d-r'))).behavior, 'allow', 'a read');
  assert.equal((await pipeline.chatCanUseTool(t2, chat, live, docs('create'), {}, ctx('d-w'))).behavior, 'deny', 'not seen by the hook');
  assert.equal(decisionOf(await callTool(hooks, docs('create'), {}, { tool_use_id: 'd-w' })), 'allow');
  assert.equal((await pipeline.chatCanUseTool(t2, chat, live, docs('create'), {}, ctx('d-w'))).behavior, 'allow', 'after the hook');
});
