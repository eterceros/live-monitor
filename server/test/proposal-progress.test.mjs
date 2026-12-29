// What the dialog is told while a proposal is being made: where it is, what is
// read, how long it takes, and the way out of one that stalled. No model and no
// `gh`: the session is a stub the test drives through `decideHooks`.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { store } from '../src/store.js';
import { settings } from '../src/settings.js';
import * as pipeline from '../src/pipeline.js';
import { DEFAULT_PROJECT_ID } from '../src/keys.js';
import { currentRunControl, registerSession, StoppedByUser } from '../src/stop.js';
import * as decide from '../src/decide.js';
import { progressHooks, relativeTarget, estimate, recordDuration, proposalTimingsFile, stampRequests, DEFAULT_ESTIMATE_MS } from '../src/proposalprogress.js';
import { claudeHooks, runClaude } from '../src/claude.js';
import { newRunControl, runWithControl } from '../src/stop.js';

settings.update({ autoStart: false });
progressHooks.everyMs = 20;
const WT = '/srv/hfsmon-test/wt';
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (what, ok) => {
  for (const end = Date.now() + 60_000; !ok(); await sleep(2)) assert.ok(Date.now() < end, `never happened: ${what}`);
};
const answer = { resultText: `<proposal>${JSON.stringify({ points: [{ summary: 'a change', suggestion: 'do', reason: 'r', quote: 'q' }] })}</proposal>` };

/** Every session started, held open until the test ends it. */
const sessions = [];
decide.decideHooks.hasWorktree = async () => true;
decide.decideHooks.diff = async () => null;
decide.decideHooks.query = (o) => new Promise((resolve, reject) => {
  const ctl = currentRunControl();
  // As `runClaude` does, the events arrive inside the session's run control.
  const s = { emit: (e) => runWithControl(ctl, () => o.onEvent(e)), end: (r = answer) => resolve(r), cut: false, partial: o.includePartialMessages };
  registerSession(ctl, () => { s.cut = true; reject(new StoppedByUser()); });
  sessions.push(s);
});

let n = 9900;
function request() {
  n += 1;
  const task = store.addTask({ number: n, title: `Task ${n}`, labels: [], url: `https://x/${n}`, closed: false }, DEFAULT_PROJECT_ID);
  Object.assign(task, { state: 'waiting_approval', classified: true, branch: `fix/${n}`, prNumber: n + 1000, worktreePath: WT });
  const cr = pipeline.registerChangeRequest(task, {
    reviewId: n, author: 'friend', url: 'u', body: 'Please rename foo.', needsPerson: true,
    risk: { level: 'safe', reasons: [] }, threadIds: [], comments: [], submittedAt: '2030-01-01',
  }, 'head');
  return { task, cr };
}
const started = async (count) => { while (sessions.length < count) await sleep(2); };
const seen = (cr) => cr.proposal.progress;
/** Emits what `act` emits and waits for the announcement that carries it: `at` is when the last event came. */
const announced = async (cr, act) => {
  await sleep(5);   // so that `at` cannot be the same millisecond
  const from = new Date().toISOString();
  act();
  await until('the announcement', () => seen(cr).at >= from);
};
const drain = async () => {
  for (const s of sessions) s.end();
  await decide.sessionsSettled();
  sessions.length = 0;
};

test('a target is relative to the worktree, on either kind of path, and never absolute', () => {
  assert.equal(relativeTarget('/srv/wt/src/a.js', '/srv/wt'), 'src/a.js');
  assert.equal(relativeTarget('c:\\Code\\WT\\src\\a.js', 'C:\\code\\wt'), 'src/a.js');
  assert.equal(relativeTarget('/etc/secret/passwd', '/srv/wt'), 'passwd');
  assert.equal(relativeTarget('D:\\other\\b.txt', 'C:\\code\\wt'), 'b.txt');
  assert.equal(relativeTarget('./src/**/*.js', '/srv/wt'), 'src/**/*.js');
});

test('the estimate is rough with no history, then the median of the last ten', () => {
  writeFileSync(proposalTimingsFile(), '[]');
  assert.deepEqual(estimate(), { estimateMs: DEFAULT_ESTIMATE_MS, estimateRough: true });
  for (const ms of [999_000, 999_000, 1, 2, 3, 4, 5, 6, 7, 8, 9, 100]) recordDuration(ms);
  assert.deepEqual(estimate(), { estimateMs: 6, estimateRough: false });
  writeFileSync(proposalTimingsFile(), '[]');
});

test('progress follows the session, is throttled with a last call, and is gone when ready', async () => {
  const { task, cr } = request();
  let touches = 0;
  const count = (t) => { if (t === task) touches += 1; };
  pipeline.pipelineHooks.review(task);
  assert.equal(cr.proposal.status, 'running');
  assert.equal(seen(cr).stage, 'changes');
  assert.ok(seen(cr).runningAt);
  assert.equal(seen(cr).estimateRough, true);
  await started(1);
  await until('the session begins', () => seen(cr).stage === 'code');

  progressHooks.everyMs = 200;
  store.on('task', count);
  const [s] = sessions;
  await announced(cr, () => {
    for (let i = 0; i < 30; i += 1) {
      s.emit({ kind: 'tool', id: `r${i}`, name: 'Read', args: { file_path: `${WT}/src/f${i % 3}.js` } });
      s.emit({ kind: 'tool_end', id: `r${i}`, ok: true });
    }
    s.emit({ kind: 'tool', id: 'g', name: 'Grep', args: { pattern: 'x'.repeat(200) } });
  });
  assert.ok(touches >= 1 && touches <= 2, `coalesced, got ${touches}`);
  assert.equal(seen(cr).filesRead, 3);
  assert.equal(seen(cr).activity.kind, 'search');
  assert.equal(seen(cr).activity.target.length, 80);
  await announced(cr, () => {
    s.emit({ kind: 'tool', id: 'l', name: 'Glob', args: { pattern: `${WT}/src/*.js` } });
    s.emit({ kind: 'text', text: 'Let me look further.' });
  });
  store.off('task', count);
  progressHooks.everyMs = 20;
  assert.deepEqual(seen(cr).activity, { kind: 'list', target: 'src/*.js' });
  assert.equal(seen(cr).stage, 'code', 'narration is not the answer');

  // A silent answer streaming: every piece is a sign of life, and the mark may be split.
  assert.equal(s.partial, true);
  const quiet = seen(cr).at;
  await announced(cr, () => s.emit({ kind: 'chunk', start: true, parentId: null, text: null }));
  assert.ok(seen(cr).at > quiet);
  await announced(cr, () => s.emit({ kind: 'chunk', parentId: 'sub', text: '<proposal>' }));
  assert.equal(seen(cr).stage, 'code', 'a subagent does not write the answer');
  let inherited = 'none';
  const look = () => { inherited = currentRunControl(); };
  store.on('task', look);
  await announced(cr, () => {
    s.emit({ kind: 'chunk', parentId: null, text: 'Done. <prop' });
    s.emit({ kind: 'chunk', parentId: null, text: 'osal>{' });
  });
  store.off('task', look);
  assert.equal(inherited, null, 'listeners run outside the session\'s control');
  assert.equal(seen(cr).stage, 'writing');
  await announced(cr, () => s.emit({ kind: 'tool', id: 'again', name: 'Grep', args: { pattern: 'x' } }));
  assert.equal(seen(cr).stage, 'writing', 'only forward');

  const [sent] = stampRequests(task.changeRequests);
  assert.ok(sent.proposal.progress.sentAt >= seen(cr).at);
  assert.equal(seen(cr).sentAt, undefined, 'stamped on what is sent, not kept');

  // An answer that cannot be read: the second attempt keeps counting.
  s.end({ resultText: 'nonsense' });
  await started(2);
  await until('the second attempt is announced', () => seen(cr).stage === 'code');
  assert.equal(seen(cr).activity, null);
  assert.equal(seen(cr).filesRead, 3);

  await drain();
  assert.equal(cr.proposal.status, 'ready');
  assert.equal(cr.proposal.progress, undefined);
  assert.equal(estimate().estimateRough, false);
});

test('the line is told, and a restart ends a stalled one or takes it out of the line', async () => {
  const all = [request(), request(), request(), request()];
  for (const { task } of all) pipeline.pipelineHooks.review(task);
  await started(2);
  await until('each one says where it is', () => all.every(({ cr }, i) => (i < 2 ? seen(cr).stage === 'code' : seen(cr).queueAhead === i - 2)));
  assert.deepEqual(all.map(({ cr }) => seen(cr).stage === 'queued'), [false, false, true, true]);
  assert.deepEqual([seen(all[2].cr).queueAhead, seen(all[3].cr).queueAhead], [0, 1]);
  assert.equal(seen(all[2].cr).runningAt, null);

  // Queued: it goes to the back of the line, once.
  const third = all[2];
  const before = third.cr.proposal;
  decide.requestProposal(third.task.issue, third.cr.reviewId, { restart: true });
  assert.notEqual(third.cr.proposal, before);
  await until('the line moves', () => seen(all[3].cr).queueAhead === 0 && seen(third.cr).queueAhead === 1);

  // Running: its session is cut, the slot is free at once, its late answer is ignored.
  const first = all[0];
  const old = sessions[0];
  const states = [];
  const watch = (t) => { if (t === first.task) states.push(first.cr.proposal?.status); };
  store.on('task', watch);
  const sent = decide.requestProposal(first.task.issue, first.cr.reviewId, { restart: true });
  store.off('task', watch);
  assert.ok(states.length && states.every((st) => st === 'running'), `no broadcast without a proposal: ${states}`);
  assert.ok(sent.proposal.progress.sentAt);
  assert.equal(old.cut, true);
  await started(3);
  old.emit({ kind: 'tool', id: 'late', name: 'Read', args: { file_path: `${WT}/late.js` } });
  old.end({ resultText: '<proposal>{"points":[{"summary":"stale","suggestion":"do"}]}</proposal>' });
  await sleep(60);
  assert.equal(first.cr.proposal.status, 'running');
  assert.equal(seen(first.cr).activity, null);
  assert.equal(first.task.chats?.[0]?.messages.filter((m) => m.board?.kind === 'prRequest').length ?? 0, 0, 'not announced before it is known');

  while (all.some(({ cr }) => cr.proposal.status === 'running')) {
    for (const s of sessions) s.end();
    await sleep(5);
  }
  await drain();
  for (const { cr } of all) assert.equal(cr.proposal.points[0].summary, 'a change');
});

test('one marked running that nobody is making is made again', async () => {
  const { task, cr } = request();
  cr.proposal = { status: 'running', language: 'es', points: [] };
  pipeline.pipelineHooks.review(task);
  await started(1);
  await drain();
  assert.equal(cr.proposal.status, 'ready');
});

test('one a restart cut waits for the look at the PR, and is made as it was asked', async () => {
  const { task, cr } = request();
  cr.proposalCut = { language: 'de', auto: false };
  await sleep(30);
  assert.equal(sessions.length, 0);
  pipeline.pipelineHooks.review(task);
  await started(1);
  assert.equal(cr.proposalCut, undefined);
  assert.equal(cr.proposal.language, 'de');
  assert.equal(cr.proposal.auto, false);
  await drain();
  assert.equal(cr.proposal.status, 'ready');
});

test('a request superseded mid-session has its session cut there and then, queued or running', async () => {
  const all = [request(), request(), request()];
  for (const { task } of all) pipeline.pipelineHooks.review(task);
  await started(2);
  for (const i of [2, 0]) {
    all[i].cr.status = 'superseded';
    store.touch(all[i].task);
    await sleep(5);
    assert.equal(all[i].cr.proposal, undefined);
  }
  assert.equal(sessions[0].cut, true);
  assert.equal(sessions[1].cut, false);
  await drain();
  assert.equal(all[1].cr.proposal.status, 'ready');
});

test('partial messages are asked of the SDK only when wanted, and reach the listener as chunks', async () => {
  const real = claudeHooks.query;
  const asked = [];
  const events = [];
  claudeHooks.query = ({ prompt, options }) => {
    asked.push(options.includePartialMessages);
    return (async function* () {
      const first = (await prompt[Symbol.asyncIterator]().next()).value;
      yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start' } };
      yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } };
      yield { type: 'result', subtype: 'success', result: 'hi', user_message_uuid: first.uuid };
    }());
  };
  try {
    const run = { cwd: process.cwd(), prompt: 'p', onEvent: (e) => events.push(e) };
    const result = await runClaude({ ...run, includePartialMessages: true });
    await runClaude(run);
    assert.equal(result.resultText, 'hi');
  } finally {
    claudeHooks.query = real;
  }
  assert.deepEqual(asked, [true, undefined]);
  assert.deepEqual(events.filter((e) => e.kind === 'chunk').slice(0, 2), [
    { kind: 'chunk', parentId: null, start: true, text: null },
    { kind: 'chunk', parentId: null, start: false, text: 'hi' },
  ]);
});

test('a request that moved on while it was read is not left running', async () => {
  const { task, cr } = request();
  pipeline.pipelineHooks.review(task);
  await started(1);
  cr.status = 'superseded';
  await drain();
  assert.equal(cr.proposal, undefined);
});
