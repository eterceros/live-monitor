// The `canvases` setting (on by default, a project may turn it off) and the
// warning a task keeps when a session could not open a canvas.
import './isolate.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.HFSMON_NO_AUTOSTART = '1';

const { settings } = await import('../src/settings.js');
const { store } = await import('../src/store.js');
const { claudeHooks, dispatch, runClaude } = await import('../src/claude.js');
const { CANVAS_RULE } = await import('../src/parallel.js');
let pipeline;
before(async () => { pipeline = await import('../src/pipeline.js'); });

let n = 890000;
const born = () => {
  n += 1;
  return store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
};
const LIST = 'mcp__claude-artifacts__list_artifacts';
const READ = 'mcp__claude-artifacts__read_artifact';
const gate = async (task, phase, tool_name, tool_input = {}, extra = {}) => {
  const out = await pipeline.ghGateHooks(task, phase).PreToolUse[1].hooks[0](
    { hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 'u1', ...extra }, undefined, { signal: new AbortController().signal },
  );
  return out?.hookSpecificOutput?.permissionDecision ?? 'allow';
};

test('canvases: on out of the box, the project overrides the board, null follows it again', () => {
  assert.equal(settings.canvases, true);
  assert.equal(settings.snapshot().canvases, true);
  assert.equal(settings.canvasesFor('whatever'), true);
  settings.updateProject('proj-a', { canvases: false });
  assert.deepEqual([settings.canvasesFor('proj-a'), settings.canvasesFor('proj-b')], [false, true]);
  settings.updateProject('proj-a', { canvases: null });
  assert.equal(settings.canvasesFor('proj-a'), true);
  settings.update({ canvases: false });
  settings.updateProject('proj-a', { canvases: true });
  assert.deepEqual([settings.canvasesFor('proj-a'), settings.canvasesFor('proj-b')], [true, false]);
  settings.updateProject('proj-a', { canvases: null });
  settings.update({ canvases: true });
});

test('a new task lists, reads and publishes in every phase, from a subagent too, and nothing is warned', async () => {
  const task = born();
  for (const phase of ['triage', 'plan', 'fix', 'qa', 'cr', 'chat']) {
    assert.equal(pipeline.tunedSession(task, 'fix', { stage: phase, record: false }).design, true, phase);
    for (const extra of [{}, { agent_id: 's1' }]) {
      for (const tool of [LIST, READ, 'mcp__claude-artifacts__publish_files']) {
        assert.equal(await gate(task, phase, tool, {}, extra), 'allow', `${phase} ${tool}`);
      }
    }
  }
  assert.equal(task.canvasWarning, null);
});

test('a project that opted out: a read is denied and the card says so; a write only is denied', async () => {
  const task = born();
  settings.updateProject('hfs', { canvases: false });
  try {
    assert.equal(await gate(task, 'fix', 'mcp__claude-artifacts__publish_files'), 'deny');
    assert.equal(task.canvasWarning, null);
    assert.equal(await gate(task, 'fix', READ), 'deny');
    assert.equal(task.canvasWarning.stage, 'fix');
    assert.equal(task.canvasWarning.tool, READ);
    assert.match(task.canvasWarning.reason, /apagados en los ajustes de este proyecto/);
    assert.ok(Date.parse(task.canvasWarning.at));
    // The same denial, back as a failed call, does not write over it.
    const before = task.canvasWarning;
    const log = pipeline.claudeLoggerOf(task, 'fix');
    log({ kind: 'tool', id: 'c1', name: READ, input: '', args: {} });
    log({ kind: 'tool_end', id: 'c1', ok: false, output: `Error: ${before.reason}` });
    assert.equal(task.canvasWarning, before);
    // Off on purpose: a session without the tools is not news.
    const other = born();
    pipeline.claudeLoggerOf(other, 'fix')({ kind: 'init', model: 'm', canvasTools: false });
    assert.equal(other.canvasWarning, null);
  } finally {
    settings.updateProject('hfs', { canvases: null });
  }
});

test('a gate that breaks leaves the warning too', async () => {
  const task = born();
  const input = {};
  Object.defineProperty(input, 'action', { get() { throw new Error('boom'); } });
  assert.equal(await gate(task, 'fix', 'Artifact', input), 'deny');
  assert.match(task.canvasWarning.reason, /compuerta/);
});

test('a read that fails is warned; the same tool reading fine later clears it; a failed write is not', () => {
  const task = born();
  const log = pipeline.claudeLoggerOf(task, 'plan');
  const run = (id, name, ok, output = '') => {
    log({ kind: 'tool', id, name, input: '', args: {} });
    log({ kind: 'tool_end', id, ok, output });
  };
  run('a', 'mcp__claude-artifacts__publish_files', false, 'bad file');
  run('b', 'Read', false, 'no such file');
  assert.equal(task.canvasWarning, null);
  run('c', READ, false, 'not\n found');
  assert.deepEqual({ ...task.canvasWarning, at: null }, { stage: 'plan', tool: READ, reason: 'not found', at: null });
  run('d', LIST, true);
  assert.ok(task.canvasWarning, 'listing is not opening it');
  run('e', READ, true);
  assert.equal(task.canvasWarning, null);
});

test('CANVAS_UNAVAILABLE in a session or a subagent reaches the card; the prompt\'s example does not', () => {
  const task = born();
  const log = pipeline.claudeLoggerOf(task, 'fix');
  log({ kind: 'text', text: CANVAS_RULE });
  log({ kind: 'text', text: `CANVAS_UNAVAILABLE: ${CANVAS_RULE.match(/CANVAS_UNAVAILABLE: (\{.*?\})/)[1]}` });
  log({ kind: 'text', text: 'CANVAS_UNAVAILABLE: not json' });
  assert.equal(task.canvasWarning, null);
  log({ kind: 'text', parentId: 'sub', text: 'Done.\nCANVAS_UNAVAILABLE: {"why":"the login canvas is private"}' });
  assert.deepEqual({ ...task.canvasWarning, at: null }, { stage: 'fix', tool: null, reason: 'the login canvas is private', at: null });
});

test('in a chat the line sets the warning and is not shown', () => {
  const task = born();
  const chat = { id: 'c1', title: 't', messages: [], pending: null };
  task.chats = [chat];
  const live = { activity: null, ownTurn: true };
  pipeline.onChatEventOf(task, chat, live, { kind: 'text', text: 'I went on without it.\nCANVAS_UNAVAILABLE: {"why":"no access"}' });
  assert.equal(task.canvasWarning.reason, 'no access');
  assert.equal(chat.messages.at(-1).text, 'I went on without it.');
});

test('init: whether the canvas tools are there, and silence when it cannot be told', () => {
  const seen = (frame, ctx = {}) => {
    let got;
    dispatch({ type: 'system', subtype: 'init', session_id: 's', model: 'm', ...frame }, { toolCounts: {}, onEvent: (ev) => { if (ev.kind === 'init') got = ev.canvasTools; }, ...ctx });
    return got;
  };
  assert.equal(seen({ tools: ['Bash', LIST] }), true);
  assert.equal(seen({ tools: ['Bash', 'Artifact'] }), true);
  assert.equal(seen({ tools: ['Bash'] }), false);
  assert.equal(seen({}), null);
  assert.equal(seen({ tools: ['Read'] }, { canvases: false }), null, 'a session that was not meant to have them');
  assert.equal(seen({ tools: ['Bash'], mcp_servers: [{ name: 'claude-artifacts', status: 'pending' }] }), null, 'still connecting');
  const task = born();
  pipeline.claudeLoggerOf(task, 'qa')({ kind: 'init', model: 'm', canvasTools: false });
  assert.match(task.canvasWarning.reason, /without the design canvas tools/);
});

test('a new run and a new cycle start without the last one\'s warning', async () => {
  const task = born();
  const stale = { stage: 'fix', tool: null, reason: 'x', at: 'y' };
  task.canvasWarning = stale;
  const previous = pipeline.pipelineHooks.run;
  let atStart;
  let ran;
  const started = new Promise((r) => { ran = r; });
  pipeline.pipelineHooks.run = async (t) => { atStart = t.canvasWarning; ran(); };
  try {
    pipeline.startPipelineOf(task, 'assigned');
    await started;
  } finally {
    pipeline.pipelineHooks.run = previous;
  }
  assert.equal(atStart, null);
  task.canvasWarning = stale;
  pipeline.beginNewCycle(task, 'reopened');
  assert.equal(task.canvasWarning, null);
});

test('the line never travels in the answer a phase hands over', async () => {
  const previous = claudeHooks.query;
  const text = 'The body of the PR.\nCANVAS_UNAVAILABLE: {"why":"private"}';
  claudeHooks.query = () => (async function* frames() {
    yield { type: 'system', subtype: 'init', session_id: 's1', model: 'm' };
    yield { type: 'result', subtype: 'success', is_error: false, result: text, session_id: 's1', num_turns: 1, usage: {} };
  }());
  try {
    const result = await runClaude({ machine: { name: 'local', kind: 'local' }, cwd: process.cwd(), prompt: 'x', model: 'm', design: true });
    assert.equal(result.resultText, 'The body of the PR.');
  } finally {
    claudeHooks.query = previous;
  }
});
