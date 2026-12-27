import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { slimTask } from '../src/slimtask.js';

const web = (file) => import(pathToFileURL(path.resolve(import.meta.dirname, '../../web/src', file)).href);
const [kpi, awaiting, decide, filter, pager, band] = await Promise.all(
  ['kpiView.js', 'awaiting.js', 'decide.js', 'boardFilter.js', 'donePager.js', 'appBand.js'].map(web),
);

const NOW = Date.parse('2026-12-26T12:00:00Z');
const chat = (id, extra = {}) => ({
  id, title: `Chat ${id}`, model: 'opus', busy: false, activity: null, closedAt: null, lastTurnAt: '2026-12-20T10:00:00Z',
  messageCount: 4, blocked: null, running: null, pending: null, plan: null, ...extra,
});
const pr = (number, extra = {}) => ({ number, url: `https://x/pull/${number}`, title: 'a title', state: 'MERGED', createdAt: '2026-12-20T09:00:00Z', mergedAt: '2026-12-22T10:00:00Z', closedAt: null, ...extra });
const done = (issue, extra = {}) => ({
  issue, project: 'hfs', title: `Fix the thing ${issue}`, state: 'done', branch: `feat/${issue}`, worktreePath: `/wt/${issue}`, hasWorktree: true,
  prNumber: null, prs: [pr(issue + 1000)], createdAt: '2026-12-19T10:00:00Z', doneAt: '2026-12-22T10:01:00Z', issueClosed: true, closedWithoutPr: false,
  existingWork: { branches: [`feat/${issue}`], prs: [pr(issue + 1000)], reasons: ['a PR already exists'] },
  chats: [chat('a'), chat('b', { closedAt: '2026-12-21T10:00:00Z' })],
  timing: { wallMs: 9e6, runMs: 8e6, activeMs: 7e6, waitMs: 1e6, workMs: issue * 60_000, byPhase: { triage: 5000, fixing: issue * 50_000 }, costUsd: issue / 2, reworked: issue % 2 === 0, failed: false, spans: 9, open: 0, dropped: null },
  phaseModels: { fix: { model: 'opus', effort: null } }, branchStatus: { behind: 3, unpushed: 0 }, lastLine: 'the last line', logLength: 90,
  workPlan: { id: 'p', version: 1, status: 'stopped', text: 'long', tasks: [{ id: 't1', status: 'done' }] },
  planSessionId: 's', fixedAt: 'sha', handledReviews: [1], fixAttempts: [{}], gaps: { rounds: 1, lastVerdict: {}, pending: [] }, conflictRun: { status: 'resolved' }, changeRequests: [], activeChangeRequest: null, closing: null,
  chatBusy: false, running: null, pipelineRunning: false, qaBusy: false, pending: null, moving: null, stack: null, awaitingYou: [],
  ...extra,
});

const review = {
  reviewId: 7, author: 'ann', status: 'pending', needsPerson: true, body: 'text [comment cut]', risk: { level: 'harmful', quote: 'q' },
  comments: [{ body: 'c' }], auto: { status: 'done', ids: ['p1'] }, followups: { reply: { status: 'ready' } },
  proposal: { status: 'ready', points: [{ id: 'p1', suggestion: 'do' }, { id: 'p2', suggestion: 'reply' }] },
};
const TASKS = [
  done(1),
  done(2, { closedWithoutPr: true, prs: [], closing: { closedAt: '2026-12-24T10:00:00Z', commentUrl: 'https://x/c' } }),
  done(3, { prs: [pr(1003, { state: 'OPEN', mergedAt: null })] }),
  done(4, { timing: null, prs: [], doneAt: null }),
  done(5, { changeRequests: [review] }),
];
const SLIM = TASKS.map(slimTask);

test('a finished task at rest is reduced, and the original is not touched', () => {
  const full = done(1);
  const copy = structuredClone(full);
  const slim = slimTask(full);
  assert.deepEqual(full, copy);
  assert.equal(slim.slim, true);
  for (const key of ['phaseModels', 'branchStatus', 'lastLine', 'workPlan', 'planSessionId', 'fixedAt', 'handledReviews', 'fixAttempts', 'logLength', 'gaps', 'conflictRun']) {
    assert.equal(key in slim, false, key);
  }
  assert.deepEqual(Object.keys(slim.chats[0]), ['id', 'title', 'busy', 'pending', 'closedAt']);
  assert.deepEqual(Object.keys(slim.timing), ['workMs', 'byPhase', 'costUsd', 'reworked', 'failed']);
  assert.deepEqual(slim.existingWork, {});
  // The rest goes through whole, a field added later included.
  assert.deepEqual(slim.prs, full.prs);
  assert.equal(slim.worktreePath, '/wt/1');
  assert.equal(slimTask(done(1, { somethingNew: 5 })).somethingNew, 5);
});

test('any other state comes back as it is', () => {
  for (const state of ['assigned', 'fixing', 'plan_ready', 'error', 'waiting_approval']) {
    const task = done(1, { state });
    assert.equal(slimTask(task), task, state);
  }
});

test('a finished task with something live comes back as it is', () => {
  const live = {
    chatBusy: { chatBusy: true }, running: { running: { agents: { total: 1 } } }, pipelineRunning: { pipelineRunning: true },
    qaBusy: { qaBusy: true }, demoBusy: { demoBusy: true }, creatingWorktree: { creatingWorktree: true }, stopping: { stopping: true },
    pending: { pending: { id: 1, kind: 'question' } }, planning: { planning: { version: 1 } }, moving: { moving: { from: 'a', to: 'b' } },
    awaitingYou: { awaitingYou: ['review'] }, stack: { stack: { status: 'running', services: {} } },
    'failed stack': { stack: { status: 'error', error: 'x' } },
    'chat busy': { chats: [chat('a', { busy: true })] }, 'chat pending': { chats: [chat('a', { pending: { id: 1 } })] },
    'chat running': { chats: [chat('a', { running: { commands: 1 } })] }, 'chat blocked': { chats: [chat('a', { blocked: { code: 'x' } })] },
  };
  for (const [name, extra] of Object.entries(live)) {
    const task = done(1, extra);
    assert.equal(slimTask(task), task, name);
  }
});

test('the classifier\'s finds stay where the card falls back on them', () => {
  const work = { branches: ['origin/feat/9'], prs: [pr(9)], reasons: ['r'] };
  assert.deepEqual(slimTask(done(9, { branch: null, prs: [], existingWork: work })).existingWork, { branches: work.branches, prs: work.prs });
  assert.deepEqual(slimTask(done(9, { branch: null, existingWork: work })).existingWork, { branches: work.branches });
  assert.equal(slimTask(done(9, { existingWork: null })).existingWork, null);
});

test('an old record without the newer fields is not a problem', () => {
  assert.deepEqual(slimTask({ issue: 1, state: 'done' }), { issue: 1, state: 'done', slim: true });
});

test('figures, order, search and the ❓ read the same from slim as from full', () => {
  assert.ok(SLIM.every((t) => t.slim === true));
  const same = (name, fn) => assert.deepEqual(fn(SLIM), fn(TASKS), name);
  same('recentDurations', (ts) => kpi.recentDurations(ts));
  same('completedByDay', (ts) => kpi.completedByDay(ts, 14, NOW));
  same('openByState', (ts) => kpi.openByState(ts));
  same('agentsSummary', (ts) => kpi.agentsSummary(ts));
  same('sortDone', (ts) => pager.sortDone(ts).map((t) => t.issue));
  same('completedAt', (ts) => ts.map(pager.completedAt));
  for (const q of ['1003', '#1', 'hfs#5', 'thing 3', 'nothing']) {
    const parsed = filter.parseQuery(q);
    same(`matchTask ${q}`, (ts) => ts.map((t) => filter.matchTask(t, parsed)));
    same(`highlight ${q}`, (ts) => ts.map((t) => filter.highlightNumberRange(String(t.issue), t, parsed)));
  }
  for (const fn of ['waitingRequest', 'draftRequest', 'autoAppliedRequest', 'dangerRequest', 'awaitingTarget']) {
    same(fn, (ts) => ts.map((t) => awaiting[fn](t)));
  }
  same('isCutShort', (ts) => ts.map((t) => t.changeRequests.map(awaiting.isCutShort)));
  same('decide', (ts) => ts.map((t) => t.changeRequests.map((cr) => [decide.askedPoints(cr), decide.autoPoints(cr), decide.needsDecision(t, cr)])));
  same('appState', (ts) => ts.map(band.appState));
  same('appSummary', (ts) => band.appSummary(ts));
  // The fixtures do reach those readers: two empty answers would agree too.
  assert.equal(kpi.recentDurations(SLIM).n, 4);
  assert.ok(kpi.completedByDay(SLIM, 14, NOW).total >= 4);
  assert.equal(awaiting.dangerRequest(SLIM[4]).reviewId, 7);
});
