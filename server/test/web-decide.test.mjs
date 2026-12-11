import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PER_PAGE, acceptAll, askedPoints, needsDecision, optionsFor, pageCount, pageOf, summaryOf } from '../../web/src/decide.js';
import { awaitingTarget } from '../../web/src/awaiting.js';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const points = Array.from({ length: 9 }, (_, i) => ({ id: `p${i + 1}`, suggestion: ['do', 'reply', 'issue'][i % 3] }));

test('the recommended choice goes first and the points come a few per page', () => {
  assert.deepEqual(optionsFor({ suggestion: 'issue' }), ['issue', 'do', 'reply', 'ignore']);
  assert.equal(pageCount(points), 3);
  assert.equal(pageOf(points, 0).length, PER_PAGE);
  assert.deepEqual(pageOf(points, 2).map((p) => p.id), ['p9']);
});

test('accepting every recommendation and the summary before starting', () => {
  const picked = acceptAll(points);
  const s = summaryOf(points, picked);
  assert.deepEqual([s.do.length, s.reply.length, s.issue.length, s.ignore.length], [3, 3, 3, 0]);
  assert.deepEqual(askedPoints({ proposal: { points: [...points, { id: 'p10', suggestion: null }] } }).length, 9);
});

test('a pending request is decided, and the awaiting list opens the dialog once its points are ready', () => {
  const cr = { reviewId: 7, needsPerson: true, status: 'pending', proposal: { status: 'ready', points } };
  const task = { chats: [], state: 'waiting_approval', awaitingYou: ['review'], changeRequests: [cr] };
  assert.equal(needsDecision(task, cr), true);
  assert.deepEqual(awaitingTarget(task), { kind: 'cr', reviewId: 7, decide: true });
  cr.decidedAt = 'now';
  cr.followups = { reply: { status: 'ready' } };
  assert.equal(needsDecision(task, cr), false);
  assert.deepEqual(awaitingTarget(task), { kind: 'cr', reviewId: 7 });
});

test('nothing is started or sent by the dialog or the drafts without a click', () => {
  const dialog = fs.readFileSync(path.join(WEB, 'components/DecideDialog.jsx'), 'utf8');
  assert.match(dialog, /onClick=\{start\}/);
  assert.equal((dialog.match(/api\.decideCr/g) ?? []).length, 1);
  const drafts = fs.readFileSync(path.join(WEB, 'components/FollowupDrafts.jsx'), 'utf8');
  assert.match(drafts, /onClick=\{send\}/);
});
