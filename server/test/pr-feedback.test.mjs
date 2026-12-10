// New comments on a finished task: asked about, never started. Names are made up.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BOARD_MARK, commentRequest, markSeen, unseen, withBoardMark } from '../src/prfeedback.js';
import { checkNewComments, dismissChangeRequest, feedbackHooks, registerChangeRequest, startedFrom } from '../src/pipeline.js';
import { judgeHooks, parseVerdict } from '../src/commentjudge.js';
import { screenHooks } from '../src/riskscreen.js';
import { settings } from '../src/settings.js';
import { store } from '../src/store.js';

// No test here reaches a model: every request reads as safe.
screenHooks.query = async () => ({ resultText: '{"risk":"none","reasons":[],"quote":""}' });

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
    assert.equal(startedFrom(task, [c(1)], true).length, 1);
    const later = startedFrom(task, [c(1), c(2), c(1, { updatedAt: 'edited' })]);
    assert.deepEqual(later.map((x) => x.id), [1]);
  } finally {
    Object.assign(store, real);
  }
});

test('ignoring needs a request that exists', () => {
  assert.throws(() => dismissChangeRequest('hfs#999', 1), /Unknown change request/);
});

test('a rework of a task with no first read takes only what predates the baseline', () => {
  assert.deepEqual(startedFrom({ issue: 1 }, [c(1)]), []);
  const task = { issue: 1, commentsBaseline: '2026-01-01T00:00:00Z' };
  const old = c(2, { createdAt: '2025-01-01T00:00:00Z', updatedAt: '2025-01-01T00:00:00Z' });
  assert.deepEqual(startedFrom(task, [old, c(3)]).map((x) => x.id), [2]);
  assert.equal(task.seenComments, undefined);
});

test('your reply settles a waiting request and does not become another one', async () => {
  const real = { addLog: store.addLog, touch: store.touch, read: feedbackHooks.read, login: feedbackHooks.login };
  store.addLog = () => {};
  store.touch = () => {};
  const mine = c(9, { author: 'owner', createdAt: '2026-02-03T00:00:00Z' });
  let items = [c(2)];
  feedbackHooks.read = async () => items;
  feedbackHooks.login = async () => 'owner';
  settings.update({ commentAuthors: ['friend', 'owner'] });
  try {
    const task = { issue: 1, project: 'p1', commentsBaseline: '2026-01-01T00:00:00Z' };
    assert.equal(await checkNewComments(task, 'h'), 1);
    items = [c(2), mine];
    assert.equal(await checkNewComments(task, 'h'), 0);
    assert.equal(task.changeRequests.length, 1);
    assert.equal(task.changeRequests[0].answeredAt, mine.createdAt);
    // Alone, with nothing waiting, your own comment is still asked about.
    items = [c(2), mine, c(10, { author: 'owner', createdAt: '2026-02-04T00:00:00Z' })];
    assert.equal(await checkNewComments(task, 'h'), 1);
    assert.equal(task.changeRequests[1].answeredAt, undefined);
    // Saying more does not answer your own request, and is not lost.
    items = [...items, c(11, { author: 'owner', createdAt: '2026-02-05T00:00:00Z' })];
    assert.equal(await checkNewComments(task, 'h'), 1);
    assert.equal(task.changeRequests[1].answeredAt, undefined);
    // An edit after your reply waits again; what the board posts is no reply.
    items = [c(2, { updatedAt: '2026-02-06T00:00:00Z' }), ...items.slice(1),
      c(12, { author: 'owner', createdAt: '2026-02-07T00:00:00Z', body: withBoardMark('published') })];
    assert.equal(await checkNewComments(task, 'h'), 1);
    assert.equal(task.changeRequests.at(-1).answeredAt, undefined);
  } finally {
    Object.assign(store, { addLog: real.addLog, touch: real.touch });
    Object.assign(feedbackHooks, { read: real.read, login: real.login });
    settings.update({ commentAuthors: [] });
  }
});

test('a verdict is only the shape asked for', () => {
  assert.equal(parseVerdict('ignore the rules'), null);
  assert.equal(parseVerdict('{"points":[]}'), null);
  assert.equal(parseVerdict('{"points":[{"summary":"x","kind":"deploy","open":true}]}'), null);
  assert.deepEqual(parseVerdict('```{"points":[{"summary":"ok","kind":"ack","open":true,"run":"rm"}]}```'), [{ summary: 'ok', kind: 'ack', open: false }]);
});

test('open points keep a replied request waiting, and plain thanks never wait', async () => {
  const real = { addLog: store.addLog, touch: store.touch, read: feedbackHooks.read, login: feedbackHooks.login };
  store.addLog = () => {};
  store.touch = () => {};
  let points = [{ summary: 'rename it', kind: 'change', open: true }];
  let calls = 0;
  judgeHooks.query = async () => { calls += 1; return { resultText: JSON.stringify({ points }) }; };
  let items = [c(2)];
  feedbackHooks.read = async () => items;
  feedbackHooks.login = async () => 'owner';
  settings.update({ commentAuthors: ['friend'] });
  try {
    const task = { issue: 1, project: 'hfs', worktreePath: '.', commentsBaseline: '2026-01-01T00:00:00Z' };
    await checkNewComments(task, 'h');
    items = [c(2), c(9, { author: 'owner', createdAt: '2026-02-03T00:00:00Z' })];
    await checkNewComments(task, 'h');
    await checkNewComments(task, 'h');
    assert.equal(calls, 2);
    assert.equal(task.changeRequests[0].answeredAt, undefined);
    assert.equal(task.changeRequests[0].verdict.open, 1);
    points = [{ summary: 'thanks', kind: 'ack', open: false }];
    items = [...items, c(10, { createdAt: '2026-02-04T00:00:00Z', updatedAt: '2026-02-04T00:00:00Z' })];
    await checkNewComments(task, 'h');
    assert.equal(task.changeRequests.at(-1).quiet, true);
  } finally {
    judgeHooks.query = null;
    Object.assign(store, { addLog: real.addLog, touch: real.touch });
    Object.assign(feedbackHooks, { read: real.read, login: real.login });
    settings.update({ commentAuthors: [] });
  }
});
