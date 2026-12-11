// «Apply clear points without asking»: only points that say they are clear, from
// a trusted reviewer and a request read as safe, reach the fix without a click.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/store.js';
import { settings } from '../src/settings.js';
import * as pipeline from '../src/pipeline.js';
import { DEFAULT_PROJECT_ID } from '../src/keys.js';
import { config } from '../src/config.js';
import { tuningFor, mostCapable } from '../src/tuning.js';
import { recordCapabilities } from '../src/capabilities.js';
import * as decide from '../src/decide.js';

delete process.env.HFSMON_NO_AUTOSTART;

const prompts = [];
let proposal = [];
let trusted = true;
let blocked = null;
let outcome = null;
let evidence = null;
decide.decideHooks.hasWorktree = async () => true;
decide.decideHooks.diff = async () => 'diff --git a/a.js b/a.js\n+foo';
decide.decideHooks.query = async (o) => {
  prompts.push(o);
  if (o.prompt.includes('<proposal>')) return { resultText: `<proposal>${JSON.stringify({ points: proposal })}</proposal>` };
  return { resultText: '<answer>Kept.</answer>' };
};
pipeline.reviewTrustHooks.trusted = async () => trusted;

const fixes = [];
pipeline.pipelineHooks.runChangeRequest = async (task, cr) => {
  const auto = cr.auto?.status === 'running';
  fixes.push({ issue: task.issue, auto, brief: pipeline.changeRequestSection(cr) });
  if (outcome) throw new Error(outcome);
  cr.status = 'fixed';
  store.setState(task, 'waiting_approval');
  if (auto && evidence) cr.auto = { ...cr.auto, evidence };
  if (auto) pipeline.pipelineHooks.endAuto(task, cr, blocked);
};
const fixesOf = (task) => fixes.filter((f) => f.issue === task.issue);
const idle = async (task) => { while (pipeline.isRunning(task.issue)) await new Promise((r) => { setTimeout(r, 5); }); };

const savedE2e = config.e2e;
config.e2e = { ...(config.e2e ?? {}), testCommand: 'npm test' };
settings.update({ autoStart: true, applyClearPoints: true });
test.after(() => { config.e2e = savedE2e; settings.update({ applyClearPoints: false }); });

const clear = (summary, extra = {}) => ({
  summary, suggestion: 'do', reason: 'because', quote: summary, comment: null,
  verified: true, cause: 'pr', size: 'small', scope: 'in', kind: 'code', ...extra,
});
const BODY = 'alpha rename. bravo question. charlie rewrite.';

let n = 9100;
async function reviewed(points, { risk = { level: 'safe', reasons: [] }, outsider = false } = {}) {
  proposal = points;
  n += 1;
  const task = store.addTask({ number: n, title: `Task ${n}`, labels: [], url: `https://x/${n}`, closed: false }, DEFAULT_PROJECT_ID);
  Object.assign(task, { state: 'waiting_approval', classified: true, branch: `fix/${n}`, prNumber: n + 1000, worktreePath: '/nonexistent/hfsmon-test/wt' });
  const cr = pipeline.registerChangeRequest(task, {
    reviewId: n, author: 'friend', url: 'u', body: BODY, needsPerson: true, outsider, risk, threadIds: [], comments: [], submittedAt: '2030-01-01',
  }, 'head');
  pipeline.pipelineHooks.review(task);
  await decide.sessionsSettled();
  await idle(task);
  return { task, cr };
}
const said = (task) => (task.chats[0]?.messages ?? []).filter((m) => m.board);

test('off by default: a clear point is asked', async () => {
  settings.update({ applyClearPoints: false });
  try {
    const { task, cr } = await reviewed([clear('alpha rename')]);
    assert.equal(fixesOf(task).length, 0);
    assert.equal(cr.auto, undefined);
    assert.deepEqual(said(task).map((m) => m.board.kind), ['prRequest']);
  } finally {
    settings.update({ applyClearPoints: true });
  }
});

test('the clear points are applied and the rest wait; a later decision does not redo them', async () => {
  const { task, cr } = await reviewed([clear('alpha rename'), clear('bravo question', { suggestion: 'reply' }), clear('charlie rewrite', { size: 'large' })]);
  const [fix] = fixesOf(task);
  assert.equal(fix.auto, true);
  assert.match(fix.brief, /alpha rename/);
  assert.doesNotMatch(fix.brief, /bravo|charlie/);
  assert.equal(cr.status, 'pending');
  assert.equal(task.activeChangeRequest, null);
  assert.deepEqual(decide.askedPoints(cr).map((p) => p.id), ['p2', 'p3']);
  assert.equal(cr.followups, undefined, 'no reply is drafted unasked');
  const [message] = said(task);
  assert.deepEqual([message.board.kind, message.board.ok, message.board.waiting], ['prAutoApplied', true, 2]);
  assert.deepEqual(message.board.done, ['alpha rename']);
  await decide.decide(task.issue, cr.reviewId, { p2: 'ignore', p3: 'do' });
  await idle(task);
  const second = fixesOf(task)[1];
  assert.equal(second.auto, false);
  assert.match(second.brief, /charlie/);
  assert.doesNotMatch(second.brief, /alpha/);
});

test('the chat keeps the evidence of what was done unasked, and says what GitHub did and did not get', async () => {
  evidence = {
    commits: [{ sha: 'abcdef0123456789', subject: 'fix(orders): reject non-number amount' }],
    files: [{ path: 'orders.js', added: 3, removed: 1 }, { path: 'orders.test.js', added: 8, removed: 0 }],
    filesTotal: 3,
    command: 'npm test',
  };
  try {
    const { task } = await reviewed([clear('alpha rename')]);
    const [message] = said(task);
    assert.deepEqual(message.board.evidence, evidence);
    assert.equal(message.board.branch, task.branch);
    for (const part of [/abcdef0 fix\(orders\)/, /orders\.js \(\+3 -1\)/, /and 1 more/, /whole of it, passed: npm test/, /only the push to branch/, /No reply, merge or issue was published/]) {
      assert.match(message.text, part);
    }
  } finally { evidence = null; }
});

test('a failed run keeps the end of what stopped it and says nothing reached GitHub', async () => {
  outcome = 'verification failed: npm test\nthe end of its output\nAssertionError: expected 1';
  try {
    const { task } = await reviewed([clear('alpha rename')]);
    const [message] = said(task);
    assert.equal(message.board.ok, false);
    assert.equal(message.board.why, 'verification failed: npm test');
    assert.match(message.board.detail, /AssertionError: expected 1/);
    assert.equal(message.board.evidence, null);
    assert.match(message.text, /nothing was pushed or published/);
  } finally { outcome = null; }
});

test('a missing or doubtful field asks', async () => {
  const bad = [
    { verified: undefined }, { verified: 'true' }, { cause: undefined }, { cause: 'preexisting' }, { cause: 'unknown' },
    { size: undefined }, { scope: 'out' }, { kind: 'decision' }, { kind: undefined }, { quote: 'not in the request' }, { quote: '' },
  ];
  for (const extra of bad) {
    const { task, cr } = await reviewed([clear('alpha rename', extra)]);
    assert.equal(fixesOf(task).length, 0, JSON.stringify(extra));
    assert.equal(cr.auto, undefined);
  }
});

test('an untrusted or unchecked reviewer, a risk, no verify command or no diff asks', async () => {
  const asks = async (opts = {}) => {
    const { task, cr } = await reviewed([clear('alpha rename')], opts);
    assert.equal(fixesOf(task).length, 0);
    assert.equal(cr.auto, undefined);
  };
  for (const value of [false, null]) { trusted = value; await asks(); }
  trusted = true;
  await asks({ risk: { level: 'suspect', reasons: [] } });
  await asks({ risk: null });
  await asks({ outsider: true });
  config.e2e = null;
  await asks();
  config.e2e = { testCommand: 'npm test' };
  const diff = decide.decideHooks.diff;
  decide.decideHooks.diff = async () => null;
  await asks();
  decide.decideHooks.diff = diff;
});

test('a run that fails or may not start leaves everything to the person', async () => {
  for (const how of ['tests failed', 'blocked']) {
    outcome = how === 'blocked' ? null : how;
    blocked = how === 'blocked' ? 'the worktree and the PR branch differ' : null;
    const { task, cr } = await reviewed([clear('alpha rename')]);
    assert.equal(cr.auto.status, 'failed');
    assert.equal(cr.status, 'pending');
    assert.equal(cr.decisions, undefined);
    assert.equal(task.state, 'waiting_approval');
    assert.equal(task.activeChangeRequest, null);
    assert.equal(decide.askedPoints(cr).length, 1);
    assert.equal(said(task)[0].board.ok, false);
    assert.equal(said(task)[0].board.why, how === 'blocked' ? blocked : how);
    assert.ok(said(task)[0].text.includes(`Reason: ${said(task)[0].board.why}`));
    pipeline.pipelineHooks.review(task);
    assert.equal(fixesOf(task).length, 1, 'not tried twice');
  }
  outcome = null;
  blocked = null;
});

test('git push is refused to the sessions while unasked changes are made', async () => {
  const task = { changeRequests: [{ auto: { status: 'running' } }] };
  const run = (phase) => pipeline.ghGateHooks(task, phase).PreToolUse[0].hooks[0]({ tool_name: 'Bash', tool_input: { command: 'git -C . push origin x' } });
  assert.equal((await run('fix')).hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(await run('chat'), {});
});

test('the proposal runs on the most capable model the account has', async () => {
  const available = [{ id: 'fable' }, { id: 'opus' }, { id: 'sonnet' }];
  assert.equal(tuningFor('decide', { claude: { available } }).model, 'fable');
  assert.equal(tuningFor('decide', { claude: { available, decideModel: 'sonnet' } }).model, 'sonnet');
  recordCapabilities({ models: [{ value: 'opus', resolvedModel: 'claude-opus-5' }, { value: 'sonnet', resolvedModel: 'claude-sonnet-5' }], init: {}, at: 1 });
  try {
    assert.deepEqual(mostCapable(available), ['opus', 'sonnet']);
  } finally {
    recordCapabilities(null);
  }
  const { task } = await reviewed([clear('alpha rename', { kind: 'decision' })]);
  assert.ok(task);
  assert.equal(prompts.at(-1).model, tuningFor('decide').model);
});
