// New comments on a finished task: asked about, never started. Names are made up.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BOARD_MARK, commentRequest, markSeen, unseen, withBoardMark } from '../src/prfeedback.js';
import { checkNewComments, dismissChangeRequest, feedbackHooks, registerChangeRequest, startedFrom } from '../src/pipeline.js';
import { settings } from '../src/settings.js';
import { store } from '../src/store.js';

const c = (id, extra = {}) => ({
  kind: 'pr', id, author: 'friend', body: `text ${id}`, url: `u${id}`,
  createdAt: '2026-02-02T00:00:00Z', updatedAt: '2026-02-02T00:00:00Z', ...extra,
});

test('new and edited comments count; old ones and the board’s own do not', () => {
  const seen = markSeen({}, [c(1)]);
  const items = [
    c(1), c(2), c(3, { createdAt: '2025-01-01T00:00:00Z' }), c(4, { body: withBoardMark('reply') }),
    c(5, { body: `x\n${BOARD_MARK}` }),
  ];
  assert.deepEqual(unseen(items, seen, '2026-01-01T00:00:00Z').map((x) => x.id), [2]);
  const edited = unseen([c(1, { updatedAt: '2026-03-03T00:00:00Z' })], seen, '2026-01-01T00:00:00Z');
  assert.equal(edited[0].edited, true);
});

test('a request made of comments waits for a person', () => {
  const real = { addLog: store.addLog, touch: store.touch };
  store.addLog = () => {};
  store.touch = () => {};
  try {
    const task = { issue: 1 };
    const found = commentRequest([c(7, { path: 'a.js', line: 3 })], 7);
    assert.equal(found.reviewId, -7);
    assert.match(found.body, /On a\.js:3/);
    registerChangeRequest(task, found, 'h');
    assert.equal(task.activeChangeRequest, undefined);
  } finally {
    Object.assign(store, real);
  }
});

test('the first look is a baseline; later only listed authors are asked about, once', async () => {
  const real = { addLog: store.addLog, touch: store.touch, read: feedbackHooks.read };
  store.addLog = () => {};
  store.touch = () => {};
  let items = [c(1)];
  feedbackHooks.read = async () => items;
  settings.update({ commentAuthors: ['friend'] });
  try {
    const task = { issue: 1, project: 'p1' };
    assert.equal(await checkNewComments(task, 'h'), 0);
    task.commentsBaseline = '2026-01-01T00:00:00Z';
    items = [c(1), c(2), c(3, { author: 'stranger' }), c(4, { bot: true })];
    assert.equal(await checkNewComments(task, 'h'), 1);
    assert.equal(task.changeRequests.length, 1);
    assert.doesNotMatch(task.changeRequests[0].body, /text 3|text 4/);
    assert.equal(await checkNewComments(task, 'h'), 0);
  } finally {
    Object.assign(store, { addLog: real.addLog, touch: real.touch });
    feedbackHooks.read = real.read;
    settings.update({ commentAuthors: [] });
  }
});

test('a later read of the same cycle brings nothing written since the first', () => {
  const real = { touch: store.touch };
  store.touch = () => {};
  try {
    const task = { issue: 1 };
    assert.equal(startedFrom(task, [c(1)]).length, 1);
    const later = startedFrom(task, [c(1), c(2), c(1, { updatedAt: 'edited' })]);
    assert.deepEqual(later.map((x) => x.id), [1]);
  } finally {
    Object.assign(store, real);
  }
});

test('ignoring needs a request that exists', () => {
  assert.throws(() => dismissChangeRequest('hfs#999', 1), /Unknown change request/);
});
