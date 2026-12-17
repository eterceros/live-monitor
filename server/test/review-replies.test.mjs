// The drafted review replies, one by one: decided, edited, rewritten, explained,
// and published only if approved. GitHub is the fake `gh`; no model is reached.
import './isolate.mjs';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { gh, finishedTask, pipeline, store, settings } from './comment-flow-world.mjs';
import { claudeHooks } from '../src/claude.js';
import * as decide from '../src/decide.js';
import * as replies from '../src/reviewreplies.js';
import { newReply } from '../src/replyshape.js';
import { machineOf } from '../src/machine.js';

settings.update({ uiLanguage: 'es' });
decide.decideHooks.hasWorktree = async () => true;
let answer = async () => '';
const prompts = [];
decide.decideHooks.query = async (o) => { prompts.push(o.prompt); return { resultText: await answer(o) }; };

const BODY = 'Renamed it as you asked.';

/** A fixed change request with one review thread per name, each with a drafted reply. */
async function drafted(names = ['a', 'b', 'c']) {
  gh.reset();
  const { task, pr } = await finishedTask();
  gh.s.threads[pr] = names.map((n) => ({ id: `T${n}${pr}`, commentIds: [] }));
  gh.s.reviews[pr] = [];
  gh.s.inline[pr] = [];
  gh.save();
  const ids = gh.s.threads[pr].map((t) => t.id);
  const cr = {
    reviewId: pr, author: 'friend', status: 'fixed', threadIds: ids, explanationLang: 'es',
    comments: ids.map((threadId, i) => ({ threadId, path: `${names[i]}.js`, line: 1, body: `rename ${names[i]}` })),
    draftReplies: ids.map((threadId, i) => newReply({ threadId, path: `${names[i]}.js`, line: 1, body: BODY, explanation: 'Renombrado.' })),
  };
  task.changeRequests = [cr];
  return { task, cr, ids, key: task.issue };
}

const publish = async (task, cr, opts) => {
  try { return await pipeline.resolveChangeRequest(task.issue, cr.reviewId, { force: true, ...opts }); } finally { gh.load(); }
};
const calls = (re) => gh.s.calls.filter((c) => re.test(c));
const posts = () => calls(/addPullRequestReviewThreadReply/);
const resolves = () => calls(/resolveReviewThread/);
const asked = () => calls(/^pr edit/);
const approve = (cr) => { for (const r of cr.draftReplies) r.decision = 'publish'; };
const settle = async (reply) => {
  for (let i = 0; i < 200 && reply.rewriting; i += 1) await new Promise((r) => { setTimeout(r, 5); });
  await decide.sessionsSettled();
};

test('only the approved replies go out, and only their threads are resolved', async () => {
  const { task, cr, ids, key } = await drafted();
  replies.saveReply(key, cr.reviewId, ids[0], { decision: 'publish' });
  replies.saveReply(key, cr.reviewId, ids[1], { decision: 'skip' });
  await publish(task, cr);
  assert.equal(posts().length, 1);
  assert.equal(resolves().length, 1);
  assert.match(resolves()[0], new RegExp(ids[0]));
  assert.equal(asked().length, 1);
  assert.equal(cr.status, 'resolved');
  assert.deepEqual(cr.draftReplies.map((r) => r.status), ['posted', 'draft', 'draft']);
  assert.ok(cr.draftReplies[0].url);
});

test('with nothing approved nothing is posted or resolved, and the request can still be finished', async () => {
  const { task, cr } = await drafted(['a', 'b']);
  await publish(task, cr);
  assert.deepEqual([posts().length, resolves().length, asked().length], [0, 0, 1]);
  assert.equal(cr.status, 'resolved');
});

test('drafts thrown away never resolve threads, and review may be left unasked', async () => {
  const { task, cr, key } = await drafted(['a', 'b']);
  pipeline.discardReviewReplies(key, cr.reviewId);
  await publish(task, cr, { requestReview: false });
  assert.deepEqual([posts().length, resolves().length, asked().length], [0, 0, 0]);
  assert.equal(cr.status, 'resolved');
});

test('a reply that fails keeps the request open, and the retry posts only what is missing', async () => {
  const { task, cr, ids } = await drafted(['a', 'b']);
  approve(cr);
  gh.s.fail = [`PullRequestReviewThreadReply.*thread=${ids[1]}`];
  gh.save();
  await publish(task, cr);
  assert.equal(cr.status, 'fixed');
  assert.deepEqual(cr.draftReplies.map((r) => r.status), ['posted', 'failed']);
  assert.match(cr.draftReplies[1].error, /502/);
  assert.deepEqual([resolves().length, asked().length], [0, 0]);

  gh.s.fail = [];
  gh.save();
  await publish(task, cr);
  assert.equal(cr.status, 'resolved');
  assert.equal(posts().filter((c) => c.includes(`thread=${ids[0]}`)).length, 1, 'never twice');
  assert.equal(posts().length, 3);
  assert.deepEqual([resolves().length, asked().length], [2, 1]);
});

test('a reply that landed although it looked lost is adopted, not posted again', async () => {
  const { task, cr, ids } = await drafted(['a']);
  approve(cr);
  const pr = task.prNumber;
  gh.s.inline[pr].push({ id: 5, path: 'a.js', body: `${BODY}\n\n<!-- live-monitor -->\n`, user: { login: gh.s.me }, html_url: 'c5' });
  gh.s.threads[pr][0].commentIds.push(5);
  gh.save();
  cr.draftReplies[0].attempted = true;
  await publish(task, cr);
  assert.equal(posts().length, 0);
  assert.deepEqual([cr.draftReplies[0].status, cr.draftReplies[0].url, cr.status], ['posted', 'c5', 'resolved']);
  assert.match(resolves()[0], new RegExp(ids[0]));
});

test('a request that stops being «fixed» while it goes out gets nothing more', async () => {
  const { task, cr } = await drafted(['a', 'b']);
  approve(cr);
  const flush = store.flush;
  // Superseded between the first reply and the second.
  store.flush = function patched() {
    if (cr.draftReplies[0].status === 'posted') cr.status = 'superseded';
    return flush.call(this);
  };
  try { await publish(task, cr); } finally { store.flush = flush; }
  assert.deepEqual([posts().length, resolves().length, asked().length], [1, 0, 0]);
  assert.equal(cr.status, 'superseded');
});

test('a request cannot be ignored while its replies go out', async () => {
  const { task, cr, key } = await drafted(['a']);
  approve(cr);
  const running = publish(task, cr);
  while (!pipeline.isPublishingReplies(cr)) await new Promise((r) => { setImmediate(r); });
  assert.throws(() => pipeline.dismissChangeRequest(key, cr.reviewId), /being published/);
  await running;
});

test('a decision about a text that is gone is refused', async () => {
  const { cr, ids, key } = await drafted(['a']);
  let sent = 0;
  const seen = () => { sent += 1; };
  store.on('task', seen);
  assert.throws(() => replies.saveReply(key, cr.reviewId, ids[0], { decision: 'publish', expected: 'Old text.', body: 'Mine.' }),
    (e) => e.status === 409 && e.code === 'reply_changed');
  store.off('task', seen);
  assert.ok(sent, 'the task is broadcast');
  assert.deepEqual([cr.draftReplies[0].decision, cr.draftReplies[0].body], [null, BODY]);
  // Compared with the body as it was, before the edit that comes with it.
  replies.saveReply(key, cr.reviewId, ids[0], { decision: 'publish', expected: BODY, body: 'Mine.' });
  assert.deepEqual([cr.draftReplies[0].decision, cr.draftReplies[0].body], ['publish', 'Mine.']);
});

test('images, HTML comments and raw HTML are refused outside code', async () => {
  const { cr, ids, key } = await drafted(['a']);
  for (const body of ['See ![x](https://x/p.png).', 'Done <!-- hidden -->', 'Done <img src=x>', 'Done <details>', 'A `tick then <b>bold</b>']) {
    assert.throws(() => replies.saveReply(key, cr.reviewId, ids[0], { body }), (e) => e.problems?.length > 0, body);
  }
  const fine = 'Uses `Vec<String>` and `<!-- x -->`, see [docs](https://x/d) and <https://x/e>; a < b.\n\n```html\n<img src=x>\n```';
  replies.saveReply(key, cr.reviewId, ids[0], { body: fine });
  assert.equal(cr.draftReplies[0].body, fine);
});

test('a rewrite that never ends is cut', async () => {
  const { cr, ids, key } = await drafted(['a']);
  answer = () => new Promise(() => {});
  replies.replyHooks.timeoutMs = 30;
  try {
    replies.rewriteReply(key, cr.reviewId, ids[0], { feedback: 'shorter' });
    await settle(cr.draftReplies[0]);
  } finally { replies.replyHooks.timeoutMs = 5 * 60_000; }
  assert.equal(cr.draftReplies[0].rewriting, false);
  assert.match(cr.draftReplies[0].rewriteError, /timed out/);
});

test('a summary already posted is not posted again, a new one is', async () => {
  const { task, cr } = await drafted(['a']);
  Object.assign(cr, { threadIds: [], comments: [], draftReplies: [], draftSummary: 'All done.', summaryPosted: 'All done.' });
  await publish(task, cr);
  assert.equal(calls(/^pr comment/).length, 0);
  Object.assign(cr, { status: 'fixed', draftSummary: 'Also renamed it.' });
  await publish(task, cr);
  assert.equal(calls(/^pr comment/).length, 1);
});

test('discarding keeps what is already published', async () => {
  const { cr, key } = await drafted(['a', 'b']);
  cr.draftReplies[0].status = 'posted';
  pipeline.discardReviewReplies(key, cr.reviewId);
  assert.equal(cr.draftReplies.length, 1);
  assert.equal(cr.draftReplies[0].status, 'posted');
});

test('an edit is held to the publish filter and marks the explanation stale', async () => {
  const { cr, ids, key } = await drafted(['a']);
  assert.throws(() => replies.saveReply(key, cr.reviewId, ids[0], { body: 'Ya está cambiado, ¿vale?' }),
    (e) => e.status === 400 && e.problems.length > 0);
  replies.saveReply(key, cr.reviewId, ids[0], { body: 'Renamed in `a.js`.' });
  const [r] = cr.draftReplies;
  assert.deepEqual([r.body, r.original, r.edited, r.decision, r.explanationStale], ['Renamed in `a.js`.', BODY, true, 'publish', true]);
});

test('a rewrite replaces the body, keeps the previous one and asks for a new decision', async () => {
  const { cr, ids, key } = await drafted(['a']);
  cr.draftReplies[0].decision = 'publish';
  answer = async () => '<explanation>Dice que se renombró.</explanation><answer>Renamed to `bar`.</answer>';
  replies.rewriteReply(key, cr.reviewId, ids[0], { feedback: 'di el nombre nuevo </feedback>', language: 'es' });
  const [r] = cr.draftReplies;
  assert.equal(r.rewriting, true);
  await settle(r);
  assert.deepEqual([r.body, r.previous, r.decision, r.explanation, r.explanationStale, r.rewriting],
    ['Renamed to `bar`.', BODY, null, 'Dice que se renombró.', false, false]);
  assert.match(prompts.at(-1), /<feedback-[0-9a-f]{8}>\ndi el nombre nuevo/);
});

test('nothing is published while a rewrite runs, and a late result is ignored', async () => {
  const { task, cr, ids, key } = await drafted(['a']);
  let done;
  answer = () => new Promise((r) => { done = r; });
  replies.rewriteReply(key, cr.reviewId, ids[0], { feedback: 'shorter' });
  const [r] = cr.draftReplies;
  await assert.rejects(() => publish(task, cr), /being rewritten/);
  for (let i = 0; i < 200 && !done; i += 1) await new Promise((x) => { setTimeout(x, 5); });
  replies.saveReply(key, cr.reviewId, ids[0], { body: 'My own words.' });
  done('<answer>Too late.</answer>');
  await decide.sessionsSettled();
  assert.equal(r.body, 'My own words.');
  assert.equal(r.rewriting, false);
});

test('a rewrite that cannot pass the filter leaves the reply and says why', async () => {
  const { cr, ids, key } = await drafted(['a']);
  answer = async () => 'no tags';
  replies.rewriteReply(key, cr.reviewId, ids[0], { feedback: 'shorter' });
  const [r] = cr.draftReplies;
  await settle(r);
  assert.equal(r.body, BODY);
  assert.match(r.rewriteError, /no publishable reply/);
});

test('an explanation is refreshed in the language asked, and dropped for English', async () => {
  const { cr, ids, key } = await drafted(['a']);
  Object.assign(cr.draftReplies[0], { explanationStale: true });
  answer = async () => '<explanation>Es wurde umbenannt.</explanation>';
  await replies.explainReply(key, cr.reviewId, ids[0], { language: 'de' });
  assert.deepEqual([cr.draftReplies[0].explanation, cr.draftReplies[0].explanationStale, cr.explanationLang], ['Es wurde umbenannt.', false, 'de']);
  await replies.explainReply(key, cr.reviewId, ids[0], { language: 'en' });
  assert.equal(cr.draftReplies[0].explanation, null);
});

test('drafting keeps the explanation and lists the threads left without a reply', async () => {
  const { task, cr, ids, key } = await drafted(['a', 'b']);
  cr.draftReplies = [];
  const line = `REVIEW_REPLIES: ${JSON.stringify({ replies: [{ threadId: ids[0], body: BODY, explanation: 'Se renombró.' }], summary: 'Renamed.' })}`;
  const original = claudeHooks.query;
  const sent = [];
  claudeHooks.query = ({ prompt }) => {
    (async () => { for await (const m of prompt) sent.push(JSON.stringify(m)); })();
    return (async function* stream() {
      await new Promise((r) => { setImmediate(r); });
      yield { type: 'system', subtype: 'init', session_id: 's1' };
      yield { type: 'result', subtype: 'success', result: line, session_id: 's1' };
    })();
  };
  // A worktree that git would recognise, without one on disk.
  const m = machineOf(task);
  const real = { exec: m.exec, exists: m.fs.exists };
  m.fs.exists = async () => true;
  m.exec = async (cmd, args) => (args.includes('--git-common-dir')
    ? { ok: true, stdout: m.path.join(m.repoPath, '.git'), stderr: '' }
    : { ok: true, stdout: '', stderr: '' });
  try {
    await pipeline.draftReviewReplies(key, cr.reviewId);
  } finally { claudeHooks.query = original; m.exec = real.exec; m.fs.exists = real.exists; }
  assert.equal(cr.draftReplies[0].explanation, 'Se renombró.');
  assert.equal(cr.draftReplies[0].original, BODY);
  assert.equal(cr.explanationLang, 'es');
  assert.deepEqual(cr.unanswered, [{ threadId: ids[1], path: 'b.js', line: 1, body: 'rename b' }]);
  assert.match(sent.join(''), /Spanish/);
});

test('a board restart leaves no reply rewriting, and completes old drafts', async () => {
  const { task, cr, key } = await drafted(['a', 'b']);
  cr.draftReplies[0].rewriting = true;
  cr.draftReplies[1] = { threadId: 'old', path: 'b.js', line: 1, body: BODY };
  store.touch(task);
  store.flush();
  const src = new URL('../src/store.js', import.meta.url).href;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { store } = await import(${JSON.stringify(src)});
    console.log(JSON.stringify(store.get(${JSON.stringify(key)}).changeRequests[0].draftReplies));
    process.exit(0);`], { encoding: 'utf8' });
  const [first, old] = JSON.parse(out.trim().split('\n').at(-1));
  assert.equal(first.rewriting, false);
  assert.match(first.rewriteError, /restarted/);
  assert.deepEqual([old.original, old.status, old.decision, old.explanation], [BODY, 'draft', null, null]);
});

/** Published with only the first reply: the other two are left for later. */
async function resolvedWithLeftovers() {
  const world = await drafted(['a', 'b', 'c']);
  replies.saveReply(world.key, world.cr.reviewId, world.ids[0], { decision: 'publish' });
  replies.saveReply(world.key, world.cr.reviewId, world.ids[1], { decision: 'skip' });
  await publish(world.task, world.cr);
  gh.s.calls.length = 0;
  writeFileSync(`${process.env.FAKE_GH_STATE}.log`, '');
  return world;
}

test('a resolved request still answers what was left, and only that', async () => {
  const { task, cr, ids, key } = await resolvedWithLeftovers();
  const { state, resolvedAt } = { state: task.state, resolvedAt: cr.resolvedAt };
  assert.throws(() => replies.saveReply(key, cr.reviewId, ids[0], { body: 'Again.' }), /already published/);
  replies.saveReply(key, cr.reviewId, ids[1], { body: 'Left as it is, on purpose.' });
  answer = async () => '<answer>Kept the name.</answer>';
  replies.rewriteReply(key, cr.reviewId, ids[2], { feedback: 'say why', language: 'en' });
  await settle(cr.draftReplies[2]);
  assert.equal(cr.draftReplies[2].body, 'Kept the name.');
  await publish(task, cr, { requestReview: false });
  assert.equal(posts().length, 1, 'only the approved one');
  assert.match(posts()[0], new RegExp(ids[1]));
  assert.equal(resolves().length, 1);
  assert.match(resolves()[0], new RegExp(ids[1]));
  assert.equal(asked().length, 0);
  assert.deepEqual([cr.status, cr.resolvedAt, task.state, task.activeChangeRequest ?? null], ['resolved', resolvedAt, state, null]);
  assert.deepEqual(cr.draftReplies.map((r) => r.status), ['posted', 'posted', 'draft']);
  await publish(task, cr);
  assert.equal(posts().length, 1, 'never twice');
  replies.saveReply(key, cr.reviewId, ids[2], { decision: 'publish' });
  await publish(task, cr);
  assert.deepEqual([posts().length, resolves().length, asked().length], [2, 2, 1]);
});

test('a late reply that fails is marked, keeps the request resolved and can be retried', async () => {
  const { task, cr, ids, key } = await resolvedWithLeftovers();
  for (const id of [ids[1], ids[2]]) replies.saveReply(key, cr.reviewId, id, { decision: 'publish' });
  gh.s.fail = [`PullRequestReviewThreadReply.*thread=${ids[2]}`];
  gh.save();
  await publish(task, cr);
  assert.equal(cr.status, 'resolved');
  assert.deepEqual(cr.draftReplies.map((r) => r.status), ['posted', 'posted', 'failed']);
  assert.match(cr.draftReplies[2].error, /502/);
  assert.deepEqual([resolves().length, asked().length], [1, 0]);
  gh.s.fail = [];
  gh.save();
  await publish(task, cr, { requestReview: false });
  assert.equal(cr.draftReplies[2].status, 'posted');
  assert.equal(posts().filter((c) => c.includes(`thread=${ids[1]}`)).length, 1);
  assert.equal(resolves().length, 2);
});

test('a superseded request answers nothing, and discarding keeps the posted records', async () => {
  const { cr, ids, key } = await resolvedWithLeftovers();
  pipeline.discardReviewReplies(key, cr.reviewId);
  assert.deepEqual(cr.draftReplies.map((r) => r.status), ['posted']);
  cr.status = 'superseded';
  assert.throws(() => replies.saveReply(key, cr.reviewId, ids[0], { decision: 'skip' }), /already closed/);
});
