import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ARTIFACT_TOOLS, READ_ACTIONS, WRITE_ACTIONS, CONNECTOR_READS, CONNECTOR_WRITES, DOCS_READS, DOCS_WRITES, ARTIFACT_MATCHER,
  CONFIRM_LABEL, artifactVerdict, artifactQuestion, isArtifactTool, isCanvasRead, writeTarget,
} from '../src/artifactgate.js';
import { createLockBook, canvasKey, FRESH_MS } from '../src/canvaslock.js';
import { normalizeQuestions } from '../src/questions.js';

const mcp = (name) => `mcp__claude-artifacts__${name}`;
const docs = (name) => `mcp__claude_ai_Claude_Docs__${name}`;
const v = (tool, input = {}, extra = {}) => artifactVerdict({ tool, input, ...extra });

test('the tool list and the read list are what the board gates', () => {
  assert.deepEqual(ARTIFACT_TOOLS, ['Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck']);
  assert.deepEqual(READ_ACTIONS, ['list', 'read', 'quickstart', 'get', 'query', 'verify', 'preview']);
});

test('reads, creating and publishing pass without asking, for a subagent too', () => {
  for (const subagent of [false, true]) {
    for (const action of READ_ACTIONS) assert.equal(v('Artifact', { action }, { subagent }).decision, 'allow', action);
    for (const action of WRITE_ACTIONS) assert.equal(v('Artifact', { action }, { subagent }).auto, true, action);
    assert.equal(v('Artifact', {}, { subagent }).auto, true, 'no action publishes');
    for (const name of CONNECTOR_READS) assert.equal(v(mcp(name), {}, { subagent }).decision, 'allow', name);
    for (const name of CONNECTOR_WRITES) assert.equal(v(mcp(name), {}, { subagent }).auto, true, `${name} with nothing existing`);
    for (const name of DOCS_WRITES) assert.equal(v(docs(name), name === 'batch' ? { batch: [{ verb: 'create' }] } : {}, { subagent }).auto, true, name);
    for (const name of DOCS_READS) assert.equal(v(docs(name), {}, { subagent }).decision, 'allow', name);
  }
  assert.equal(CONNECTOR_READS.some((n) => CONNECTOR_WRITES.includes(n)), false);
});

test('changing an existing artifact needs it read first; unlocked it then passes', () => {
  const input = { slug: 's', content: '<p>x</p>' };
  const unread = v(mcp('publish_version'), input);
  assert.equal(unread.decision, 'deny');
  assert.match(unread.reason, /get_artifact/);
  assert.equal(v(mcp('publish_version'), input, { lock: 'open' }).auto, true);
  assert.equal(v(mcp('db_write'), { slug: 's', ops: [{ op: 'set', path: 'a/b', ifVersion: 2, data: { x: 1 } }] }, { lock: 'open', subagent: true }).auto, true, 'replacing is free');
});

test('a locked artifact asks before any change, and a subagent is denied', () => {
  for (const name of ['publish_version', 'publish_files', 'edit_version', 'db_write', 'db_write_files', 'db_str_replace', 'upload_asset', 'copy_file', 'declare_capabilities']) {
    const asked = v(mcp(name), { slug: 's' }, { lock: 'locked' });
    assert.equal(asked.decision, 'ask', name);
    assert.equal(asked.locked, true, name);
    assert.equal(v(mcp(name), { slug: 's' }, { lock: 'locked', subagent: true }).decision, 'deny', name);
  }
  assert.equal(v(mcp('get_artifact'), { slug: 's' }, { lock: 'locked' }).decision, 'allow', 'reading it is free');
  assert.equal(v(mcp('pin_artifact'), { slug: 's' }, { lock: 'locked' }).auto, true, 'a pin changes no content');
  assert.equal(v('Artifact', { url: 'https://claude.ai/artifact/x' }, { lock: 'locked' }).decision, 'ask');
  assert.equal(v('Artifact', { url: 'https://claude.ai/artifact/x' }).decision, 'ask', 'a built-in write to an unread one asks');
});

test('which calls change an existing artifact', () => {
  assert.equal(writeTarget(mcp('publish_version'), { slug: 's' }), 's');
  assert.equal(writeTarget(mcp('publish_version'), {}), null, 'a new one');
  assert.equal(writeTarget(mcp('create_from_type'), { slug: 'type' }), null, 'the slug is the type\'s');
  assert.equal(writeTarget(mcp('get_artifact'), { slug: 's' }), null);
  assert.equal(writeTarget('Artifact', { action: 'read', url: 'u' }), null);
  assert.equal(writeTarget('Artifact', { url: 'u' }), 'u');
});

test('deleting or emptying asks, locked or not; a subagent is denied', () => {
  for (const [tool, input] of [
    [mcp('delete_artifact'), { slug: 's' }],
    [mcp('delete_asset'), { slug: 's' }],
    [mcp('db_write'), { slug: 's', ops: [{ op: 'delete', path: 'a/b' }] }],
    [mcp('db_write'), { slug: 's', ops: [{ op: 'set', path: 'a/b', ifVersion: 2, data: {} }] }],
    [mcp('db_write'), { slug: 's', ops: [{ op: 'update', path: 'a/b', data: { x: { __delete__: true } } }] }],
    [mcp('publish_files'), { slug: 's', files: [], remove: ['a.css'] }],
    [mcp('publish_files'), { slug: 's', files: [], mode: 'replace' }],
    [mcp('publish_version'), { slug: 's', content: '  ' }],
    ['ArtifactData', { action: 'batch', url: 'u', writes: [{ op: 'delete' }] }],
    ['ArtifactData', { action: 'delete', url: 'u' }],
    [docs('delete'), {}],
    [docs('batch'), { batch: [{ verb: 'delete' }] }],
  ]) {
    assert.equal(v(tool, input, { lock: 'open' }).decision, 'ask', `${tool} ${JSON.stringify(input)}`);
    assert.equal(v(tool, input, { lock: 'open', subagent: true }).decision, 'deny', `${tool} subagent`);
  }
});

test('Artifact delete is refused at once outside plan mode, and asks in plan mode', () => {
  assert.equal(v('Artifact', { action: 'delete' }).decision, 'deny');
  assert.equal(v('Artifact', { action: 'delete' }, { planMode: 'true' }).decision, 'deny', 'only the boolean true');
  assert.equal(v('Artifact', { action: 'delete' }, { planMode: true }).decision, 'ask');
  assert.match(v('Artifact', { action: 'delete' }).reason, /claude\.ai/);
});

test('fails closed: an unknown or oddly-typed action asks', () => {
  for (const action of ['frobnicate', 'LIST']) assert.equal(v('Artifact', { action }).decision, 'ask', action);
  assert.equal(v(mcp('something_new')).decision, 'ask');
  assert.equal(v(docs('something_new')).decision, 'ask');
  for (const bad of [{}, { batch: 'x' }, { batch: [{}] }]) assert.equal(v(docs('batch'), bad).decision, 'ask', JSON.stringify(bad));
});

test('the hook matcher is anchored and matches exactly the gated names', () => {
  const re = new RegExp(ARTIFACT_MATCHER);
  for (const t of [...ARTIFACT_TOOLS, mcp('publish_files'), mcp('foo-bar'), docs('batch')]) assert.ok(re.test(t), t);
  assert.equal(/^[a-zA-Z0-9_|, -]+$/.test(ARTIFACT_MATCHER), false, 'read by the CLI as a regex');
  for (const t of ['Bash', 'ArtifactX', 'mcp__other__publish_files', `x${mcp('read_file')}`]) assert.equal(re.test(t), false, t);
  assert.equal(isArtifactTool('mcp__claude_artifacts__publish_files'), true);
  assert.equal(v('Bash', { command: 'ls' }).decision, 'allow');
});

test('isCanvasRead: opening or listing a canvas; never a write nor Claude Docs', () => {
  assert.equal(isCanvasRead('Artifact', { action: 'read' }), true);
  assert.equal(isCanvasRead(mcp('read_artifact'), {}), true);
  assert.equal(isCanvasRead('Artifact', {}), false);
  assert.equal(isCanvasRead(mcp('publish_files'), {}), false);
  assert.equal(isCanvasRead(docs('read'), {}), false);
});

const UUID = '9bc9a1c3-2317-4824-9fc4-ab79d9130342';
const URL_ = 'https://claude.ai/artifact/LEmLzFdYxGjgvTHXAGGKwP';
const report = (title) => [{ type: 'text', text: JSON.stringify({ slug: UUID, title, url: URL_ }) }];

test('one artifact answers to its UUID, its link and the id in the link', () => {
  assert.equal(canvasKey(URL_), 'LEmLzFdYxGjgvTHXAGGKwP');
  assert.equal(canvasKey(UUID.toUpperCase()), UUID);
  const book = createLockBook();
  book.observe(mcp('get_artifact'), report('\u{1F512} Login'));
  for (const name of [UUID, URL_, 'LEmLzFdYxGjgvTHXAGGKwP']) assert.equal(book.state(name), 'locked', name);
  assert.equal(book.state('other'), 'unread');
});

test('the book reads publish results and listings, and forgets an old "open"', () => {
  let at = 0;
  const book = createLockBook({ now: () => at });
  book.observe(mcp('publish_files'), [{ type: 'text', text: `${JSON.stringify({ slug: UUID, title: 'a } "b', url: URL_ })}When you tell the user...` }]);
  assert.equal(book.state(UUID), 'open');
  at = FRESH_MS + 1;
  assert.equal(book.state(UUID), 'unread');
  book.observe(mcp('list_artifacts'), [{ type: 'text', text: '<notice/>' }, { type: 'text', text: JSON.stringify({ artifacts: [{ slug: UUID, title: '\u{1F512} x' }] }) }]);
  at *= 10;
  assert.equal(book.state(UUID), 'locked', 'a lock is never aged away');
});

test('the content of an artifact cannot unlock it', () => {
  const book = createLockBook();
  book.observe(mcp('get_artifact'), report('\u{1F512} x'));
  book.observe(mcp('read_file'), report('x'));
  book.observe(mcp('read_artifact'), [...report('\u{1F512} x'), ...report('x')]);
  assert.equal(book.state(UUID), 'locked');
});

test('the question has two options and passes normalizeQuestions', () => {
  const q = artifactQuestion('Artifact', { action: 'publish', title: 'Dashboard' });
  const norm = normalizeQuestions(q);
  assert.equal(norm.ok, true, norm.problem);
  const [only] = norm.questions;
  assert.deepEqual(only.options.map((o) => o.label), [CONFIRM_LABEL, 'No']);
  assert.ok(only.header.length <= 12);
  assert.match(only.question, /Artifact publish/);
  assert.match(only.question, /Dashboard/);
});

test('the question names the omitted action as publish and clips long titles', () => {
  const q = artifactQuestion('Artifact', { title: 'x'.repeat(500) });
  assert.match(q.questions[0].question, /Artifact publish/);
  assert.ok(q.questions[0].question.length < 250);
  assert.equal(normalizeQuestions(artifactQuestion('ArtifactData', undefined)).ok, true);
});

test('the question names the canvas by title or url, and a bare file by its name, never by a long path', () => {
  const file = String.raw`C:\Users\you\AppData\Local\Temp\claude\scratchpad\p56\project\canvas.json`;
  const update = artifactQuestion('Artifact', { url: 'https://claude.ai/artifact/abc', file_path: file });
  assert.match(update.questions[0].question, /https:\/\/claude\.ai\/artifact\/abc/);
  assert.doesNotMatch(update.questions[0].question, /AppData/);
  const fresh = artifactQuestion('Artifact', { file_path: file });
  assert.match(fresh.questions[0].question, /«canvas\.json»/);
  assert.doesNotMatch(fresh.questions[0].question, /AppData/);
  assert.match(artifactQuestion('Artifact', { title: 'T', url: 'https://claude.ai/artifact/abc' }).questions[0].question, /«T»/);
});

test('the question says when the artifact is locked', () => {
  assert.match(artifactQuestion(mcp('publish_files'), { slug: 's' }, { locked: true }).questions[0].question, /locked with/);
  assert.match(artifactQuestion(docs('delete'), { ref: { object: 'file', id: 'f-1' } }).questions[0].question, /«file f-1»/);
});
