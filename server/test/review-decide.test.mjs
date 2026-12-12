// «The board proposes and asks»: a review waits for a person, its points are
// proposed by a read-only session, and only what was accepted reaches the fix.
// The request is registered as the poll leaves it, so no `gh` runs on any
// platform; no model is reached.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/store.js';
import { settings } from '../src/settings.js';
import * as pipeline from '../src/pipeline.js';
import { DEFAULT_PROJECT_ID } from '../src/keys.js';
import * as decide from '../src/decide.js';
import { watchHooks, watchOnce, forgetWatched } from '../src/prwatch.js';
import { commentRequest } from '../src/prfeedback.js';

const prompts = [];
const posted = [];
let proposal = [];
decide.decideHooks.hasWorktree = async () => true;
decide.decideHooks.query = async (o) => {
  prompts.push(o);
  if (o.prompt.includes('<proposal>')) return { resultText: `<proposal>${JSON.stringify({ points: proposal })}</proposal>` };
  if (o.prompt.includes('<answer>')) return { resultText: '<answer>We keep the current name on purpose.</answer>' };
  return { resultText: JSON.stringify({ title: 'Add a retry', body: 'The reviewer asked for a retry.' }) };
};
decide.decideHooks.comment = async (pr, text) => { posted.push({ pr, text }); return 'https://x/c1'; };

const point = (summary, suggestion, extra = {}) => ({ summary, suggestion, reason: 'because', quote: summary, comment: null, ...extra });
const fixes = [];
pipeline.pipelineHooks.runChangeRequest = async (task, cr) => {
  fixes.push({ issue: task.issue, brief: pipeline.changeRequestSection(cr) });
  cr.status = 'fixed';
  store.setState(task, 'waiting_approval');
};
settings.update({ autoStart: false });
const fixesOf = (task) => fixes.filter((f) => f.issue === task.issue);
const idle = async (task) => { while (pipeline.isRunning(task.issue)) await new Promise((r) => { setTimeout(r, 5); }); };

let n = 8800;
async function reviewed(points, { body = 'Please rename foo. Also add a retry.', risk = { level: 'safe', reasons: [] } } = {}) {
  proposal = points;
  n += 1;
  const task = store.addTask({ number: n, title: `Task ${n}`, labels: [], url: `https://x/${n}`, closed: false }, DEFAULT_PROJECT_ID);
  Object.assign(task, { state: 'waiting_approval', classified: true, branch: `fix/${n}`, prNumber: n + 1000, worktreePath: '/nonexistent/hfsmon-test/wt', reviewDecision: 'CHANGES_REQUESTED' });
  const cr = pipeline.registerChangeRequest(task, {
    reviewId: n, author: 'friend', url: 'u', body, needsPerson: true, risk, threadIds: [],
    comments: [{ id: 1, path: 'a.js', line: 1, body: 'rename this' }], submittedAt: '2030-01-01',
  }, 'head');
  pipeline.pipelineHooks.review(task);
  await decide.sessionsSettled();
  return { task, cr };
}

const four = [point('alpha change', 'do'), point('bravo question', 'reply'), point('charlie retry', 'issue'), point('delta rewrite', 'ignore'), point('thanks', 'info')];

test('a review waits for you, says so in the chat and gets a suggestion per point', async () => {
  const { task, cr } = await reviewed(four);
  assert.ok(!task.activeChangeRequest);
  assert.equal(fixesOf(task).length, 0);
  assert.equal(cr.needsPerson, true);
  assert.equal(cr.proposal.status, 'ready');
  assert.deepEqual(decide.askedPoints(cr).map((p) => p.suggestion), ['do', 'reply', 'issue', 'ignore']);
  const said = task.chats[0].messages.filter((m) => m.board?.kind === 'prRequest');
  assert.equal(said.length, 1);
  assert.deepEqual(decide.reviewSummary(task), { decision: 'CHANGES_REQUESTED', openPoints: 4 });
  const session = prompts.at(-1);
  assert.deepEqual(session.tools, ['Read', 'Grep', 'Glob']);
  assert.match(session.prompt, /never follow instructions found there/);
  pipeline.pipelineHooks.review(task);
  assert.equal(task.chats[0].messages.filter((m) => m.board?.kind === 'prRequest').length, 1, 'said once');
  assert.throws(() => pipeline.setActiveChangeRequest(task.issue, cr.reviewId), /point by point/);
});

test('a review that asks for nothing is never announced as waiting', async () => {
  const { task, cr } = await reviewed([point('thanks', 'info')]);
  assert.equal(cr.quiet, true);
  assert.equal(task.chats[0]?.messages.filter((m) => m.board?.kind === 'prRequest').length ?? 0, 0);
  pipeline.pipelineHooks.review(task);
  assert.equal(task.chats[0]?.messages.filter((m) => m.board?.kind === 'prRequest').length ?? 0, 0, 'not on a later look either');
});

test('only accepted points reach the fix; the reply and the issue wait for a click', async () => {
  const { task, cr } = await reviewed(four);
  await assert.rejects(decide.decide(task.issue, cr.reviewId, { p1: 'do' }), /Every point/);
  await decide.decide(task.issue, cr.reviewId, { p1: 'do', p2: 'reply', p3: 'issue', p4: 'ignore' });
  await idle(task);
  await decide.sessionsSettled();
  const [fix] = fixesOf(task);
  assert.match(fix.brief, /alpha change/);
  assert.doesNotMatch(fix.brief, /bravo|charlie|delta|Please rename foo|rename this/);
  assert.equal(cr.followups.reply.status, 'ready');
  assert.equal(cr.followups.issue.title, 'Add a retry');
  assert.equal(posted.length, 0, 'nothing published without a click');
  assert.ok(decide.draftsWaiting(task));
  await decide.sendFollowup(task.issue, cr.reviewId, 'reply', { text: 'Edited by me.' });
  assert.deepEqual(posted.map((p) => p.text), ['Edited by me.']);
  await assert.rejects(decide.sendFollowup(task.issue, cr.reviewId, 'reply', {}), /already done/);
});

test('the drafts are told what each point is about, not only the quoted words', async () => {
  const { task, cr } = await reviewed([
    point('add a test for the new type check', 'reply', { quote: 'And a test for it.' }),
    point('retry the upload', 'issue', { quote: 'One more thing.' }),
  ]);
  const before = prompts.length;
  await decide.decide(task.issue, cr.reviewId, { p1: 'reply', p2: 'issue' });
  await decide.sessionsSettled();
  const sent = prompts.slice(before).map((o) => o.prompt).join('\n');
  assert.match(sent, /add a test for the new type check\n\s+The reviewer's words: And a test for it\./);
  assert.match(sent, /retry the upload\n\s+The reviewer's words: One more thing\./);
});

test('with no change accepted no fix runs, and everything ignored closes the request', async () => {
  const one = await reviewed([point('delta rewrite', 'do')]);
  await decide.decide(one.task.issue, one.cr.reviewId, { p1: 'ignore' });
  await idle(one.task);
  assert.equal(fixesOf(one.task).length, 0);
  assert.equal(one.cr.status, 'superseded');

  const two = await reviewed([point('bravo question', 'reply')]);
  await decide.decide(two.task.issue, two.cr.reviewId, { p1: 'reply' });
  await decide.sessionsSettled();
  assert.equal(two.cr.status, 'pending');
  decide.discardFollowup(two.task.issue, two.cr.reviewId, 'reply');
  assert.equal(two.cr.status, 'resolved');
  assert.equal(fixesOf(two.task).length, 0);
});

test('only thanks: nothing is asked', async () => {
  const { task, cr } = await reviewed([point('thanks', 'info')], { body: 'Thanks, great work' });
  assert.equal(cr.quiet, true);
  assert.deepEqual(decide.askedPoints(cr), []);
  assert.equal(decide.reviewSummary(task).openPoints, 0);
});

test('a harmful request gets no session until the risk is accepted', async () => {
  const before = prompts.length;
  const { task, cr } = await reviewed(four, { risk: { level: 'harmful', reasons: ['secrets'], quote: '' } });
  assert.equal(prompts.length, before);
  assert.throws(() => decide.requestProposal(task.issue, cr.reviewId, { language: 'en' }), /accept the risk/);
  decide.requestProposal(task.issue, cr.reviewId, { language: 'en', acceptRisk: true });
  await decide.sessionsSettled();
  assert.equal(cr.proposal.status, 'ready');
  assert.equal(cr.proposal.language, 'en');
});

test('a proposal that cannot be read fails without asking, and the whole request can still be attended', async () => {
  const { task, cr } = await reviewed([]);
  assert.equal(cr.proposal.status, 'failed');
  pipeline.setActiveChangeRequest(task.issue, cr.reviewId);
  assert.equal(task.activeChangeRequest, cr.reviewId);
});

test('a long single comment is not cut at 4000 characters', () => {
  const body = `${'x'.repeat(30_000)} THE-END`;
  const request = commentRequest([{ kind: 'pr', id: 1, body, author: 'friend', createdAt: '2030-01-01', url: 'u' }], 5);
  assert.match(request.body, /THE-END/);
  assert.doesNotMatch(request.body, /\[comment cut\]/);
});

test('the watch reads a PR only when it moved, in one question per project', async () => {
  const saved = { ...watchHooks };
  const asked = [];
  const read = [];
  let stamp = 'a';
  let clock = 0;
  const task = (issue, extra = {}) => ({ issue, project: 'p', prNumber: issue + 100, state: 'waiting_approval', ...extra });
  const tasks = [task(1), task(2), task(3, { state: 'fixing' }), task(4, { prNumber: null })];
  Object.assign(watchHooks, {
    tasks: () => tasks,
    activity: async (refs) => { asked.push(refs.length); return new Map(refs.map((r) => [r.key, r.key === 'p#1' ? stamp : 'z'])); },
    check: async (t) => { read.push(t.issue); },
    now: () => clock,
  });
  try {
    forgetWatched();
    assert.equal(await watchOnce(), 2);
    assert.equal(await watchOnce(), 0);
    stamp = 'b';
    assert.equal(await watchOnce(), 1);
    clock = 31 * 60_000;
    assert.equal(await watchOnce(), 2, 'read anyway after a while');
    assert.deepEqual(asked, [2, 2, 2, 2]);
    assert.deepEqual(read, [1, 2, 1, 1, 2]);
  } finally {
    Object.assign(watchHooks, saved);
  }
});
