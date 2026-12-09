// Every reason a task waits for you leads to where you decide it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { awaitingTarget, waitingRequest } from '../../web/src/awaiting.js';

const task = (awaitingYou, extra = {}) => ({ state: 'waiting_approval', hasWorktree: true, awaitingYou, ...extra });
const cr = { reviewId: -5, needsPerson: true, status: 'pending' };

test('each reason has a target', () => {
  assert.equal(awaitingTarget(task(['pregunta'], { pending: { kind: 'question' } })).kind, 'answer');
  assert.deepEqual(awaitingTarget(task(['pregunta'], { chats: [{ id: 'c1', pending: true }] })), { kind: 'chat', chatId: 'c1' });
  assert.equal(awaitingTarget(task(['plan'], { state: 'plan_ready' })).kind, 'plan');
  assert.equal(awaitingTarget(task(['plan'], { pending: { kind: 'plan' } })).kind, 'plan');
  assert.deepEqual(awaitingTarget(task(['review'], { changeRequests: [cr] })), { kind: 'cr', reviewId: -5 });
  assert.equal(awaitingTarget(task(['cierre'])).kind, 'close');
  // The mode buttons are on the collapsed card.
  assert.equal(awaitingTarget(task(['modo'])).kind, 'card');
});

test('an answered, active or settled request no longer waits', () => {
  assert.equal(waitingRequest({ changeRequests: [{ ...cr, answeredAt: 'x' }] }), null);
  assert.equal(waitingRequest({ changeRequests: [cr], activeChangeRequest: -5 }), null);
  assert.equal(waitingRequest({ changeRequests: [{ ...cr, status: 'superseded' }] }), null);
});

test('the strip, the card and the panel are wired to it', () => {
  const read = (p) => readFileSync(new URL(`../../web/src/${p}`, import.meta.url), 'utf8');
  assert.match(read('App.jsx'), /const jumpToAwaiting = \(\) => \{ if \(awaiting\[0\]\) openAwaiting\(awaiting\[0\]\); \}/);
  assert.match(read('App.jsx'), /onAwaiting=\{/);
  assert.match(read('components/TaskCard.jsx'), /onClick=\{\(e\) => \{ e\.stopPropagation\(\); onAwaiting\(task\.issue\); \}\}/);
  assert.match(read('components/ChangeRequestPanel.jsx'), /onIgnore\(cr\.reviewId\)/);
});
