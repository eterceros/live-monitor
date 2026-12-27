// Random publicTask-shaped finished tasks: every web reader of a shortened card, the figures and the
// search must read the same from the reduced task, and a reconnection must end up like a fresh load.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { slimTask } from '../src/slimtask.js';

const web = (f) => import(pathToFileURL(path.resolve(import.meta.dirname, '../../web/src', f)).href);
const [kpi, awaiting, decide, filter, pager, band, status, hyd] = await Promise.all(
  ['kpiView.js', 'awaiting.js', 'decide.js', 'boardFilter.js', 'donePager.js', 'appBand.js', 'status.js', 'hydrate.js'].map(web),
);
const RUNS = Number(process.env.FUZZ_RUNS) || 4000;
export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const NOW = Date.parse('2026-12-26T12:00:00Z');
export function make(r) {
  const p = (x) => r() < x;
  const pick = (...xs) => xs[Math.floor(r() * xs.length)];
  const list = (n, f) => Array.from({ length: Math.floor(r() * (n + 1)) }, (_, i) => f(i));
  const date = () => pick(null, undefined, 'garbage', new Date(NOW - r() * 20 * 864e5).toISOString(), new Date(NOW - r() * 20 * 864e5).toISOString());
  const pr = () => ({ number: Math.floor(r() * 3000), url: 'https://x/p', title: 'pr', state: pick('MERGED', 'OPEN', 'DRAFT', 'CLOSED', null, undefined), createdAt: date(), mergedAt: date(), closedAt: date() });
  const chat = (i, live = 0) => ({
    id: `c${i}`, title: pick('Main', '', 'ñ <b>'), model: 'opus', busy: p(live), activity: pick(null, 'x'), closedAt: date() ?? null, effort: null,
    messageCount: i, planMode: p(0.1), superuserUntil: pick(null, NOW), forkedFrom: undefined,
    blocked: p(live) ? { code: 'x' } : null, running: p(live) ? { commands: 1 } : null,
    pending: p(live) ? { id: 'q', kind: 'question' } : null, plan: pick(null, { id: 'p', status: 'done', total: 2, done: 2 }),
  });
  const cr = (i) => ({
    reviewId: i, author: 'ann', status: pick('pending', 'done', 'superseded', 'ignored', 'draft'), needsPerson: p(0.5), decidedAt: date(),
    body: pick('text [comment cut]', 'x', null), risk: pick(null, { level: 'harmful', quote: 'q' }, { level: 'suspicious' }), comments: [{ body: 'c' }],
    auto: pick(null, { status: 'done', ids: ['p1'] }, { status: 'running', ids: ['p1'] }), followups: pick(null, { reply: { status: 'ready' } }, { r: { status: 'posted' } }),
    proposal: pick(null, { status: 'ready', points: [{ id: 'p1', suggestion: 'do' }, { id: 'p2', suggestion: 'reply' }] }, { status: 'proposing', points: [] }),
  });
  const live = pick(0, 0, 0, 0.2);
  const one = (v) => (p(live / 2) ? v : null);
  const timing = pick(null, {
    wallMs: 1, runMs: 2, activeMs: 3, waitMs: 4, workMs: pick(0, null, r() * 9e6), byPhase: pick(undefined, null, {}, { triage: r() * 9000, fixing: r() * 9e5 }),
    costUsd: pick(null, undefined, NaN, r() * 9), reworked: p(0.4), failed: p(0.2), spans: 3, open: 0, dropped: null,
  });
  return {
    kind: undefined, project: pick('hfs', 'demo'), issue: 1 + Math.floor(r() * 3000), title: pick('Fix 404 ñandú', 'Árbol', '', 'x#5 1003'), url: 'https://x/i', labels: [],
    state: p(0.93) ? 'done' : pick('assigned', 'fixing', 'plan_ready', 'error'), phase: pick(null, 'fixing', 'pr'), branch: pick(null, undefined, '', 'feat/1'),
    hasWorktree: p(0.5), prNumber: pick(null, 77), prs: pick(undefined, null, [], list(3, pr)), createdAt: date(), doneAt: date(),
    issueClosed: pick(true, false, undefined), closedWithoutPr: p(0.2),
    existingWork: pick(null, undefined, {}, { branches: pick(undefined, [], ['origin/a', 'a'], ['origin/a']), prs: pick(undefined, [], [pr()]), reasons: ['r'] }),
    chats: pick(undefined, [], list(4, (i) => chat(i, live))), timing, eta: null,
    phaseModels: pick(undefined, { fixing: { model: 'opus', effort: 'high' } }), branchStatus: pick(null, { behind: 3, conflicts: 1, unpushed: 0 }),
    lastLine: pick(null, 'l'), logLength: 9, workPlan: pick(null, { id: 'w', version: 1, status: pick('done', 'stopped', 'failed'), tasks: [{ id: 't', status: 'done' }] }),
    changeRequests: pick(undefined, [], list(3, cr)), activeChangeRequest: pick(null, 1), closing: pick(null, { closedAt: date(), commentUrl: pick(null, 'https://x/c'), cleanup: { worktree: 'kept', why: 'w' } }),
    chatBusy: p(live / 2), running: one({ agents: { running: 1, done: 1, total: 3 }, commands: 1 }), pipelineRunning: p(live / 2), stopping: p(live / 4), qaBusy: p(live / 4),
    demoBusy: p(live / 4), pending: one({ kind: 'question', questions: [{ question: 'q?' }] }), planning: one({ version: 2, kind: 'revise' }),
    moving: one({ from: 'a', to: 'b', step: 'chats', error: pick(null, 'e') }), stack: one({ status: pick('running', 'error', 'starting'), services: {} }), hasStack: p(0.5),
    awaitingYou: p(live) ? ['review'] : [], error: pick(null, 'boom'), errorCode: pick(null, 'stopped', 'not_authorised'), deleteError: pick(null, { code: 'worktree_in_use', machine: 'm', message: 'x' }),
    cleanupError: pick(null, 'c'), heldComments: pick(undefined, [{ url: 'u', author: 'a', quote: 'q', level: 'harmful' }]),
    machine: pick('local', 'msi'), places: pick(undefined, [{ machine: 'msi', hasWorktree: true, path: '/x' }]), mode: pick('auto', 'manual', undefined), complexity: pick(null, 'complex', 'simple'),
    prewarm: null, quotaPark: null, fixIterations: pick(0, 2), qaVerdict: pick(null, 'pass', 'unverified'), qaCounts: null, qaEvidenceCount: 0,
    verification: { a: 1 }, handledReviews: [1], fixAttempts: [{}], lastError: 'x', owedCleanup: true, prevState: 'pr_draft',
  };
}
const wire = (x) => JSON.parse(JSON.stringify(x));

test('readers of figures, order, search and requests agree on slim and full', () => {
  let slimmed = 0;
  for (let seed = 1; seed <= RUNS; seed += 1) {
    const r = rng(seed);
    const raw = Array.from({ length: 1 + Math.floor(r() * 6) }, () => make(r));
    const before = structuredClone(raw);
    const A = wire(raw); const B = wire(raw.map(slimTask));
    assert.deepEqual(raw, before, `mutated, seed ${seed}`);
    slimmed += B.filter((t) => t.slim).length;
    const same = (n, fn) => assert.deepEqual(fn(B), fn(A), `${n}, seed ${seed}`);
    const each = (n, fn) => same(n, (ts) => ts.map(fn));
    same('recentDurations', (ts) => kpi.recentDurations(ts, 3));
    same('completedByDay', (ts) => kpi.completedByDay(ts, 14, NOW));
    same('openByState', (ts) => kpi.openByState(ts));
    same('agentsSummary', kpi.agentsSummary);
    same('sortDone', (ts) => pager.sortDone(ts).map((t) => [t.project, t.issue]));
    same('appSummary', (ts) => { const s = band.appSummary(ts); return { ...s, items: s.items.map((i) => [i.task.issue, i.app]) }; });
    same('appNotices', (ts) => band.appNotices(ts, 'hfs', {}).length);
    same('pruneDismissed', (ts) => band.pruneDismissed({ 'hfs#1': 'x' }, ts));
    for (const q of ['1', '#7', 'hfs#1', '404', 'nandu', 'arbol 1', 'x#5']) {
      const parsed = filter.parseQuery(q);
      each(`search ${q}`, (t) => [filter.matchTask(t, parsed), filter.highlightNumberRange(String(t.issue), t, parsed), filter.highlightRanges(t.title, parsed)]);
    }
    for (const f of ['waitingRequest', 'draftRequest', 'autoAppliedRequest', 'dangerRequest', 'awaitingTarget']) each(f, awaiting[f]);
    each('decide', (t) => (t.changeRequests ?? []).map((c) => [decide.askedPoints(c), decide.autoPoints(c), decide.needsDecision(t, c), awaiting.isCutShort(c)]));
    each('status', (t) => [status.isStoppedTask(t), band.appState(t), band.startBlocked(t)]);
    each('chats', (t) => [(t.chats ?? []).length, (t.chats ?? []).filter((c) => c.busy).length, (t.chats ?? []).filter((c) => c.pending && !c.closedAt).length]);
  }
  assert.ok(slimmed > RUNS, 'the fuzz does reduce tasks');
});

test('isLive flips: the reduced form appears exactly when nothing moves', () => {
  for (let seed = 1; seed <= RUNS; seed += 1) {
    const t = make(rng(seed)); const live = Boolean(t.chatBusy || t.running || t.pipelineRunning || t.stopping || t.pending || t.planning || t.moving || t.stack || t.qaBusy || t.demoBusy
      || t.awaitingYou.length || t.chats?.some((c) => c.busy || c.pending || c.running || c.blocked));
    assert.equal(Boolean(slimTask(t).slim), t.state === 'done' && !live, `seed ${seed}`);
  }
});

test('keepWhileStale: base from the stub, chats added and removed, inputs untouched, live forms replace', () => {
  let mixed = 0;
  for (let seed = 1; seed <= RUNS; seed += 1) {
    const r = rng(seed);
    const held = wire({ ...make(r), project: 'p', issue: 1 });
    const now = make(r); now.project = 'p'; now.issue = 1; now.state = 'done';
    const next = wire(slimTask(now));
    const h0 = structuredClone(held); const n0 = structuredClone(next);
    const [out] = hyd.applySnapshot([held], [next], new Set(['p#1']));
    assert.deepEqual([held, next], [h0, n0], `mutated, seed ${seed}`);
    if (!next.slim) { assert.deepEqual(out, next); continue; }
    mixed += 1;
    assert.equal(out.slim, undefined); assert.equal(out.stale, true);
    const KEPT = new Set(['phaseModels', 'branchStatus', 'lastLine', 'workPlan', 'existingWork', 'timing', 'chats', 'slim', 'stale']);
    for (const k of new Set([...Object.keys(next), ...Object.keys(out)])) if (!KEPT.has(k)) assert.deepEqual(out[k], next[k], `${k}, seed ${seed}`);
    if (held.chats) {
      const ids = new Set((next.chats ?? []).map((c) => c.id));
      assert.deepEqual(out.chats.map((c) => c.id), held.chats.map((c) => c.id).filter((id) => ids.has(id)), `seed ${seed}`);
      for (const c of out.chats) { const s = next.chats.find((x) => x.id === c.id); for (const k of ['title', 'busy', 'pending', 'closedAt']) assert.deepEqual(c[k], s[k], `${k}, seed ${seed}`); }
    }
    // A second reconnection over a stale copy keeps it, and a full copy ends it.
    const [twice] = hyd.applySnapshot([out], [next], new Set(['p#1']));
    assert.deepEqual(twice, out, `seed ${seed}`);
  }
  assert.ok(mixed > 1000);
});

test('a chat at rest in the stub is not left running or blocked in the copy kept on screen', () => {
  const chat = { id: 'a', title: 't', busy: true, pending: null, closedAt: null, running: { commands: 1 }, blocked: { code: 'not_authorised' }, activity: 'Bash' };
  const held = { project: 'p', issue: 1, state: 'done', chats: [chat] };
  const now = { ...held, chats: [{ ...chat, busy: false, running: null, blocked: null, activity: null }] };
  const [out] = hyd.applySnapshot([held], [wire(slimTask(now))], new Set(['p#1']));
  assert.deepEqual([out.chats[0].busy, out.chats[0].running, out.chats[0].blocked], [false, null, null]);
});

test('hydrator: random orders of snapshots, live tasks and answers settle on the server\'s state', async () => {
  const seqs = await web('taskSeq.js');
  for (let seed = 1; seed <= 1500; seed += 1) {
    const r = rng(seed); seqs.resetSeq();
    let seq = 1; let srv = { project: 'p', issue: 1, state: 'done', v: 0, chats: [{ id: 'c0' }] };
    let tasks = []; let wanted = new Set(['p#1']); const calls = []; let asks = 0;
    let h; const set = (ts) => { tasks = ts; h.sync(tasks, wanted); };
    h = hyd.createHydrator({ accept: seqs.noteTask, apply: (k, t) => set([t]), fetchOne: () => new Promise((res, rej) => { asks += 1; calls.push({ res, rej, a: { task: wire(srv), seq: ++seq } }); }) });
    const snap = () => { const s = ++seq; if (seqs.noteSnapshot(s)) set(hyd.applySnapshot(tasks, [wire(slimTask(srv))], wanted)); };
    snap();
    for (let i = 0; i < 12; i += 1) {
      const x = r();
      if (x < 0.3) srv = { ...srv, v: srv.v + 1, chatBusy: r() < 0.3, chats: Array.from({ length: Math.floor(r() * 3) + 1 }, (_, n) => ({ id: `c${n + Math.floor(r() * 2)}`, model: 'm' })) };
      if (x < 0.15) { const s = ++seq; if (seqs.noteTask('p#1', s)) set([wire(srv)]); } else if (x < 0.5) snap();
      else if (x < 0.8 && calls.length) { const c = calls.shift(); if (r() < 0.2) c.rej(new Error('net')); else c.res(c.a); await new Promise(setImmediate); }
      else if (x < 0.9) { wanted = new Set(wanted.size ? [] : ['p#1']); h.sync(tasks, wanted); }
    }
    wanted = new Set(['p#1']); snap();
    for (let i = 0; i < 20 && calls.length; i += 1) { const c = calls.shift(); c.res(c.a); await new Promise(setImmediate); }
    assert.ok(asks < 40); assert.equal(hyd.needsHydration(tasks[0]), false, `seed ${seed}`); assert.deepEqual(tasks[0], wire(srv), `seed ${seed}`);
  }
});
