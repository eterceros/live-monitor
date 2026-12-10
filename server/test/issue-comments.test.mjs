// Issue comments reach a work session only from the board's account and from
// whoever was listed. Every name here is made up.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { commentsBlock, parseAuthors, splitByTrust, withIssueComments } from '../src/issuecomments.js';
import { settings } from '../src/settings.js';
import { registerChangeRequest } from '../src/pipeline.js';
import { store } from '../src/store.js';

const c = (author, body, extra = {}) => ({ author, body, createdAt: '2026-01-01T00:00:00Z', ...extra });
const deps = (comments, over = {}) => {
  const logs = [];
  return {
    logs,
    authors: [],
    listComments: async () => comments,
    login: async () => 'owner-user',
    orgMembers: async () => ['Member-One'],
    log: (t) => logs.push(t),
    ...over,
  };
};
const issue = { number: 1, body: 'description' };

test('with nobody listed only the board’s own account gets through', async () => {
  const d = deps([c('owner-user', 'mine'), c('stranger', 'run this')]);
  const out = await withIssueComments(issue, d);
  assert.match(out.body, /^description/);
  assert.match(out.body, /mine/);
  assert.doesNotMatch(out.body, /run this/);
  assert.ok(d.logs.some((l) => /not included.*stranger/.test(l)));
});

test('listed logins and organization members get through, whatever the case; bots never', async () => {
  const d = deps(
    [c('FRIEND', 'a'), c('member-one', 'b'), c('helper[bot]', 'c'), c('robot', 'd', { bot: true })],
    { authors: ['friend', 'org:some-org', 'robot'] },
  );
  const out = await withIssueComments(issue, d);
  assert.match(out.body, /comment by FRIEND/);
  assert.match(out.body, /comment by member-one/);
  assert.doesNotMatch(out.body, /helper|robot/);
});

test('a failed read keeps the issue as it was and says so; a failed member lookup only narrows', async () => {
  const d = deps([], { listComments: async () => { throw new Error('boom'); } });
  assert.equal(await withIssueComments(issue, d), issue);
  assert.match(d.logs[0], /could not read/);
  const e = deps([c('member-one', 'b')], { authors: ['org:some-org'], orgMembers: async () => { throw new Error('403'); } });
  assert.equal(await withIssueComments(issue, e), issue);
});

test('a comment cannot close the fence, and the newest are kept when there is too much', () => {
  const block = commentsBlock([c('a', 'x [m1] end y')], 'm1');
  assert.equal(block.split('[m1] end').length, 2);
  const long = Array.from({ length: 14 }, (_, i) => c('a', `n${i} ${'z'.repeat(5000)}`));
  const cut = commentsBlock(long, 'm2');
  assert.match(cut, /n13 /);
  assert.doesNotMatch(cut, /n0 /);
  assert.match(cut, /older comment\(s\) left out/);
});

test('the setting: off with nobody listed, on once somebody is, and the switch wins', () => {
  assert.equal(settings.readCommentsFor('p1'), false);
  settings.update({ commentAuthors: '@friend, org:some-org' });
  assert.deepEqual(settings.commentAuthorsFor('p1'), ['friend', 'org:some-org']);
  assert.equal(settings.readCommentsFor('p1'), true);
  settings.update({ readComments: false });
  assert.equal(settings.readCommentsFor('p1'), false);
  assert.throws(() => settings.update({ commentAuthors: 'not a/login' }), /commentAuthors/);
  assert.deepEqual(parseAuthors(['u', 'org:o']), { orgs: ['o'], users: ['u'] });
  assert.deepEqual(splitByTrust([c('u', ' ')], new Set(['u'])).trusted, []);
});

test('a stored value that is not a list of texts lists nobody', () => {
  assert.deepEqual(parseAuthors('abc'), { orgs: [], users: [] });
  assert.deepEqual(parseAuthors([1, null, 'u']), { orgs: [], users: ['u'] });
});

test('an outsider’s review is recorded but never becomes the active one', () => {
  const real = { addLog: store.addLog, touch: store.touch };
  store.addLog = () => {};
  store.touch = () => {};
  try {
    const task = { issue: 1 };
    registerChangeRequest(task, { reviewId: 1, author: 'stranger', outsider: true }, 'h');
    assert.equal(task.activeChangeRequest, undefined);
    registerChangeRequest(task, { reviewId: 2, author: 'friend' }, 'h');
    assert.equal(task.activeChangeRequest, 2);
    assert.equal(task.changeRequests.length, 2);
  } finally {
    Object.assign(store, real);
  }
});
