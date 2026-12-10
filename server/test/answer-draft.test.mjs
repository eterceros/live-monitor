// A reply to a question is written by a session that can only read, and goes
// out on a click. Names are made up.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { READ_ONLY, openQuestions, parseAnswer } from '../src/answerdraft.js';
import { publishAnswer } from '../src/pipeline.js';
import { gh, finishedTask, poll, requests } from './comment-flow-world.mjs';

test('only the reply block is taken, and the session can only read', async () => {
  assert.equal(parseAnswer('I will put it in <answer> tags.\n<answer>Because of X.</answer>'), 'Because of X.');
  assert.equal(parseAnswer('no block'), null);
  assert.deepEqual(READ_ONLY.tools, ['Read', 'Grep', 'Glob']);
  assert.equal((await READ_ONLY.canUseTool('Read', { file_path: '/etc/passwd' })).behavior, 'deny');
});

test('publishing the reply settles a request that only asked, once, and is not read back', async () => {
  const { task, pr } = await finishedTask();
  gh.comment(pr, 'friend', 'Why is this needed?', 1);
  await poll(task);
  const [cr] = requests(task);
  cr.verdict = { points: [{ summary: 'why', kind: 'question', open: true }], open: 1 };
  cr.answerDraft = 'It avoids a second read.';
  await publishAnswer(task.issue, cr.reviewId);
  assert.ok(cr.answeredAt);
  assert.equal(openQuestions(cr).length, 0);
  await assert.rejects(publishAnswer(task.issue, cr.reviewId));
  await poll(task);
  assert.equal(requests(task).length, 1);
});

test('a draft is not published once what was asked has changed', async () => {
  const { task, pr } = await finishedTask();
  const c = gh.comment(pr, 'friend', 'Why is this needed?', 1);
  await poll(task);
  const [cr] = requests(task);
  cr.verdict = { points: [{ summary: 'why', kind: 'question', open: true }], open: 1 };
  cr.answerDraft = 'Old answer.';
  gh.edit(pr, c.id, 'Why not remove it?', 2);
  await assert.rejects(publishAnswer(task.issue, cr.reviewId), /edited or deleted/);
  assert.equal(cr.answerDraft, null);
});
