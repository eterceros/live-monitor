// The world of the `rewrite-*.test.mjs` files: «Rebase + squash» and the sync
// that rebases. Importing it registers the hooks; each test file is a process of
// its own, with its own seed repositories and data directory.
import './isolate.mjs';
import { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, cpSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempDir } from './teardown.mjs';

process.env.HFSMON_NO_AUTOSTART = '1';

export const wt = await import('../src/worktree.js');
const { LocalMachine } = await import('../src/machine.js');
export const { store } = await import('../src/store.js');
const { settings } = await import('../src/settings.js');
export const { saveProjects } = await import('../src/projects.js');
export const { keyOf } = await import('../src/keys.js');
export const pipeline = await import('../src/pipeline.js');
export const { conflictHooks, pushGate, bringMain, isPublished, carryMarks } = pipeline;
export const { checkRewrite, draftRewriteMessage, runRewrite, rewriteHooks } = await import('../src/rewrite.js');
export const msg = await import('../src/squashmessage.js');

// Real git throughout: a local bare origin, the project's checkout, a worktree
// of it per task, and a second clone that plays everybody else.
export const M = new LocalMachine('test');
export let n = 9900;

// Git's own configuration for every process here, the board's included: no signing, no CRLF.
const home = tempDir('hfsmon-rewrite-seed-');
process.env.GIT_CONFIG_GLOBAL = path.join(home, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Me\n\temail = me@example.com\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n');
const run = (args, cwd) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

// Built once and copied: spawning git is what these files spend their time on.
{
  const at = (d) => path.join(home, d);
  mkdirSync(at('origin.git'));
  run(['init', '--bare', '.'], at('origin.git'));
  run(['clone', '../origin.git', 'repo'].map((a) => (a === '../origin.git' ? at('origin.git') : a)), home);
  writeFileSync(path.join(at('repo'), 'shared.txt'), 'one\ntwo\nthree\n');
  writeFileSync(path.join(at('repo'), 'fixture.txt'), 'generated\n');
  run(['add', '.'], at('repo'));
  run(['commit', '-m', 'seed'], at('repo'));
  run(['push', '-u', 'origin', 'main'], at('repo'));
  run(['clone', at('origin.git'), 'other'], home);
  for (const d of ['repo', 'other']) run(['remote', 'set-url', 'origin', '../origin.git'], at(d));
  run(['config', 'user.name', 'Other'], at('other'));
  run(['config', 'user.email', 'other@example.com'], at('other'));
}

/** The projects of the running test: a test can have more than one world. */
export let projects = [];
export function world({ branchFile = 'mine.txt', commits = ['feat: one', 'fix: two\n\nWhy two.', 'fix: three'] } = {}) {
  n += 1;
  const root = tempDir('hfsmon-rewrite-');
  const at = (d) => path.join(root, d);
  const git = (args, cwd = at('wt')) => run(args, cwd);
  for (const d of ['origin.git', 'repo', 'other']) cpSync(path.join(home, d), at(d), { recursive: true });
  const write = (dir, f, text) => { mkdirSync(path.dirname(path.join(at(dir), f)), { recursive: true }); writeFileSync(path.join(at(dir), f), text); };
  const branch = `fix/${n}-thing`;
  git(['worktree', 'add', '-b', branch, at('wt'), 'origin/main'], at('repo'));
  const w = {
    root, branch, git, wt: at('wt'), origin: at('origin.git'),
    write: (f, text) => write('wt', f, text),
    read: (f) => readFileSync(path.join(at('wt'), f), 'utf8'),
    commit: (m, f, text) => { write('wt', f, text); git(['add', f]); git(['commit', '-m', m]); return git(['rev-parse', 'HEAD']); },
    mainMoves: (f, text) => { git(['checkout', 'main'], at('other')); write('other', f, text); git(['add', '.'], at('other')); git(['commit', '-m', `main: ${f}`], at('other')); git(['push', 'origin', 'main'], at('other')); git(['fetch', 'origin']); },
    outsiderPushes: () => { git(['fetch', 'origin'], at('other')); git(['checkout', '-B', branch, `origin/${branch}`], at('other')); write('other', 'theirs.txt', 'x\n'); git(['add', '.'], at('other')); git(['commit', '-m', 'their work'], at('other')); git(['push', 'origin', branch], at('other')); return git(['rev-parse', 'HEAD'], at('other')); },
    push: () => git(['push', '-u', 'origin', branch]),
    head: () => git(['rev-parse', 'HEAD']),
    remote: () => git(['ls-remote', 'origin', `refs/heads/${branch}`]).split(/\s/)[0] || null,
    own: () => Number(git(['rev-list', '--count', 'origin/main..HEAD'])),
    merges: () => Number(git(['rev-list', '--merges', '--count', 'HEAD'])),
    main: () => git(['rev-parse', 'origin/main']),
    status: () => git(['status', '--porcelain']),
    backups: () => git(['for-each-ref', '--format=%(objectname)', `refs/board-backup/${branch}/`]).split('\n').filter(Boolean),
  };
  commits.forEach((m, i) => w.commit(m, branchFile, `${branchFile === 'shared.txt' ? 'one\nMINE' : 'mine'} ${i}\nthree\n`));
  const project = `p${n}`;
  projects.push({ id: project, name: project, repo: `o/${project}`, repoPath: at('repo'), worktreeRoot: root, baseBranch: 'main', assignee: 'me', reviewer: null, overrides: { e2e: null, stack: null } });
  saveProjects(projects);
  w.task = store.addTask({ number: n, title: 'The thing', labels: [], url: `https://x/${n}`, closed: false }, project);
  Object.assign(w.task, { state: 'pr_draft', branch, worktreePath: at('wt') });
  w.task.chats[0].sessionId = 's';
  w.publish = () => { w.push(); w.task.prNumber = 5; w.task.prs = [{ number: 5, state: 'DRAFT', url: 'u' }]; };
  w.run = async (body = {}) => { const c = await checkRewrite(w.task); return runRewrite(w.task, { message: c.message, head: c.head, remoteSha: c.remoteSha, confirmPublished: true, ...body }); };
  return w;
}

const real = { ...rewriteHooks };
const realConflict = { ...conflictHooks };
export const realHeld = pushGate.held;
before(() => settings.update({ autoStart: false }));
beforeEach(() => {
  projects = [];
  // A conflict left by an earlier test, whose project is gone, would stop the tick before it reaches this one's.
  for (const t of store.all()) t.branchStatus = null;
  Object.assign(rewriteHooks, real, { openPrsInto: async () => [], currentLogin: async () => 'me' });
  Object.assign(conflictHooks, realConflict, {
    getIssue: async (issue) => ({ number: issue, title: 'Issue', body: 'x' }), testPhase: async () => {},
  });
});
after(() => { pushGate.held = realHeld; Object.assign(rewriteHooks, real); Object.assign(conflictHooks, realConflict); saveProjects([]); });
export const settled = async (task) => {
  // Dozens of git processes: on a busy Windows machine that is minutes, not seconds.
  const until = Date.now() + 10 * 60_000;
  while (Date.now() < until && task.state === 'resolving_conflicts') await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 50));
};
export const refusedWith = (code) => (e) => { assert.equal(e.code, code, e.message); assert.equal(e.status, 409); return true; };
/** A session that resolves `shared.txt` with a rebase, as the prompt asks. */
export const resolver = (w, { finish = true, text = 'one\nBOTH\nthree\n' } = {}) => async (o) => {
  w.prompt = o.prompt;
  try { w.git(['rebase', 'origin/main']); } catch { /* it stops at the conflict */ }
  w.write('shared.txt', text);
  if (finish) { w.git(['add', 'shared.txt']); w.git(['-c', 'core.editor=true', 'rebase', '--continue']); }
  return { ok: true, resultText: 'Done.\n- `shared.txt`: kept both', sessionId: 's', toolCounts: {} };
};
