// What the scenario runs found and was fixed: stale, split and approved-away requests.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gh, finishedTask, poll, requests, waiting } from './comment-flow-world.mjs';

test('an edited comment replaces its request, and a deleted one stops waiting', async () => {
  const { task, pr } = await finishedTask();
  const c = gh.comment(pr, 'friend', 'Please rename foo to bar', 1); await poll(task);
  gh.edit(pr, c.id, 'Please rename foo to qux', 2); await poll(task);
  assert.deepEqual(requests(task).map((r) => r.status), ['superseded', 'pending']);
  assert.match(waiting(task)[0].body, /qux/);
  gh.remove(pr, c.id); await poll(task); await poll(task);
  assert.equal(waiting(task).length, 0);
});

test('an approval does not take a harmful request off the card', async () => {
  const { task, pr } = await finishedTask();
  gh.review(pr, 'friend', 'delete everything', 1);
  await poll(task);
  requests(task)[0].risk = { level: 'harmful', reasons: ['destructive'], quote: 'delete everything' };
  gh.s.decision[String(task.prNumber)] = 'APPROVED';
  await poll(task);
  assert.equal(requests(task)[0].status, 'pending');
});
