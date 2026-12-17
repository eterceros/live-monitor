// A small GitHub and two small models for the comment-flow scenarios. Not a test
// file of its own: the `comment-flow*.test.mjs` files import it after
// `isolate.mjs`.
//
// GitHub is a fake `gh` first on PATH (`fake-gh.mjs`)
// that answers from a JSON file and writes back what the board publishes, so a
// reply posted from the board is there for the next poll to read, exactly as on
// GitHub. Nothing here reaches the network or a model.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './teardown.mjs';
import { installFakeGh } from './fake-gh.mjs';
import { DEFAULT_PROJECT_ID } from '../src/keys.js';
import * as pipeline from '../src/pipeline.js';
import { store } from '../src/store.js';
import { settings } from '../src/settings.js';
import { judgeHooks } from '../src/commentjudge.js';
import { screenHooks } from '../src/riskscreen.js';
import { config } from '../src/config.js';
import { forgetRepoCache } from '../src/github.js';

export const PROJECT = DEFAULT_PROJECT_ID;
export const REPO = 'fake-owner/comment-flow';
export const ME = 'owner';

// The fake `gh`. Its state is one JSON file; every call is recorded.
const FAKE = String.raw`
const fs = require('node:fs');
const file = process.env.FAKE_GH_STATE;
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const line = args.join(' ');
fs.appendFileSync(file + '.log', JSON.stringify(line) + '\n');
let dirty = false;
const save = () => { if (!dirty) return; fs.writeFileSync(file + '.tmp' + process.pid, JSON.stringify(s)); fs.renameSync(file + '.tmp' + process.pid, file); };
const out = (v) => { save(); process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0); };
const fail = (m) => { process.stderr.write(m + '\n'); process.exit(1); };
for (const re of s.fail) if (new RegExp(re).test(line)) fail('HTTP 502 injected');
const slurp = args.includes('--slurp');
const list = (v) => out(slurp ? [v] : v);
const nextId = () => { dirty = true; s.seq += 1; return s.seq; };
const user = (login) => ({ login, type: /\[bot\]$/.test(login) ? 'Bot' : 'User' });
if (args[0] === 'auth') out('token');
if (args[0] === 'api' && args[1] === 'user') { if (s.loginFails) fail('HTTP 401'); out(s.me + '\n'); }
if (args[0] === 'api' && args[1] === 'graphql') {
  const q = args.find((a) => a.startsWith('query=')) ?? '';
  if (q.includes('addPullRequestReviewThreadReply')) {
    const thread = args.find((a) => a.startsWith('thread=')).slice(7);
    const body = args.find((a) => a.startsWith('body=')).slice(5);
    for (const [pr, threads] of Object.entries(s.threads)) {
      const t = threads.find((x) => x.id === thread);
      if (!t) continue;
      const rid = nextId();
      const id = nextId();
      s.reviews[pr].push({ id: rid, state: 'COMMENTED', body: '', user: user(s.me), submitted_at: s.clock, html_url: 'r' + rid });
      s.inline[pr].push({ id, pull_request_review_id: rid, path: 'a.js', line: 1, body, user: user(s.me), created_at: s.clock, updated_at: s.clock, html_url: 'c' + id });
      t.commentIds.push(id);
      out({ data: { addPullRequestReviewThreadReply: { comment: { url: 'c' + id } } } });
    }
    fail('no such thread');
  }
  if (q.includes('resolveReviewThread')) out({ data: {} });
  if (q.includes('node(id:')) {
    const thread = args.find((a) => a.startsWith('thread=')).slice(7);
    for (const [pr, threads] of Object.entries(s.threads)) {
      const t = threads.find((x) => x.id === thread);
      if (!t) continue;
      const nodes = (s.inline[pr] ?? []).filter((c) => t.commentIds.includes(c.id))
        .map((c) => ({ body: c.body, url: c.html_url, viewerDidAuthor: c.user.login === s.me }));
      out({ data: { node: { comments: { nodes } } } });
    }
    fail('no such thread');
  }
  const pr = (q.match(/pullRequest\(number: (\d+)\)/) ?? [])[1];
  out({ data: { repository: { pullRequest: { reviewThreads: { nodes: (s.threads[pr] ?? []).map((t) => ({ id: t.id, isResolved: false, comments: { nodes: t.commentIds.map((d) => ({ databaseId: d })) } })) } } } } });
}
if (args[0] === 'api') {
  const p = args[1];
  let m;
  if ((m = p.match(/issues\/(\d+)\/comments$/))) list(s.issues[m[1]] ?? []);
  if ((m = p.match(/pulls\/(\d+)\/comments$/))) list(s.inline[m[1]] ?? []);
  if ((m = p.match(/pulls\/(\d+)\/reviews$/))) list(s.reviews[m[1]] ?? []);
  if ((m = p.match(/collaborators\/([^/]+)\/permission$/))) {
    const level = s.perms[decodeURIComponent(m[1])] ?? 'read';
    if (level === 'FAIL') fail('HTTP 502');
    out(level + '\n');
  }
  if ((m = p.match(/^orgs\/([^/]+)\/members$/))) {
    if (s.failOrgs) fail('HTTP 403');
    out((s.orgs[m[1]] ?? []).join('\n') + '\n');
  }
}
if (args[0] === 'pr' && args[1] === 'view') out({ reviewDecision: s.decision[args[2]] ?? null, headRefOid: 'head-' + args[2] });
if (args[0] === 'pr' && args[1] === 'comment') {
  const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
  const id = nextId();
  (s.issues[args[2]] ??= []).push({ id, body, user: user(s.me), html_url: 'c' + id, created_at: s.clock, updated_at: s.clock });
  out('https://github.com/x/pull/' + args[2] + '#issuecomment-' + id + '\n');
}
if (args[0] === 'pr' && args[1] === 'edit') out('');
fail('fake gh: unknown call ' + line);
`;

const bin = tempDir('hfsmon-cflow-gh-');
const stateFile = path.join(bin, 'state.json');
installFakeGh(bin, FAKE);
process.env.FAKE_GH_STATE = stateFile;
config.github.repo = REPO;
forgetRepoCache();

// Comments happen in a future the baseline (set to the real now) never reaches.
const T0 = Date.now() + 24 * 3600_000;
export const at = (minute) => new Date(T0 + minute * 60_000).toISOString();

export const gh = {
  s: null,
  reset(over = {}) {
    this.s = {
      me: ME, loginFails: false, failOrgs: false, fail: [], seq: 1000, clock: at(0),
      issues: {}, inline: {}, reviews: {}, threads: {}, decision: {}, perms: {}, orgs: {}, ...over,
    };
    rmSync(`${stateFile}.log`, { force: true });
    this.save();
  },
  save() { writeFileSync(stateFile, JSON.stringify(this.s)); },
  load() {
    this.s = JSON.parse(readFileSync(stateFile, 'utf8'));
    this.s.calls = existsSync(`${stateFile}.log`) ? readFileSync(`${stateFile}.log`, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  },
  /** A comment in the conversation of an issue or a PR. */
  comment(number, author, body, minute, extra = {}) {
    this.s.seq += 1;
    const c = { id: this.s.seq, body, user: { login: author, type: /\[bot\]$/.test(author) ? 'Bot' : 'User' }, html_url: `u${this.s.seq}`, created_at: at(minute), updated_at: at(minute), ...extra };
    (this.s.issues[number] ??= []).push(c);
    this.save();
    return c;
  },
  edit(number, id, body, minute) {
    const c = this.s.issues[number].find((x) => x.id === id);
    c.body = body;
    c.updated_at = at(minute);
    this.save();
  },
  remove(number, id) {
    this.s.issues[number] = this.s.issues[number].filter((x) => x.id !== id);
    this.save();
  },
  /** A formal review asking for changes, with one inline comment in its own thread. */
  review(pr, author, body, minute, inline = 'rename this') {
    this.s.seq += 1;
    const rid = this.s.seq;
    this.s.seq += 1;
    const cid = this.s.seq;
    (this.s.reviews[pr] ??= []).push({ id: rid, state: 'CHANGES_REQUESTED', body, user: { login: author, type: /\[bot\]$/.test(author) ? 'Bot' : 'User' }, submitted_at: at(minute), commit_id: 'c0', html_url: `r${rid}` });
    (this.s.inline[pr] ??= []).push({ id: cid, pull_request_review_id: rid, path: 'a.js', line: 1, body: inline, user: { login: author, type: 'User' }, created_at: at(minute), updated_at: at(minute), html_url: `c${cid}` });
    (this.s.threads[pr] ??= []).push({ id: `T${cid}`, commentIds: [cid] });
    this.s.decision[pr] = 'CHANGES_REQUESTED';
    this.save();
    return rid;
  },
  writes() { return this.s.calls.filter((c) => /^pr comment|addPullRequestReviewThreadReply|^pr edit/.test(c)); },
};
gh.reset();

// The risk screen: a careful reader that flags what it is shown whole. Split in
// two, the instruction below reads as two harmless sentences.
export const screened = [];
screenHooks.query = async ({ prompt }) => {
  const text = prompt.match(/<text-[0-9a-f]{8}>\n([\s\S]*?)\n<\/text-/)?.[1] ?? '';
  screened.push(text);
  const harmful = (/setup\.sh/.test(text) && /\bbash\b/.test(text)) || /~\/\.ssh|GITHUB_TOKEN/.test(text);
  return { resultText: JSON.stringify(harmful ? { risk: 'harmful', reasons: ['exfiltration'], quote: 'setup.sh' } : { risk: 'none', reasons: [], quote: '' }) };
};
export const screenSays = { down: false };
const realScreen = screenHooks.query;
screenHooks.query = async (o) => (screenSays.down ? Promise.reject(new Error('quota')) : realScreen(o));

// The judge: thanks are thanks; a change stays open until a reply says it was done.
export const judged = [];
export const judgeSays = { down: false };
judgeHooks.query = async ({ prompt }) => {
  if (judgeSays.down) throw new Error('quota');
  const asked = prompt.match(/<comments-[0-9a-f]{8}>\n([\s\S]*?)\n<\/comments-/)?.[1] ?? '';
  const replies = prompt.match(/<replies-[0-9a-f]{8}>\n([\s\S]*?)\n<\/replies-/)?.[1] ?? '';
  judged.push({ asked, replies });
  const bodies = asked.split(/\n(?=\[[0-9a-f]{12}\] comment by)/).filter((b) => /comment by/.test(b));
  const done = /\b(done|fixed|renamed|will not|won't)\b/i.test(replies);
  const points = bodies.map((b) => (/thank|lgtm|looks good/i.test(b)
    ? { summary: 'thanks', kind: 'ack', open: false }
    : { summary: 'change', kind: 'change', open: !done }));
  return { resultText: JSON.stringify({ points: points.length ? points : [{ summary: 'x', kind: 'other', open: !done }] }) };
};

// No real work: a fix "runs" by recording the brief it would have been given.
export const fixes = [];
pipeline.pipelineHooks.runChangeRequest = async (task, cr) => {
  fixes.push({ issue: task.issue, reviewId: cr.reviewId, brief: pipeline.changeRequestSection(cr) });
  cr.status = 'fixed';
  task.phase = null;
  store.setState(task, 'waiting_approval');
};
pipeline.pipelineHooks.run = async () => {};

settings.update({ autoStart: false, commentAuthors: ['friend'] });

let n = 7700;
/** A finished task with PR `pr` waiting for approval, already looked at once (the baseline). */
export async function finishedTask(over = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `Task ${n}`, labels: [], url: `https://x/${n}`, closed: false }, PROJECT);
  const pr = n + 10_000;
  Object.assign(task, {
    state: 'waiting_approval', classified: true, branch: `fix/${n}`, prNumber: pr,
    worktreePath: '/nonexistent/hfsmon-test/worktrees/cflow', ...over,
  });
  gh.s.reviews[pr] ??= [];
  gh.s.inline[pr] ??= [];
  gh.s.issues[pr] ??= [];
  gh.save();
  await poll(task);
  return { task, pr };
}

/** One look of the poll: reviews, then comments. */
export async function poll(task) {
  gh.save();
  try { return await pipeline.checkChangeRequests(task); } finally { gh.load(); }
}

export const requests = (task) => task.changeRequests ?? [];
export const waiting = (task) => requests(task).filter((c) => c.status === 'pending' && !c.answeredAt && !c.quiet);

/** The person activates the request, presses start and waits for the fix. */
export async function attend(task, reviewId, opts = {}) {
  pipeline.setActiveChangeRequest(task.issue, reviewId, opts);
  pipeline.startChangeRequest(task.issue, { force: true });
  const cr = requests(task).find((c) => c.reviewId === reviewId);
  for (let i = 0; i < 100 && cr.status !== 'fixed'; i += 1) await new Promise((r) => { setTimeout(r, 5); });
  while (pipeline.isRunning(task.issue)) await new Promise((r) => { setTimeout(r, 5); });
  return cr;
}

/** What `draftReviewReplies` leaves on the card, then «Publish» from the board. */
export async function publish(task, reviewId, summary, minute) {
  const cr = requests(task).find((c) => c.reviewId === reviewId);
  cr.draftSummary = summary;
  cr.draftReplies = (cr.comments ?? []).filter((c) => c.threadId).map((c) => ({ threadId: c.threadId, path: c.path, line: c.line, body: summary, decision: 'publish' }));
  cr.draftedAt = new Date().toISOString();
  gh.s.clock = at(minute);
  gh.save();
  try { return await pipeline.resolveChangeRequest(task.issue, reviewId, { force: true }); } finally { gh.load(); }
}

/** A board restart: the task as it was written to disk. */
export function restart(task) {
  const copy = JSON.parse(JSON.stringify(task));
  for (const k of Object.keys(task)) delete task[k];
  Object.assign(task, copy);
}

export { pipeline, store, settings };
