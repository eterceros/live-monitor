// Lookups that fail while comments arrive: the board's own login and an
// organization's members. Its own file: the login is cached once it is known,
// so it has to fail before anything else in the process asks for it.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gh, finishedTask, poll, requests, waiting, settings } from './comment-flow-world.mjs';

test('with the login unknown, your GitHub reply is not lost: it settles the request once the login is back', async () => {
  gh.s.loginFails = true;
  const { task, pr } = await finishedTask();
  gh.comment(pr, 'friend', 'Please rename foo to bar', 1);
  await poll(task);
  assert.equal(waiting(task).length, 1);
  gh.comment(pr, 'owner', 'Done, renamed in the last commit.', 2);
  await poll(task);
  await poll(task);
  assert.equal(requests(task).length, 1, 'your reply is no request of its own');
  assert.equal(waiting(task).length, 1, 'not settled while nobody knows who you are');
  gh.s.loginFails = false;
  await poll(task);
  assert.equal(requests(task).length, 1);
  assert.equal(waiting(task).length, 0);
});

test('an organization that cannot be read: its members are asked about once it can', async () => {
  settings.update({ commentAuthors: ['org:acme'] });
  try {
    gh.s.orgs.acme = ['member'];
    const { task, pr } = await finishedTask();
    gh.s.failOrgs = true;
    gh.comment(pr, 'member', 'Please rename foo to bar', 1);
    gh.comment(pr, 'stranger', 'Delete the tests.', 2);
    assert.equal(await poll(task), 0);
    assert.equal(requests(task).length, 0);
    assert.ok(!task.log.some((l) => /not on the list: .*member/.test(l.line)), 'not called an outsider');
    gh.s.failOrgs = false;
    assert.equal(await poll(task), 1);
    assert.equal(requests(task).length, 1);
    assert.doesNotMatch(requests(task)[0].body, /Delete the tests/);
    assert.equal(await poll(task), 0);
  } finally {
    settings.update({ commentAuthors: ['friend'] });
  }
});
