import { machineFor, requireProject } from './machine.js';
import { shared } from './inflight.js';
import { assertPushIdentity } from './gh-account.js';
import { fetchRetry, gitError } from './gitfetch.js';
import { withStaleLockRecovery } from './stalelock.js';
import { canTrash, moveToTrash, reapTrash, clearHeavyDirs, trashHooks } from './trash.js';

/**
 * Git on a task's worktree. Every function takes the `Machine` the worktree
 * lives on first: the same `git rev-parse` runs here for a local task and on
 * the dev box for a remote one, and the path arithmetic follows that machine's
 * conventions (`machine.path`), not this process's.
 */

const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'in', 'on', 'for', 'to', 'and', 'or', 'is', 'are',
  'with', 'when', 'not', 'does', 'should', 'from', 'that', 'this', 'via',
  'el', 'la', 'los', 'las', 'de', 'del', 'en', 'un', 'una', 'y', 'o', 'que',
  'con', 'para', 'por', 'no', 'se', 'al', 'es',
]);

/**
 * Branch convention (HeliosSoftware/hfs, CONTRIBUTING.md): `<type>/<number>-<slug>`.
 * `fix/` when the issue is labeled `bug`, `feat/` otherwise (the default).
 * Slug: 2-4 lowercase hyphenated words from the title — the subject, not the symptom.
 */
export function deriveBranchName(issue) {
  const type = issue.labels.includes('bug') ? 'fix' : 'feat';
  const words = issue.title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w))
    .slice(0, 4);
  const slug = words.length >= 2 ? words.join('-') : 'fix';
  return `${type}/${issue.number}-${slug}`;
}

/**
 * Branches that belong to an issue: the segment after the type prefix starts
 * with the number. Handles the multi-issue form too (`fix/765-790-791-slug`),
 * where the leading numbers are joined with hyphens.
 */
export function branchBelongsToIssue(branch, issueNumber) {
  const name = branch.replace(/^origin\//, '');
  const tail = name.includes('/') ? name.slice(name.indexOf('/') + 1) : name;
  const leading = tail.match(/^(\d+(?:-\d+)*)(?:[-_/]|$)/);
  if (!leading) return false;
  return leading[1].split('-').includes(String(issueNumber));
}

// Classifying a backlog asks about every issue in a row; fetching and listing
// refs once per issue would mean dozens of `git fetch` calls per poll. Branches
// are what GitHub knows about, so the local clone is enough to ask.
const BRANCH_TTL_MS = 60_000;

/**
 * One entry per project, not one list. The cache is filled from a project's
 * own checkout, and a second project's branches are simply not in the first
 * one's — a shared list would answer `fix/12-...` for an issue of a repository
 * that never had that branch, and the pipeline would adopt it.
 *
 * @type {Map<string, {at: number, list: string[]}>}
 */
const branchCaches = new Map();

const EMPTY = { at: 0, list: [] };

/**
 * Every local and remote branch of a project, cached for a minute.
 *
 * @param {{force?: boolean, project: string}} opts `project` is required.
 * @returns {Promise<string[]>}
 */
export async function listAllBranches({ force = false, project } = {}) {
  requireProject(project, 'listAllBranches');
  const cached = branchCaches.get(project) ?? EMPTY;
  if (!force && Date.now() - cached.at < BRANCH_TTL_MS) return cached.list;
  if (!force) {
    // A forced fetch under way is at least as fresh as what this call wants.
    return branchInflight.get(`${project}:force`)
      ?? shared(branchInflight, project, () => fetchBranches(project));
  }
  // Forced: wait for an unforced one under way (its fetch may predate the
  // caller's wish), then fetch; identical forced calls share one promise.
  return shared(branchInflight, `${project}:force`, async () => {
    const plain = branchInflight.get(project);
    if (plain) await plain.catch(() => {});
    return fetchBranches(project);
  });
}

const branchInflight = new Map();   // project | project:force -> in-flight fetch

/** Brings origin's refs up to date from a worktree. Null, or why it could not. */
export async function fetchOrigin(machine, cwd) {
  const r = await withStaleLockRecovery(machine, cwd, (env) => fetchRetry(() => machine.exec('git', ['fetch', 'origin', '--prune'], {
    cwd, timeoutMs: 3 * 60 * 1000, env: { ...env, GIT_TERMINAL_PROMPT: '0' },
  })));
  return r.ok ? null : gitError(r) || 'git fetch failed';
}

async function fetchBranches(project) {
  const cached = branchCaches.get(project) ?? EMPTY;
  const m = machineFor('local', project);
  const repo = m.repoPath;
  await withStaleLockRecovery(m, repo, (env) => m.exec('git', ['fetch', 'origin', '--prune'], { cwd: repo, env, timeoutMs: 3 * 60 * 1000 }));
  const r = await m.exec('git', [
    'for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin',
  ], { cwd: repo, timeoutMs: 60_000 });
  if (!r.ok) return cached.list;
  const fresh = {
    at: Date.now(),
    list: r.stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.endsWith('/HEAD')),
  };
  branchCaches.set(project, fresh);
  return fresh.list;
}

/**
 * Local + remote branches already claiming this issue number, in one project.
 *
 * @param {number} issueNumber
 * @param {{project: string}} opts `project` is required.
 * @returns {Promise<string[]>}
 */
export async function findBranchesForIssue(issueNumber, { project } = {}) {
  requireProject(project, 'findBranchesForIssue');
  const all = await listAllBranches({ project });
  return all.filter((b) => branchBelongsToIssue(b, issueNumber));
}

/**
 * True only for a real linked worktree of the configured project. A stored path
 * that is merely *a directory* must not be handed to a Claude session: with no
 * repo under it, the session cheerfully clones one to get its bearings.
 */
export async function isProjectWorktree(machine, wtPath) {
  const common = await commonGitDir(machine, wtPath);
  return common !== null && machine.samePath(common, machine.path.join(machine.repoPath, '.git'));
}

/**
 * The `.git` this directory answers to, or null when it answers to none. Null
 * is the interesting answer: it means the path is a plain directory that no
 * repository claims, which is what a half-removed worktree leaves.
 */
async function commonGitDir(machine, wtPath) {
  if (!wtPath || !(await machine.fs.exists(wtPath))) return null;
  const r = await machine.exec('git', [RO, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: wtPath });
  if (!r.ok) return null;
  return r.stdout.trim();
}

/**
 * The base branch when a caller does not say. Callers that know the project
 * pass `baseBranchOf(task.project)` as `base`; this only keeps the positional
 * signatures working for code written before projects had their own.
 */
export const DEFAULT_BASE = 'main';

/**
 * Why a worktree cannot be cut from the project's base branch, as something the
 * card can explain instead of git's own words. `code` is one of `empty_repo`,
 * `base_missing`, `remote_empty`, `no_remote`; `info` is `{ base, remoteHeads? }`.
 * Both travel to the task (`errorCode` / `errorInfo`) and the message is Spanish.
 */
export class RepoStateError extends Error {
  constructor(code, info, message) {
    super(message);
    this.name = 'RepoStateError';
    this.code = code;
    this.info = info;
  }
}

/** The git-check-ref-format subset the registry applies to branch names. */
export function isSafeBranchName(v) {
  // A leading `+` would make `push origin +<base>` a force push; a lone `@` is HEAD.
  return typeof v === 'string' && v !== '' && v !== '@'
    && !/^-|^\+|^\/|\/\/|\.\.|[\s~^:?*[\\\x00-\x1f\x7f]|\/$|\.$|\.lock$|@\{/.test(v);
}

const REMOTE_PREFIX = 'refs/remotes/origin/';

/**
 * What the project checkout has: any local branch, whether `origin` exists, and
 * the heads `origin` has as of the last fetch. Read-only, no network.
 */
async function repoRefs(machine) {
  const repo = machine.repoPath;
  const [local, remotes, remote] = await Promise.all([
    machine.exec('git', ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/heads'], { cwd: repo }),
    machine.exec('git', ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'], { cwd: repo }),
    machine.exec('git', ['remote'], { cwd: repo }),
  ]);
  const remoteHeads = remotes.ok
    ? remotes.stdout.split(/\r?\n/).map((s) => s.trim())
      .filter((s) => s.startsWith(REMOTE_PREFIX) && s !== `${REMOTE_PREFIX}HEAD`)
      .map((s) => s.slice(REMOTE_PREFIX.length))
    : [];
  return {
    // A failed read is "unknown", never "empty": the caller must not act on it.
    known: local.ok && remotes.ok && remote.ok,
    hasLocal: local.ok && local.stdout.trim() !== '',
    hasOrigin: remote.ok && remote.stdout.split(/\r?\n/).some((s) => s.trim() === 'origin'),
    remoteHeads,
  };
}

/**
 * Names what is wrong when a worktree could not be cut from `origin/<base>`, or
 * returns null when the problem is something else (the caller keeps git's own
 * message). Emptiness is "no branch of any kind, here or on origin" — not "HEAD
 * fails": an orphan HEAD in a repository with branches is not an empty one.
 */
export async function classifyRepoState(machine, base) {
  const { known, hasLocal, hasOrigin, remoteHeads } = await repoRefs(machine);
  if (!known) return null;
  const info = { base, remoteHeads };
  if (!hasOrigin) {
    return new RepoStateError('no_remote', { base },
      'El repositorio no tiene remoto origin: añádelo con git remote add origin <url>');
  }
  if (remoteHeads.length === 0) {
    return hasLocal
      ? new RepoStateError('remote_empty', { base },
        `El remoto origin está vacío, pero el repositorio local tiene commits: súbelos a mano con «git push -u origin ${base}» y reintenta.`)
      : new RepoStateError('empty_repo', { base },
        'El repositorio está vacío: no tiene ningún commit, y sin una rama base no se pueden crear worktrees ni abrir PRs.');
  }
  if (!remoteHeads.includes(base)) {
    return new RepoStateError('base_missing', info,
      `La rama base «${base}» no existe en origin. Ramas del remoto: ${remoteHeads.join(', ')}. Corrige la rama base del proyecto.`);
  }
  return null;
}

/**
 * Refuses to go on without the project checkout, before any directory is made:
 * otherwise a stray `<folder>-wt` is left behind and git, started in a missing
 * directory, fails as `spawn git ENOENT`.
 */
async function assertCheckoutPresent(machine) {
  if (await machine.fs.exists(machine.path.join(machine.repoPath, '.git'))) return;
  throw Object.assign(
    new Error(`checkout missing at ${machine.repoPath} on ${machine.name}: there is no git checkout to cut a worktree from`),
    { code: 'checkout_missing' },
  );
}

/**
 * Creates a linked worktree of the project checkout at `<worktreeRoot>/<flat>`,
 * on a new branch cut from origin/<base> (never from the possibly-stale local
 * base branch). The folder name is the branch with `/` flattened to `-` — cosmetic;
 * the branch itself keeps the real `<type>/<number>-<slug>` convention.
 */
export async function createWorktree(machine, branch, { onLine, adopt = false, base = DEFAULT_BASE } = {}) {
  const repo = machine.repoPath;
  const wtPath = worktreePathFor(machine, branch);

  await assertCheckoutPresent(machine);
  await machine.fs.mkdir(machine.worktreeRoot);

  if (await machine.fs.exists(wtPath)) {
    // Only reuse it if it really is one. A leftover directory — git removes the
    // worktree but leaves the folder when something untracked survives, as the
    // stray `nul` did in fix-942 — would otherwise be handed to a Claude session
    // as a checkout, and a session with no repo under it clones one to get its
    // bearings. That mistake once cost 1.9 GB.
    if (await isProjectWorktree(machine, wtPath)) {
      onLine?.(`worktree already exists, reusing it: ${wtPath}`);
      return wtPath;
    }
    throw new Error(`${wtPath} exists but is not a worktree of this project: delete it by hand and try again`);
  }

  const fetch = await withStaleLockRecovery(machine, repo, (env) => machine.exec('git', ['fetch', 'origin'], { cwd: repo, env, onLine }), { onLine });
  if (!fetch.ok) {
    // No `origin` at all makes the fetch fail; say that instead of git's text.
    const state = await classifyRepoState(machine, base);
    if (state?.code === 'no_remote') throw state;
    throw new Error(`git fetch failed: ${fetch.stderr}`);
  }

  // Adopting: attach to the branch that already carries this issue's work
  // rather than cutting a second one. Local branch wins; otherwise track the
  // remote. If neither is there any more, fall through to a fresh branch.
  if (adopt) {
    // Asked again on a retry: an add that failed on the config lock leaves the branch behind.
    const r = await withStaleLockRecovery(machine, repo, async (env) => machine.exec('git', await localBranchExists(machine, branch)
      ? ['worktree', 'add', wtPath, branch]
      : ['worktree', 'add', '--track', '-b', branch, wtPath, `origin/${branch}`], { cwd: repo, env, onLine }), { onLine });
    if (r.ok) {
      onLine?.(`worktree adopting the existing branch ${branch}`);
      return wtPath;
    }
    onLine?.(`could not adopt ${branch} (${r.stderr.trim().split('\n').pop()}); creating it from origin/${base}`);
  }

  const add = await withStaleLockRecovery(machine, repo, (env) => machine.exec('git', [
    'worktree', 'add', wtPath, '-b', branch, `origin/${base}`,
  ], { cwd: repo, env, onLine }), { onLine });
  if (!add.ok) {
    if (/already exists/.test(add.stderr)) {
      const retry = await machine.exec('git', ['worktree', 'add', wtPath, branch], { cwd: repo, onLine });
      if (!retry.ok) throw new Error(`git worktree add failed: ${retry.stderr}`);
    } else {
      // Only now, when git already refused: the happy path asks nothing more.
      throw (await classifyRepoState(machine, base)) ?? new Error(`git worktree add failed: ${add.stderr}`);
    }
  }
  return wtPath;
}

/**
 * A detached worktree of the project checkout at `<worktreeRoot>/<dirName>`,
 * sitting on origin/<base> with no branch of its own. The project chat lives
 * in one: it is a place to read and try things in, never the project's own
 * checkout (`repoPath`), which a session must not wander in.
 *
 * An existing directory is reused only when it is a real worktree of this
 * project, as `createWorktree` demands; anything else is an error, not a
 * reason to delete it.
 *
 * @returns {Promise<string>} the worktree path on that machine.
 */
export async function ensureDetachedWorktree(machine, base, dirName, { onLine } = {}) {
  const repo = machine.repoPath;
  const wtPath = machine.path.join(machine.worktreeRoot, dirName);

  await assertCheckoutPresent(machine);
  await machine.fs.mkdir(machine.worktreeRoot);

  if (await machine.fs.exists(wtPath)) {
    if (await isProjectWorktree(machine, wtPath)) {
      onLine?.(`worktree already exists, reusing it: ${wtPath}`);
      return wtPath;
    }
    throw new Error(`${wtPath} exists but is not a worktree of this project: delete it by hand and try again`);
  }

  const fetch = await withStaleLockRecovery(machine, repo, (env) => machine.exec('git', ['fetch', 'origin', base], { cwd: repo, env, onLine }), { onLine });
  if (!fetch.ok) throw new Error(`git fetch failed: ${fetch.stderr}`);

  // A registration whose folder is gone makes `worktree add` refuse the path.
  await machine.exec('git', ['worktree', 'prune'], { cwd: repo, onLine });

  const add = await machine.exec('git', ['worktree', 'add', '--detach', wtPath, `origin/${base}`], { cwd: repo, onLine });
  if (!add.ok) throw new Error(`git worktree add failed: ${add.stderr}`);
  return wtPath;
}

/**
 * Brings a detached worktree up to origin/<base> when that cannot hurt anyone.
 *
 * It moves only if the tree is clean, HEAD is detached, and HEAD is an
 * ancestor of origin/<base> (so nothing is left behind). Otherwise it leaves
 * everything as is and says why, in English, in `note`.
 *
 * `update-index --refresh` comes first: a compile (or a checkout on another
 * line-ending setting) leaves files whose stat data changed but whose content
 * did not, and `status` would call those dirty. Untracked files are ignored
 * on purpose: they cannot be lost by a checkout.
 *
 * @returns {Promise<{moved: boolean, note: string|null, head: {branch: string|null, sha: string|null}}>}
 */
export async function refreshDetachedWorktree(machine, wtPath, base) {
  const fetch = await withStaleLockRecovery(machine, wtPath, (env) => machine.exec('git', ['fetch', 'origin', base], { cwd: wtPath, env }));
  await machine.exec('git', ['update-index', '-q', '--refresh'], { cwd: wtPath });
  const status = await machine.exec('git', [RO, 'status', '--porcelain', '--untracked-files=no'], { cwd: wtPath });
  const dirty = !status.ok || status.stdout.trim() !== '';
  const sym = await machine.exec('git', [RO, 'symbolic-ref', '-q', '--short', 'HEAD'], { cwd: wtPath });
  const branch = sym.ok && sym.stdout.trim() ? sym.stdout.trim() : null;

  const headOf = async () => {
    const r = await machine.exec('git', [RO, 'rev-parse', '--short', 'HEAD'], { cwd: wtPath });
    return { branch, sha: r.ok ? r.stdout.trim() : null };
  };

  if (!fetch.ok) return { moved: false, note: 'Could not fetch origin: nothing was moved.', head: await headOf() };
  if (branch) return { moved: false, note: `You are on branch ${branch}: nothing was moved.`, head: await headOf() };
  if (dirty) return { moved: false, note: 'There are uncommitted changes: nothing was moved.', head: await headOf() };

  const target = await machine.exec('git', [RO, 'rev-parse', '--verify', '--quiet', `origin/${base}^{commit}`], { cwd: wtPath });
  if (!target.ok) return { moved: false, note: `Cannot find origin/${base}: nothing was moved.`, head: await headOf() };
  const cur = await machine.exec('git', [RO, 'rev-parse', 'HEAD'], { cwd: wtPath });
  if (cur.ok && cur.stdout.trim() === target.stdout.trim()) return { moved: false, note: null, head: await headOf() };

  const anc = await machine.exec('git', [RO, 'merge-base', '--is-ancestor', 'HEAD', `origin/${base}`], { cwd: wtPath });
  if (!anc.ok) {
    return { moved: false, note: `This worktree has commits that are not in origin/${base}: nothing was moved.`, head: await headOf() };
  }
  const co = await machine.exec('git', ['checkout', '--detach', `origin/${base}`], { cwd: wtPath });
  if (!co.ok) return { moved: false, note: 'Could not move the worktree to origin: leaving it as is.', head: await headOf() };
  return { moved: true, note: null, head: await headOf() };
}

/** True when the branch has at least one commit beyond origin/<base>. */
export async function hasCommits(machine, wtPath, { base = DEFAULT_BASE } = {}) {
  const r = await machine.exec('git', [RO, 'rev-list', '--count', `origin/${base}..HEAD`], { cwd: wtPath });
  return r.ok && Number(r.stdout.trim()) > 0;
}

/**
 * The subject of the **first** commit this branch put on top of origin/<base>, or
 * null when the branch has none.
 *
 * First, not newest: after a repair round or a change request the newest is
 * «fix: address review feedback», which describes the last patch rather than
 * the work — and the work is what a PR title is for. `--no-merges` matters for
 * the same reason: once main has been brought in, HEAD is usually a merge.
 *
 * `-1` cannot help here: git applies the limit before reversing, so `-1
 * --reverse` is still the newest commit. The first line of the output is.
 */
export async function commitSubject(machine, wtPath, { base = DEFAULT_BASE, range = `origin/${base}..HEAD` } = {}) {
  const r = await machine.exec('git', [RO, 'log', '--reverse', '--no-merges', '--format=%s', range], { cwd: wtPath });
  return r.ok ? (r.stdout.trim().split(/\r?\n/)[0] || null) : null;
}

/**
 * With no terminal to answer a credential prompt, a push that asks for one
 * fails at once instead of hanging until the timeout; three minutes still
 * leaves room for a slow upload over the tailnet.
 *
 * `integrate: false` for a caller whose contract is to leave the branch as it
 * was when origin refuses (a move between machines): the rejection is then a
 * plain error, as it was before the merge was added.
 *
 * `replaceOwn: true` only for «Publish PR», which is the person's say-so: when
 * all origin has are this branch's own versions from before the board rewrote
 * it, they are replaced, with a lease on the commit just read.
 */
export async function pushBranch(machine, wtPath, branch, { onLine, integrate = true, replaceOwn = false } = {}) {
  // Pushed as the project's GitHub account, or not at all (`gh-account.js`).
  // Only a local worktree can be asked; a runner's paths are not this machine's.
  if (machine.kind === 'local') await assertPushIdentity(wtPath);
  const push = () => withStaleLockRecovery(machine, wtPath, (env) => machine.exec('git', ['push', '-u', 'origin', branch], {
    cwd: wtPath, onLine, timeoutMs: 3 * 60 * 1000, env: { ...env, GIT_TERMINAL_PROMPT: '0' },
  }), { onLine, evenIfOk: true });
  const r = await push();
  if (r.ok) return { merged: false, remoteOnly: [] };
  if (!integrate || !PUSH_DIVERGED.test(r.stderr ?? '')) throw new Error(`git push failed: ${r.stderr}`);

  // Rejected because origin has commits this branch lacks (a rebase, an amend,
  // or someone else pushing). Never forced here: the only thing done on its own
  // is to bring them in with a merge, which loses nothing and leaves the next
  // push a fast-forward. A forced push is a person's decision, with a lease.
  const remoteOnly = await integrateRemoteBranch(machine, wtPath, branch, { onLine, replaceOwn });
  const again = await push();
  if (!again.ok) throw new Error(`git push failed: ${again.stderr}`);
  return { merged: true, remoteOnly };
}

// `! [rejected] … (non-fast-forward)` / `(fetch first)`. A hook or a protected
// branch says `[remote rejected]` instead, and merging would not change that.
const PUSH_DIVERGED = /!\s+\[rejected\]|non-fast-forward|\(fetch first\)/;

/**
 * The commits origin/<branch> has that HEAD does not: sha, author name and
 * email, subject. Newest first.
 */
export async function remoteOnlyCommits(machine, wtPath, branch) {
  const r = await machine.exec('git', [RO, 'log', '--format=%h%x09%an%x09%ae%x09%s', `HEAD..origin/${branch}`], { cwd: wtPath });
  if (!r.ok) return [];
  return lines(r.stdout).map((l) => {
    const [sha, author, email, ...subject] = l.split('\t');
    return { sha, author, email, subject: subject.join('\t') };
  });
}

/**
 * Merges origin/<branch> into the branch after a rejected push. On a conflict
 * the merge is aborted (the worktree is left as it was) and the error carries
 * the commits and files involved: the person decides, nothing is overwritten.
 */
async function integrateRemoteBranch(machine, wtPath, branch, { onLine, replaceOwn = false } = {}) {
  const fetched = await withStaleLockRecovery(machine, wtPath, (env) => machine.exec('git', ['fetch', 'origin', branch], {
    cwd: wtPath, onLine, timeoutMs: 3 * 60 * 1000, env: { ...env, GIT_TERMINAL_PROMPT: '0' },
  }), { onLine });
  if (!fetched.ok) throw new Error(`git push failed: rejected, and fetching origin/${branch} failed: ${lastLine(fetched)}`);
  // Origin still has what this branch was before a rewrite: merging it would
  // bring back, twice, the commits that were rebased or squashed.
  const old = await machine.exec('git', [RO, 'for-each-ref', `--contains=refs/remotes/origin/${branch}`, '--format=%(refname)', `${BACKUP_PREFIX}${branch}/`], { cwd: wtPath });
  if (old.ok && old.stdout.trim()) {
    if (replaceOwn) {
      const expected = await resolveRef(machine, wtPath, `refs/remotes/origin/${branch}`);
      const head = await localBranchSha(machine, wtPath, branch);
      if (!head) throw new Error(`git push failed: could not read ${branch}`);
      onLine?.(`origin/${branch} only has this branch from before it was rewritten (${lines(old.stdout).pop()}): replacing it, with a lease on ${String(expected).slice(0, 8)}`);
      await forcePushBranch(machine, wtPath, branch, { head, expected, onLine });
      return [];
    }
    throw Object.assign(new Error(`git push rejected: origin/${branch} still has the history this branch had before it was rewritten; it was not merged back and nothing was forced. Use «Rebase + squash» to replace it, or go back to ${lines(old.stdout).pop()}`), { code: 'PUSH_DIVERGED' });
  }
  const remoteOnly = await remoteOnlyCommits(machine, wtPath, branch);
  // The same old history with somebody's commits on top: a merge would bring it back too.
  const added = await machine.exec('git', [RO, 'rev-list', '--reverse', `refs/remotes/origin/${branch}`, '--not', 'HEAD', `--glob=${BACKUP_PREFIX}${branch}/*`], { cwd: wtPath });
  const theirs = added.ok ? lines(added.stdout) : [];
  if (theirs.length && theirs.length < remoteOnly.length) {
    const tip = await resolveRef(machine, wtPath, `refs/remotes/origin/${branch}`);
    throw Object.assign(new Error(`git push rejected: origin/${branch} has the history this branch had before it was rewritten plus ${theirs.length} newer commit(s); nothing was merged or forced. In the worktree, bring those over with «git cherry-pick ${theirs.map((s) => s.slice(0, 10)).join(' ')}», replace origin's branch with «git push --force-with-lease=${branch}:${tip} origin ${branch}», and press the button again`), { code: 'PUSH_DIVERGED', remoteOnly });
  }
  const who = [...new Set(remoteOnly.map((c) => c.author))].join(', ');
  onLine?.(`push rejected: origin/${branch} has ${remoteOnly.length} commit(s) this branch lacks${who ? ` (by ${who})` : ''}; merging them in, nothing is forced`);
  const m = await machine.exec('git', ['merge', '--no-edit', '-m', `Merge origin/${branch} into ${branch}`, `origin/${branch}`], {
    cwd: wtPath, onLine, timeoutMs: 2 * 60 * 1000, env: { GIT_TERMINAL_PROMPT: '0' },
  });
  if (m.ok) return remoteOnly;
  const files = await machine.exec('git', [RO, 'diff', '--name-only', '--diff-filter=U'], { cwd: wtPath });
  if (await mergeInProgress(machine, wtPath)) await machine.exec('git', ['merge', '--abort'], { cwd: wtPath });
  const e = new Error(`git push rejected: origin/${branch} has commits this branch lacks and merging them conflicts${files.ok && lines(files.stdout).length ? ` in ${lines(files.stdout).join(', ')}` : ''}; the merge was aborted and nothing was forced. To resolve it, ask the chat (or use the fix button): «merge origin/${branch} into this branch, resolve the conflicts, and push — do not rebase or force-push»`);
  e.code = 'PUSH_DIVERGED';
  e.remoteOnly = remoteOnly;
  throw e;
}

/** Where `createWorktree` puts a branch on this machine: the branch with `/` flattened to `-`. */
export function worktreePathFor(machine, branch) {
  return machine.path.join(machine.worktreeRoot, branch.replaceAll('/', '-'));
}

/** True when the project checkout on this machine has the branch locally. */
export async function localBranchExists(machine, branch) {
  const r = await machine.exec('git', [RO, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: machine.repoPath });
  return r.ok;
}

// ---------------------------------------------------------------------------
// Bringing origin/<base> into a task's branch.

/**
 * Global git option for every read-only call: a poll must never take
 * `index.lock` (status would refresh the index) against a pipeline's add/commit.
 */
export const RO = '--no-optional-locks';

const lines = (text) => String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/** A ref as a sha, so every later step talks about the same commit. */
export async function resolveRef(machine, wtPath, ref, { base = DEFAULT_BASE } = {}) {
  const r = await machine.exec('git', [RO, 'rev-parse', ref || `origin/${base}`], { cwd: wtPath });
  return r.ok ? r.stdout.trim() : null;
}

/** The commit the local branch points at, or null. The branch, not HEAD: it is what a push sends. */
export async function localBranchSha(machine, wtPath, branch) {
  const r = await machine.exec('git', [RO, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: wtPath });
  return r.ok ? r.stdout.trim() || null : null;
}

/** Where `git push origin` goes, without any credentials in the URL, or null. */
export async function originPushUrl(machine, wtPath) {
  const r = await machine.exec('git', [RO, 'remote', 'get-url', '--push', 'origin'], { cwd: wtPath });
  return r.ok ? r.stdout.trim().replace(/^(\w+:\/\/)[^@/]*@/, '$1') || null : null;
}

/** True while a merge is half-done — an index in stages, waiting for someone. */
export async function mergeInProgress(machine, wtPath) {
  const r = await machine.exec('git', [RO, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: wtPath });
  return r.ok && Boolean(r.stdout.trim());
}

/**
 * What merging `mainSha` would do, without doing any of it.
 *
 * `merge-tree --write-tree` performs the whole merge in memory: it reads
 * neither the index nor the working tree and writes to neither, so this is safe
 * to run at any time — even mid-e2e. Only the real merge needs exclusivity.
 *
 * Two details the manual is emphatic about, and that a naive parser gets wrong:
 * the exit code is the answer (1 means conflicts, and an empty file list does
 * NOT mean a clean merge — directory renames conflict with nothing to list),
 * and the paths come quoted unless `core.quotePath` is off.
 */
export async function analyzeMerge(machine, wtPath, mainSha) {
  const behindR = await machine.exec('git', [RO, 'rev-list', '--count', `HEAD..${mainSha}`], { cwd: wtPath });
  const behind = behindR.ok ? Number(behindR.stdout.trim()) : null;
  const head = await resolveRef(machine, wtPath, 'HEAD');
  if (behind === 0) return { mainSha, head, behind, clean: true, conflicts: [], fastForward: false };

  const ff = await machine.exec('git', [RO, 'merge-base', '--is-ancestor', 'HEAD', mainSha], { cwd: wtPath });
  const r = await machine.exec('git', [RO, 
    '-c', 'core.quotePath=false',
    'merge-tree', '--write-tree', '--name-only', 'HEAD', mainSha,
  ], { cwd: wtPath, timeoutMs: 2 * 60 * 1000 });

  if (r.code === 0) return { mainSha, head, behind, clean: true, conflicts: [], fastForward: ff.ok };
  if (r.code !== 1) {
    throw new Error(`could not analyze the merge: ${r.stderr.trim().split('\n').pop() || `git exited with ${r.code}`}`);
  }
  // On conflict: the tree oid, then the conflicted paths, then a blank line and
  // the human-readable messages.
  const [, ...rest] = String(r.stdout).split(/\r?\n/);
  const conflicts = [];
  for (const line of rest) {
    if (!line.trim()) break;
    conflicts.push(line.trim());
  }
  return { mainSha, head, behind, clean: false, conflicts, fastForward: false };
}

/**
 * Whether a session's conflict resolution left the branch the way it was asked
 * to: `mainSha` merged in, the work that was there kept, nothing half-done, no
 * conflict marker left in the files that conflicted. Read-only.
 *
 * `{ ok, problems }`: every problem is a sentence, so the log and the card can
 * say what was wrong without the reader opening the worktree.
 */
export async function verifyMergeResolution(machine, wtPath, { headBefore, mainSha, files = [] }) {
  const problems = [];
  if (await mergeInProgress(machine, wtPath)) problems.push('the merge was left half-done (MERGE_HEAD is still there)');
  const status = await machine.exec('git', [RO, '-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=no'], { cwd: wtPath });
  if (status.ok && status.stdout.trim()) problems.push(`tracked files were left uncommitted: ${status.stdout.trim().split('\n').slice(0, 3).join('; ')}`);
  const head = await resolveRef(machine, wtPath, 'HEAD');
  if (!head || head === headBefore) problems.push('the session made no merge commit');
  else {
    const hasMain = await machine.exec('git', [RO, 'merge-base', '--is-ancestor', mainSha, 'HEAD'], { cwd: wtPath });
    if (!hasMain.ok) problems.push('origin/<base> is not part of the branch after the resolution');
    const keeps = await machine.exec('git', [RO, 'merge-base', '--is-ancestor', headBefore, 'HEAD'], { cwd: wtPath });
    if (!keeps.ok) problems.push('the branch lost the commits it had before the resolution');
  }
  if (files.length) {
    const marks = await machine.exec('git', [RO, 'grep', '-n', '-E', '^(<<<<<<<|>>>>>>>) ', 'HEAD', '--', ...files], { cwd: wtPath });
    // Exit 0 means a match; 1 means none; anything else is git failing, which is not a verdict.
    if (marks.code === 0) problems.push(`conflict markers are still in: ${marks.stdout.trim().split('\n').slice(0, 3).join('; ')}`);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Puts the branch back exactly where it was before a resolution that did not
 * pass its checks: the half-done merge is aborted, then the branch returns to
 * `headBefore`. Safe because nothing of the attempt was pushed.
 */
export async function rollbackMergeAttempt(machine, wtPath, headBefore) {
  if (await mergeInProgress(machine, wtPath)) await machine.exec('git', [RO, 'merge', '--abort'], { cwd: wtPath });
  const r = await machine.exec('git', [RO, 'reset', '--hard', headBefore], { cwd: wtPath });
  return r.ok;
}

/**
 * What in the worktree would make a real merge unsafe.
 *
 * The dirt that matters here is the opposite of the one `pendingWork` reports:
 * not what this branch has been editing, but what **main is about to
 * overwrite**. git refuses such a merge, and its manual warns that
 * `git merge --abort` may not be able to reconstruct uncommitted changes — so
 * this is the check that stands between a merge and losing work done in the chat.
 */
export async function mergeBlockers(machine, wtPath, mainSha) {
  const [incomingR, modifiedR, stagedR, status] = await Promise.all([
    machine.exec('git', [RO, 'diff', '--name-only', `HEAD...${mainSha}`], { cwd: wtPath }),
    machine.exec('git', [RO, '-c', 'core.quotePath=false', 'diff', '--name-only'], { cwd: wtPath }),
    machine.exec('git', [RO, '-c', 'core.quotePath=false', 'diff', '--name-only', '--cached'], { cwd: wtPath }),
    machine.exec('git', [RO, '-c', 'core.quotePath=false', 'status', '--porcelain'], { cwd: wtPath, timeoutMs: 60_000 }),
  ]);

  const incoming = new Set(lines(incomingR.stdout));
  const overlapping = [...new Set(lines(modifiedR.stdout))].filter((f) => incoming.has(f));
  // Any staged change blocks the merge, whatever the file: git refuses to merge
  // with an index that differs from HEAD.
  const staged = [...new Set(lines(stagedR.stdout))];
  const untracked = status.ok
    ? status.stdout.split(/\r?\n/).filter((l) => l.startsWith('??')).map((l) => statusPath(l))
    : [];
  const inTheWay = untracked.filter((p) => (p.endsWith('/')
    ? [...incoming].some((f) => f.startsWith(p))
    : incoming.has(p)));

  return { overlapping, staged, inTheWay, blocked: overlapping.length + staged.length + inTheWay.length > 0 };
}

/**
 * The real merge, for a published branch: it is under review, and rewriting its
 * history would break the conversation on the PR. One nobody else has yet is
 * rebased instead (`rebaseOnMain`).
 *
 * The short timeout is deliberate. This repo signs commits, and the board runs
 * git with no terminal: the day that key carries a passphrase, git would sit
 * waiting for one. Ten minutes of that leaves a half-merged worktree; two
 * minutes and a clear error do not.
 */
export async function mergeMain(machine, wtPath, { mainSha, branch, onLine, base = DEFAULT_BASE } = {}) {
  if (await mergeInProgress(machine, wtPath)) {
    throw new Error('merge in progress in this worktree: resolve or abort it first');
  }
  const before = await resolveRef(machine, wtPath, 'HEAD');
  const r = await machine.exec('git', [
    'merge', '--no-edit', '-m', `Merge origin/${base} into ${branch}`, mainSha,
  ], {
    cwd: wtPath,
    onLine,
    timeoutMs: 2 * 60 * 1000,
    env: { GIT_TERMINAL_PROMPT: '0' },
  });

  if (!r.ok) {
    // Only abort a merge that actually started: with no MERGE_HEAD, `--abort`
    // answers "there is no merge to abort" and buries the real reason.
    if (await mergeInProgress(machine, wtPath)) {
      await machine.exec('git', ['merge', '--abort'], { cwd: wtPath });
      if (await mergeInProgress(machine, wtPath)) {
        throw new Error('the merge failed and could not be aborted: the worktree is left mid-merge');
      }
    }
    throw new Error(`git merge failed: ${r.stderr.trim().split('\n').pop() || r.stdout.trim()}`);
  }

  const head = await resolveRef(machine, wtPath, 'HEAD');
  return { merged: head !== before, head, before };
}

// ---------------------------------------------------------------------------
// Rewriting a branch: rebase and squash.
//
// The new commits are built in memory (`merge-tree` + `commit-tree`) and the
// branch moves once, at the end, with `git reset --keep`: git updates only the
// files that differ and refuses, changing nothing, when one of them has local
// changes. So a failure needs no undo, and the regenerated files a worktree
// often carries do not block it, as they would a real `git rebase`.

/** Where the board keeps what a branch was before a rewrite. Never pushed. */
export const BACKUP_PREFIX = 'refs/board-backup/';
const BACKUPS_KEPT = 10;

/**
 * Whether origin has this branch, as of the last fetch. Any doubt is «yes»:
 * merging into an unpublished branch is untidy, rewriting a published one is
 * the mistake.
 */
export async function branchOnOrigin(machine, wtPath, branch) {
  const r = await machine.exec('git', [RO, 'for-each-ref', '--format=%(refname)', `refs/remotes/origin/${branch}`], { cwd: wtPath });
  return !r.ok || lines(r.stdout).includes(`refs/remotes/origin/${branch}`);
}

/** True while a rebase is half-done. One git call when HEAD is on a branch, which rules it out. */
export async function rebaseInProgress(machine, wtPath) {
  const onBranch = await machine.exec('git', [RO, 'symbolic-ref', '--quiet', 'HEAD'], { cwd: wtPath });
  if (onBranch.code !== 1) return false;
  const r = await machine.exec('git', [
    RO, 'rev-parse', '--path-format=absolute', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply',
  ], { cwd: wtPath });
  if (!r.ok) return false;
  for (const dir of lines(r.stdout)) if (await machine.fs.exists(dir)) return true;
  return false;
}

/** Tracked files with uncommitted changes: what makes a real `git rebase` refuse. */
export async function trackedChanges(machine, wtPath) {
  await machine.exec('git', ['update-index', '-q', '--refresh'], { cwd: wtPath });
  const r = await machine.exec('git', [RO, '-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=no'], { cwd: wtPath });
  if (!r.ok) throw new Error(`git status failed: ${lastLine(r)}`);
  return r.stdout.split(/\r?\n/).filter(Boolean).map(statusPath);
}

/**
 * The tree of `mainSha` and HEAD merged, in memory. On a conflict `clean` is
 * false and the tree still holds everything that did merge, with the markers
 * in the files that did not.
 */
async function mergedTree(machine, wtPath, mainSha, ref = 'HEAD') {
  const r = await machine.exec('git', [RO, 'merge-tree', '--write-tree', '--name-only', ref, mainSha], { cwd: wtPath, timeoutMs: 2 * 60 * 1000 });
  if (r.code !== 0 && r.code !== 1) throw new Error(`could not analyze the merge: ${lastLine(r)}`);
  return { clean: r.code === 0, tree: lines(r.stdout)[0] };
}

const treeOf = (machine, wtPath, ref) => resolveRef(machine, wtPath, `${ref}^{tree}`);

/** Whether two commits hold the same files. */
export async function sameTree(machine, wtPath, a, b) {
  const [x, y] = await Promise.all([treeOf(machine, wtPath, a), treeOf(machine, wtPath, b)]);
  return Boolean(x && x === y);
}

/** One commit, written but on no branch. `author` keeps somebody's name and date; without it both dates are now. */
async function commitTree(machine, wtPath, { tree, parent, message, author = null }) {
  // `commit-tree` ignores `commit.gpgSign`, unlike every other way to commit.
  const sign = await machine.exec('git', [RO, 'config', '--type=bool', '--get', 'commit.gpgsign'], { cwd: wtPath });
  const r = await machine.exec('git', [
    'commit-tree', tree, '-p', parent, ...(sign.stdout.trim() === 'true' ? ['-S'] : []), '-m', message,
  ], {
    cwd: wtPath,
    timeoutMs: GIT_WRITE.timeoutMs,
    // The signer is git's child: on Windows it would outlive the timeout and hold the answer back.
    killTree: true,
    env: {
      ...GIT_WRITE.env,
      ...(author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: author.date } : {}),
    },
  });
  if (!r.ok) throw new Error(`git commit-tree failed: ${lastLine(r)}`);
  return r.stdout.trim();
}

/** Points the checked-out branch, its index and its files at `target`, or throws having changed nothing. */
export async function moveBranchTo(machine, wtPath, target, { onLine } = {}) {
  const r = await machine.exec('git', ['reset', '--keep', target], { cwd: wtPath, onLine, ...GIT_WRITE });
  if (!r.ok) throw new Error(`could not move the branch: ${lastLine(r)}`);
}

/** Keeps `sha` under a ref of the board's own and returns its name; the oldest beyond ten go. */
export async function saveBackup(machine, wtPath, branch, sha) {
  const dir = `${BACKUP_PREFIX}${branch}/`;
  const ref = `${dir}${new Date().toISOString().replace(/[^0-9]/g, '')}`;
  const r = await machine.exec('git', ['update-ref', ref, sha], { cwd: wtPath, ...GIT_WRITE });
  if (!r.ok) throw new Error(`could not save a backup of ${branch}: ${lastLine(r)}`);
  const all = await machine.exec('git', [RO, 'for-each-ref', '--sort=-refname', '--format=%(refname)', dir], { cwd: wtPath });
  const own = all.ok ? lines(all.stdout).filter((l) => /^\d+$/.test(l.slice(dir.length))) : [];
  for (const old of own.slice(BACKUPS_KEPT)) await machine.exec('git', ['update-ref', '-d', old], { cwd: wtPath, ...GIT_WRITE });
  return ref;
}

/** The branch's own commits (not in `mainSha`), oldest first. `merge` marks the merge commits. */
export async function ownCommits(machine, wtPath, mainSha, ref = 'HEAD') {
  const r = await machine.exec('git', [
    RO, 'log', '-z', '--reverse', '--topo-order', '--date=raw', '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%ad%x1f%B', `${mainSha}..${ref}`,
  ], { cwd: wtPath, timeoutMs: 60_000 });
  if (!r.ok) throw new Error(`could not read the commits of the branch: ${lastLine(r)}`);
  return r.stdout.split('\0').filter((c) => c.trim()).map((c) => {
    const [sha, parents, name, email, date, ...message] = c.split('\x1f');
    const parent = parents.split(' ').filter(Boolean);
    return { sha: sha.trim(), parent: parent[0] ?? null, merge: parent.length > 1, name, email, date, message: message.join('\x1f').trim() };
  });
}

/** The commits put one by one on `mainSha`, or null when one of them does not apply by itself. */
async function replay(machine, wtPath, commits, mainSha) {
  let tip = mainSha;
  for (const c of commits) {
    if (c.merge || !c.parent) return null;
    const r = await machine.exec('git', [
      RO, 'merge-tree', '--write-tree', '--name-only', `--merge-base=${c.parent}`, tip, c.sha,
    ], { cwd: wtPath, timeoutMs: 2 * 60 * 1000 });
    if (r.code !== 0) return null;
    const tree = lines(r.stdout)[0];
    if (tree === await treeOf(machine, wtPath, tip)) continue;   // already in the base
    tip = await commitTree(machine, wtPath, { tree, parent: tip, message: c.message, author: c });
  }
  return tip;
}

/**
 * The sync of a branch nobody else has: its commits on top of `mainSha`, with
 * their authors, dates and messages. The caller has checked that the merge is
 * clean; the result has exactly the files that merge would have. When the
 * commits cannot be replayed one by one (two of them conflict on the way, or a
 * past merge is among them) they become a single commit with `squashMessage`.
 */
export async function rebaseOnMain(machine, wtPath, { mainSha, branch, squashMessage, onLine }) {
  const before = await resolveRef(machine, wtPath, 'HEAD');
  const merged = await mergedTree(machine, wtPath, mainSha);
  if (!merged.clean) throw new Error('the branch conflicts with its base');
  const commits = await ownCommits(machine, wtPath, mainSha);
  let head = mainSha;
  let squashed = false;
  if (commits.length && merged.tree !== await treeOf(machine, wtPath, mainSha)) {
    head = await replay(machine, wtPath, commits, mainSha);
    if (!head || await treeOf(machine, wtPath, head) !== merged.tree) {
      head = await commitTree(machine, wtPath, { tree: merged.tree, parent: mainSha, message: squashMessage(commits) });
      squashed = true;
    }
  }
  if (head === before) return { merged: false, head, before, squashed: false, backup: null };
  const backup = commits.length ? await saveBackup(machine, wtPath, branch, before) : null;
  await moveBranchTo(machine, wtPath, head, { onLine });
  return { merged: true, head, before, squashed, backup };
}

/**
 * The whole branch as one new commit on `mainSha`, both dates now, written but
 * not checked out: `moveBranchTo` does that. Null when the branch would add
 * nothing to its base; throws when it conflicts with it.
 */
export async function squashOnMain(machine, wtPath, { mainSha, message }) {
  const merged = await mergedTree(machine, wtPath, mainSha);
  if (!merged.clean) throw new Error('the branch conflicts with its base');
  if (merged.tree === await treeOf(machine, wtPath, mainSha)) return null;
  return commitTree(machine, wtPath, { tree: merged.tree, parent: mainSha, message });
}

/** Squashes in place, still on the old base: the files do not change, so a rebase then stops at most once. */
export async function squashInPlace(machine, wtPath, { mainSha, message }) {
  const base = await machine.exec('git', [RO, 'merge-base', 'HEAD', mainSha], { cwd: wtPath });
  if (!base.ok) throw new Error('the branch and its base have no common history');
  const head = await commitTree(machine, wtPath, { tree: await treeOf(machine, wtPath, 'HEAD'), parent: base.stdout.trim(), message });
  await moveBranchTo(machine, wtPath, head);
  return head;
}

/**
 * `verifyMergeResolution` for a rebase. `headBefore` no longer is an ancestor,
 * so «the work is still there» is asked of the files: whatever the branch
 * changed outside the conflict must still differ from the base.
 */
export async function verifyRebaseResolution(machine, wtPath, { headBefore, mainSha, branch, files = [] }) {
  const problems = [];
  const git = (args) => machine.exec('git', [RO, '-c', 'core.quotePath=false', ...args], { cwd: wtPath });
  if (await rebaseInProgress(machine, wtPath)) problems.push('the rebase was left half-done');
  if (await mergeInProgress(machine, wtPath)) problems.push('a merge was left half-done (MERGE_HEAD is still there)');
  const on = await git(['symbolic-ref', '--quiet', 'HEAD']);
  if (on.stdout.trim() !== `refs/heads/${branch}`) problems.push(`the worktree is not on ${branch}`);
  const status = await git(['status', '--porcelain', '--untracked-files=no']);
  if (!status.ok) problems.push('git status failed');
  else if (status.stdout.trim()) problems.push(`tracked files were left uncommitted: ${status.stdout.trim().split('\n').slice(0, 3).join('; ')}`);
  const head = await resolveRef(machine, wtPath, 'HEAD');
  if (!head || head === headBefore) return { ok: false, problems: [...problems, 'the session did not rebase the branch'] };

  const hasMain = await git(['merge-base', '--is-ancestor', mainSha, 'HEAD']);
  if (!hasMain.ok) problems.push('origin/<base> is not part of the branch after the resolution');
  const merges = await git(['rev-list', '--merges', '--count', `${mainSha}..HEAD`]);
  if (merges.stdout.trim() !== '0') problems.push('the branch has a merge commit: it had to be rebased');

  const { tree } = await mergedTree(machine, wtPath, mainSha, headBefore);
  const names = async (a, b) => {
    const r = await git(['diff', '--no-renames', '--name-only', a, b]);
    if (!r.ok) throw new Error(`git diff failed: ${lastLine(r)}`);
    return lines(r.stdout);
  };
  const [expected, kept, touched] = await Promise.all([names(mainSha, tree), names(mainSha, 'HEAD'), names(tree, 'HEAD')]);
  const lost = expected.filter((f) => !files.includes(f) && !kept.includes(f));
  if (lost.length) problems.push(`the branch lost its changes in: ${lost.slice(0, 3).join(', ')}`);
  // A rebase commit by commit can stop at files the final merge does not list.
  const suspects = [...new Set([...files, ...touched])];
  if (suspects.length) {
    const marks = await git(['grep', '-n', '-E', '^(<<<<<<<|>>>>>>>) ', 'HEAD', '--', ...suspects]);
    if (marks.code === 0) problems.push(`conflict markers are still in: ${marks.stdout.trim().split('\n').slice(0, 3).join('; ')}`);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Puts the branch and its files back at `headBefore` after a rebase that did
 * not end well, wherever the session left it: mid-rebase, detached, elsewhere.
 * Discards tracked changes, so only for a run that started with none.
 */
export async function rollbackRebaseAttempt(machine, wtPath, { branch, headBefore }) {
  const git = (args) => machine.exec('git', args, { cwd: wtPath, ...GIT_WRITE });
  if (await rebaseInProgress(machine, wtPath)) {
    if (!(await git(['rebase', '--abort'])).ok) await git(['rebase', '--quit']);
  }
  if (await mergeInProgress(machine, wtPath)) await git(['merge', '--abort']);
  await git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  return (await git(['reset', '--hard', headBefore])).ok;
}

/**
 * Replaces origin's branch with `head`, only if it still is at `expected`.
 * `head` goes by sha, so a commit made meanwhile is not sent along. A push that
 * failed after landing (a dropped connection) counts as done.
 */
export async function forcePushBranch(machine, wtPath, branch, { head, expected, onLine } = {}) {
  if (!/^[0-9a-f]{40,64}$/.test(expected ?? '')) throw new Error('a forced push needs the commit origin was read at');
  if (machine.kind === 'local') await assertPushIdentity(wtPath);
  const opts = { cwd: wtPath, timeoutMs: 3 * 60 * 1000, env: { GIT_TERMINAL_PROMPT: '0' } };
  const r = await machine.exec('git', [
    'push', `--force-with-lease=${branch}:${expected}`, 'origin', `${head}:refs/heads/${branch}`,
  ], { ...opts, onLine });
  if (r.ok) return;
  const now = await machine.exec('git', [RO, 'ls-remote', 'origin', `refs/heads/${branch}`], opts);
  if (now.ok && now.stdout.split(/\s/)[0] === head) return;
  throw new Error(`git push failed: ${r.stderr}`);
}

/** Other branches, here or on origin, that contain `sha`: what a rewrite of it would leave behind. */
export async function branchesContaining(machine, wtPath, sha, branch) {
  const r = await machine.exec('git', [RO, 'for-each-ref', `--contains=${sha}`, '--format=%(refname)', 'refs/heads', 'refs/remotes/origin'], { cwd: wtPath, timeoutMs: 60_000 });
  if (!r.ok) throw new Error(`could not look for branches on top of ${branch}: ${lastLine(r)}`);
  const own = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
  return [...new Set(lines(r.stdout).filter((n) => !own.includes(n) && !n.endsWith('/HEAD')).map((n) => n.replace(/^refs\/(heads|remotes\/origin)\//, '')))];
}

/**
 * The paths in a `git status --porcelain` line: `[path]`, or `[old, new]` for
 * a rename or copy (`XY old -> new`).
 *
 * The status code is matched rather than sliced off, because `pendingWork`
 * hands its lines on trimmed: ` M src/lib.rs` arrives as `M src/lib.rs`, and a
 * fixed `slice(3)` would eat the first letter of the path.
 */
export function statusPaths(line) {
  const m = /^([ MADRCUT?!]{1,2}) +(.*)$/.exec(String(line ?? '').trimEnd());
  if (!m) return [];
  return m[2].split(' -> ').map((p) => p.replace(/^"|"$/g, ''));
}

/** The path a status line leaves in the worktree: for a rename, the new one. */
export function statusPath(line) {
  return statusPaths(line).pop() ?? '';
}

/**
 * What the worktree is holding back: work committed but not pushed, and work
 * not even committed. Both matter when handing a PR to a reviewer, and they
 * matter differently — the first the board can send, the second it must not
 * decide about on its own.
 *
 * A dirty file is only reported when the branch has already touched that path.
 * Measured on the real worktrees before writing this: `git status` there lists
 * 3574 modified files in two of them — R6 spec fixtures the build rewrites —
 * plus test output directories and a stray `nul`. None of it is work anyone
 * meant to commit, and a warning that fires every single time is a warning
 * nobody reads. What the branch itself has been editing is a different matter:
 * that is this task's work, left uncommitted.
 */
export async function pendingWork(machine, wtPath, branch, { base = DEFAULT_BASE } = {}) {
  const [status, ahead, touched, behindR] = await Promise.all([
    // Unquoted paths, here and in the diff: `café.txt` would otherwise come out
    // as `"caf\303\251.txt"`, match nothing the branch touched, and fail a
    // `git add` if it ever got that far.
    machine.exec('git', [RO, '-c', 'core.quotePath=false', 'status', '--porcelain'], { cwd: wtPath }),
    // `--not origin/<base>` so the count keeps meaning "your work": after bringing
    // main in, the plain count would include every commit main contributed.
    machine.exec('git', [RO, 'rev-list', '--count', `origin/${branch}..HEAD`, '--not', `origin/${base}`], { cwd: wtPath, timeoutMs: 60_000 }),
    machine.exec('git', [RO, '-c', 'core.quotePath=false', 'diff', '--name-only', `origin/${base}...HEAD`], { cwd: wtPath, timeoutMs: 60_000 }),
    machine.exec('git', [RO, 'rev-list', '--count', `HEAD..origin/${base}`], { cwd: wtPath, timeoutMs: 60_000 }),
  ]);

  const lines = status.ok ? status.stdout.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean) : [];
  const branchFiles = touched.ok
    ? touched.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];

  const relevant = (line) => {
    const p = statusPath(line);
    // An untracked directory is listed as `dir/`: it counts when the branch has
    // been working anywhere inside it — or, like a new file, when it sits next
    // to what the branch edits: a whole new module directory is left out of a
    // move otherwise, and deleted with the source worktree.
    // Not at the top level, though: that is where `target-r4-main/` and its
    // kin live, and a branch that edits `Cargo.toml` would sweep tens of GB of
    // build output into the commit.
    if (p.endsWith('/')) {
      if (branchFiles.some((f) => f.startsWith(p))) return true;
      const parent = p.slice(0, p.slice(0, -1).lastIndexOf('/') + 1);
      return Boolean(parent) && line.startsWith('??') && branchFiles.some((f) => f.startsWith(parent));
    }
    // Either side of a rename: moving a file the branch created is still this
    // branch's work, even though the new name is in no diff yet.
    if (statusPaths(line).some((q) => branchFiles.includes(q))) return true;
    // A brand-new file is in no diff yet, so it gets judged by its neighbours:
    // a new source file next to the ones this branch is editing is almost
    // certainly part of the same work, and forgetting it would leave the
    // reviewer with code that does not compile.
    if (line.startsWith('??')) {
      const cut = p.lastIndexOf('/');
      const dir = cut === -1 ? '' : p.slice(0, cut + 1);
      return branchFiles.some((f) => (dir ? f.startsWith(dir) : !f.includes('/')));
    }
    return false;
  };

  const dirty = lines.filter(relevant).map((l) => l.trim());
  return {
    dirty,
    // Debris: worth a line in the log, never worth stopping for.
    otherDirty: lines.length - dirty.length,
    // No remote branch yet (or no fetch since): treat it as "there is something
    // to push" rather than claiming everything is already up there.
    unpushed: ahead.ok ? Number(ahead.stdout.trim()) : null,
    behind: behindR.ok ? Number(behindR.stdout.trim()) : null,
  };
}

/**
 * Ends what runs inside the worktree, on the machine it is on, and refuses the
 * deletion while something is left: a survivor, or the person's own terminal.
 */
async function endProcessesInside(machine, wtPath, onLine) {
  const left = machine.kind === 'runner'
    ? await machine.daemon?.endInside?.(wtPath, { onLine }) ?? []
    : await trashHooks.endHolders(wtPath, { onLine });
  if (!left.length) return;
  const named = (list) => list.map((h) => `pid ${h.pid} (${h.what})`).join('; ');
  const stuck = left.filter((h) => !h.spared);
  const yours = left.filter((h) => h.spared);
  const error = new Error([
    stuck.length && `${wtPath} is in use by a process that could not be ended: ${named(stuck)}`,
    yours.length && `${wtPath} is in use by your own terminal or editor, close it and delete again: ${named(yours)}`,
  ].filter(Boolean).join('. '));
  // The card leads with what to do: the message is too long to carry it there.
  if (yours.length) error.code = 'worktree_in_use';
  throw error;
}

/**
 * Removes the linked worktree from disk (freeing its node_modules/build output)
 * and prunes the registration. The branch is kept — only the working copy goes.
 * --force because a built tree is never clean enough for plain `remove`.
 *
 * `git worktree remove` can half-succeed, and did, twice: it deregisters the
 * worktree and deletes what it tracks, then fails on the directory itself with
 * "Directory not empty" when anything untracked survived. Both #942 and #969
 * were left that way by a file literally named `nul` — a Windows-style `> nul`
 * redirect run under bash writes a file instead of discarding. From that point
 * git answers "is not a working tree" for ever, the board treated it as fatal,
 * and the task could never let go of a worktree that no longer existed.
 *
 * So git's verdict is read from the directory afterwards, not from its exit
 * code, and whatever it leaves behind is cleared here.
 */
export async function removeWorktree(machine, wtPath, { onLine } = {}) {
  const repo = machine.repoPath;
  if (!(await machine.fs.exists(wtPath))) {
    await machine.exec('git', ['worktree', 'prune'], { cwd: repo });
    return;
  }

  const ours = await isProjectWorktree(machine, wtPath);
  // A working copy of some other repository. Not ours to delete.
  if (!ours && await commonGitDir(machine, wtPath)) {
    throw new Error(`${wtPath} belongs to another repository: delete it by hand if you really want to`);
  }
  if (machine.samePath(wtPath, repo)) throw new Error(`${wtPath} is the main checkout, not a worktree`);
  // Nothing started for this worktree outlives it, such as a hung install.
  await endProcessesInside(machine, wtPath, onLine);

  if (ours) {
    if (canTrash(machine)) {
      // Windows: rename it away (instant) and let the reaper delete it with
      // `rmdir /s /q`, out of the way (`trash.js`). Git forgets it on the prune.
      const movable = machine.worktreeRoot && machine.samePath(machine.path.dirname(wtPath), machine.worktreeRoot);
      const trashed = movable ? await moveToTrash(machine.worktreeRoot, wtPath) : null;
      if (trashed) {
        await machine.exec('git', ['worktree', 'prune'], { cwd: repo });
        onLine?.(`moved ${wtPath} to ${trashed}; deleting it in the background`);
        void reapTrash(machine.worktreeRoot);
        return;
      }
      // Still refused (a file is held) or not under the worktree root: the heavy
      // folders go with rmdir, which is faster than git, and git does the rest.
      await clearHeavyDirs(wtPath, { onLine });
    }
    const r = await machine.exec('git', ['worktree', 'remove', '--force', wtPath], {
      cwd: repo, onLine, timeoutMs: 20 * 60 * 1000,
    });
    // Only a failure that left it registered is a real failure.
    if (!r.ok && await isProjectWorktree(machine, wtPath)) {
      throw new Error(`git worktree remove failed: ${r.stderr}`);
    }
  }

  await machine.exec('git', ['worktree', 'prune'], { cwd: repo });

  if (await machine.fs.exists(wtPath)) {
    onLine?.(`git released the worktree but left the directory; deleting it: ${wtPath}`);
    // Retries cover the build output a just-stopped server may still hold.
    await machine.fs.rm(wtPath, { retries: 5 });
  }
}

// ---------------------------------------------------------------------------
// Moving a task between machines.
//
// Each machine has its own independent clone, so a task travels through
// origin: commit what is left, push, fetch on the other side, fast-forward.
// Every ref here is spelled out as `origin/<branch>`: a worktree created with
// `-b <branch> origin/<base>` has origin/<base> as its upstream, and a bare
// `git pull` there would merge main into the branch instead.

/** Board-made writes: no prompt to hang on, and a short leash (see `mergeMain`). */
const GIT_WRITE = { timeoutMs: 2 * 60 * 1000, env: { GIT_TERMINAL_PROMPT: '0' } };

const lastLine = (r) => r.stderr.trim().split('\n').pop()
  || r.stdout.trim().split('\n').pop()
  || `git exited with ${r.code}`;

/**
 * The paths behind `pendingWork().dirty`, ready for `git add --` and
 * `git commit --only --`. A rename gives both names: committing only the new
 * one would leave the deletion of the old one staged, and the old file would
 * quietly stay in HEAD. Untracked directories keep their trailing `/`.
 */
export function dirtyPaths(dirtyLines) {
  return [...new Set((dirtyLines ?? []).flatMap((l) => statusPaths(l)).filter(Boolean))];
}

/**
 * `git fetch origin <branch>`, which also moves `refs/remotes/origin/<branch>`
 * through the clone's default fetch refspec. Runs from the project checkout or
 * any worktree of it — the target machine fetches before it has a worktree.
 *
 * A branch never pushed is not a failure: `missing` says so, and the caller
 * reads it as "everything is still to push".
 */
export async function fetchBranch(machine, cwd, branch, { onLine } = {}) {
  const r = await withStaleLockRecovery(machine, cwd, (env) => machine.exec('git', ['fetch', 'origin', branch], { cwd, onLine, ...GIT_WRITE, env: { ...env, ...GIT_WRITE.env } }), { onLine });
  if (r.ok) return { ok: true, missing: false };
  if (/couldn't find remote ref/i.test(r.stderr)) return { ok: true, missing: true };
  throw new Error(`git fetch origin ${branch} failed: ${lastLine(r)}`);
}

/**
 * How the local branch and `origin/<branch>` differ, as of the last fetch.
 * Compares the refs, not HEAD, so it answers from the project checkout even
 * when the branch's worktree was deleted. Null when either ref is missing.
 */
export async function aheadBehind(machine, cwd, branch) {
  const r = await machine.exec('git', [
    'rev-list', '--left-right', '--count', `refs/remotes/origin/${branch}...refs/heads/${branch}`,
  ], { cwd });
  if (!r.ok) return null;
  const [behind, ahead] = r.stdout.trim().split(/\s+/).map(Number);
  return Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead, behind } : null;
}

/**
 * Brings the worktree's branch to `origin/<branch>` and makes that its upstream.
 *
 * By default only a fast-forward: diverged history or local changes in the way
 * make git refuse, and so does this. A branch merely *ahead* of origin is left
 * as it is — git calls that up to date — so a caller that cares checks
 * `aheadBehind` first.
 *
 * `discardLocal` resets hard instead. That throws away local commits **and
 * uncommitted changes to tracked files**, so the caller must have checked that
 * `pendingWork().dirty` is empty. Untracked files survive only at paths
 * `origin/<branch>` does not track (a `target-x/`): one at a path the remote
 * tracks is overwritten by the reset.
 */
export async function fastForwardTo(machine, wtPath, branch, { discardLocal = false, onLine } = {}) {
  const remote = `refs/remotes/origin/${branch}`;
  if (!(await resolveRef(machine, wtPath, remote))) {
    throw new Error(`origin/${branch} branch does not exist in this clone: fetch the branch first`);
  }
  // Both commands act on whatever is checked out: make sure it is the branch.
  // The full ref, because `--short` turns into `heads/<b>` when a tag of the
  // same name exists.
  const head = await machine.exec('git', [RO, 'symbolic-ref', '--quiet', 'HEAD'], { cwd: wtPath });
  if (!head.ok || head.stdout.trim() !== `refs/heads/${branch}`) {
    throw new Error(`worktree ${wtPath} is not on ${branch} (it is on ${head.stdout.trim() || 'a detached HEAD'})`);
  }

  const before = await resolveRef(machine, wtPath, 'HEAD');
  const args = discardLocal ? ['reset', '--hard', remote] : ['merge', '--ff-only', remote];
  const r = await machine.exec('git', args, { cwd: wtPath, onLine, ...GIT_WRITE });
  if (!r.ok) {
    throw new Error(discardLocal
      ? `git reset --hard origin/${branch} failed: ${lastLine(r)}`
      : `could not advance ${branch} to origin/${branch} (diverged branches or local changes in the way): ${lastLine(r)}`);
  }

  const up = await withStaleLockRecovery(machine, wtPath, (env) => machine.exec('git', ['branch', `--set-upstream-to=origin/${branch}`, branch], { cwd: wtPath, ...GIT_WRITE, env: { ...env, ...GIT_WRITE.env } }), { onLine });
  if (!up.ok) onLine?.(`could not set origin/${branch} as upstream: ${lastLine(up)}`);

  const after = await resolveRef(machine, wtPath, 'HEAD');
  return { moved: before !== after, before, after };
}

/**
 * The subject of the commit a move makes with unfinished work. `handoff.js`
 * names it to the session verbatim, from its own copy (see there).
 */
export const WIP_COMMIT_MESSAGE = 'wip: uncommitted work';

/**
 * Commits exactly `paths` — the branch's own uncommitted work — and nothing
 * else. Returns the new HEAD, or null when there was nothing to commit.
 *
 * `--only` is what keeps anything else already staged out of the commit (and
 * staged). The paths are listed explicitly because `git add -A` would sweep in
 * the thousands of rewritten fixtures and the unignored `target-*` output a
 * worktree of this project carries.
 *
 * The message stays neutral — no machine, no board — because on a PR the team
 * reads it. Signing is left to the repository's config, as for `mergeMain`.
 */
export async function wipCommit(machine, wtPath, paths, { message = WIP_COMMIT_MESSAGE, onLine } = {}) {
  if (!paths?.length) return null;
  if (await mergeInProgress(machine, wtPath)) {
    throw new Error('merge in progress in this worktree: resolve or abort it first');
  }

  // `git add` rejects a path it cannot match in the index or on disk, and the
  // old name of a staged rename is in neither. `commit --only` does accept it
  // (it also looks at HEAD), so only the add is narrowed.
  const known = await machine.exec('git', [
    'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths,
  ], { cwd: wtPath });
  if (!known.ok) throw new Error(`git ls-files failed: ${lastLine(known)}`);
  const listed = known.stdout.split('\0').filter(Boolean);
  const addable = paths.filter((p) => listed.some((f) => (p.endsWith('/') ? f.startsWith(p) : f === p)));

  if (addable.length) {
    const add = await machine.exec('git', ['add', '--', ...addable], { cwd: wtPath, onLine, ...GIT_WRITE });
    if (!add.ok) throw new Error(`git add failed: ${lastLine(add)}`);
  }

  // The exit code is the answer: 0 means those paths match HEAD already.
  const staged = await machine.exec('git', ['diff', '--cached', '--quiet', '--', ...paths], { cwd: wtPath });
  if (staged.code === 0) return null;
  if (staged.code !== 1) throw new Error(`git diff --cached failed: ${lastLine(staged)}`);

  const commit = await machine.exec('git', [
    'commit', '--only', '--no-verify', '-m', message, '--', ...paths,
  ], { cwd: wtPath, onLine, ...GIT_WRITE });
  if (!commit.ok) throw new Error(`git commit failed: ${lastLine(commit)}`);
  return resolveRef(machine, wtPath, 'HEAD');
}

/**
 * A worktree of this machine's checkout that has the branch checked out
 * somewhere other than where `createWorktree` would put it — which makes
 * `git worktree add` refuse. The main checkout counts. Returned as git prints
 * it (forward slashes, even on Windows); null when there is none.
 *
 * Pruned first: a worktree whose directory was deleted by hand stays listed,
 * and still blocks the add, until git is told to forget it.
 */
export async function foreignWorktreeFor(machine, branch) {
  const repo = machine.repoPath;
  await machine.exec('git', ['worktree', 'prune'], { cwd: repo });
  const r = await machine.exec('git', [RO, 'worktree', 'list', '--porcelain'], { cwd: repo });
  if (!r.ok) throw new Error(`git worktree list failed: ${lastLine(r)}`);

  const own = worktreePathFor(machine, branch);
  for (const block of r.stdout.split(/\r?\n\r?\n/)) {
    const fields = block.split(/\r?\n/);
    const wt = fields.find((f) => f.startsWith('worktree '))?.slice('worktree '.length);
    if (!wt || fields.includes('bare') || fields.includes('detached')) continue;
    if (fields.includes(`branch refs/heads/${branch}`) && !machine.samePath(wt, own)) return wt;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cleaning up after an issue that closed without a PR.

/**
 * Deletes the branch from this machine's project checkout — the local ref only.
 * Runs in `machine.repoPath`, never in a worktree.
 *
 * Never throws: it reports what happened so the caller can put a line in the
 * log and carry on. By the time this runs the issue is already closed, and a
 * branch that outlives it is untidy, not a failure.
 *
 * `origin/<branch>` is never touched. If the branch was ever pushed, the remote
 * still has it, and that is the copy anyone could still want.
 *
 * `git worktree prune` first, and it is not optional: `git branch -d` refuses a
 * branch registered as checked out in a worktree **even when that worktree's
 * directory no longer exists** (measured here, git 2.55). `removeWorktree`
 * prunes on its way out, but the half-removed state that #942 and #969 were
 * left in — deregistered by git, directory surviving, or the reverse when
 * something deletes the folder by hand — would otherwise answer "cannot delete
 * branch … used by worktree at …" for a path that is gone. `foreignWorktreeFor`
 * prunes for exactly the same reason.
 *
 * ## What `-d` protects, and what it does not
 *
 * **`-d` is not the guard here.** Read that twice before trusting the flag.
 *
 * git refuses `-d` for a branch that is not fully merged — but "merged" means
 * merged into its **upstream** when it has one, not into main. A branch cut by
 * `createWorktree` starts out tracking `origin/<base>`, and while that lasts `-d`
 * really does mean "already in main". `pushBranch` runs `git push -u`, which
 * moves the upstream to `origin/<branch>`; from that moment the branch is
 * trivially an ancestor of itself, and `-d` deletes it whether or not a single
 * commit of it ever reached main. In practice `-d` only protects a branch that
 * was never pushed.
 *
 * So the guard is the `git rev-list --count origin/<base>..<branch>` this
 * function runs first: any commit the branch has that main does not, and the
 * branch is left alone with `reason: 'unmerged'` without `git branch` ever
 * being asked. `-d` stays as a weak second belt for whatever that count could
 * not see.
 *
 * The count lives **inside** this function on purpose. It used to be the
 * caller's job — `hasCommits` plus `pendingWork` before the call — and that
 * was a promise, not a mechanism: both of those take a worktree path, and the
 * caller that matters here is the one closing an issue with no PR, which has
 * normally already deleted the worktree. It could not run the check even if it
 * remembered to. This one asks the project checkout, which is always there.
 *
 * When the count itself fails — no `origin/<base>`, no remote, a repository this
 * is not — nothing is deleted and `reason` is `'error'`. Refusing is the safe
 * answer: the branch surviving costs a line in the log, and the board deleting
 * work it could not measure costs the work.
 *
 * `-D` is still never used, and must not be added: when git does object,
 * something is true that the caller believed was not, and the honest answer is
 * to say so in the log and leave the branch alone.
 *
 * @param {import('./machine.js').LocalMachine} machine the machine the checkout is on.
 * @param {string} branch the local branch to delete.
 * @param {{base?: string}} [opts] the project's base branch; `main` when omitted.
 * @returns {Promise<{deleted: boolean, reason: 'unmerged'|'checked-out'|'missing'|'error'|null, message: string}>}
 *   `missing` is not an error: this cleanup is idempotent, and a retry after a
 *   successful run lands there.
 */
export async function deleteLocalBranch(machine, branch, { base = DEFAULT_BASE } = {}) {
  const repo = machine.repoPath;
  try {
    if (!(await localBranchExists(machine, branch))) {
      return { deleted: false, reason: 'missing', message: `the local branch ${branch} was already gone` };
    }

    // La guarda, antes de tocar nada: commits que tiene la rama y no tiene
    // `origin/<base>`. No necesita worktree, así que vale también cuando el
    // worktree ya se borró, que es justo el caso del cierre sin PR.
    const ahead = await machine.exec('git', [RO, 
      'rev-list', '--count', `origin/${base}..${branch}`,
    ], { cwd: repo });
    // The empty string is the trap: `Number('')` is 0, not NaN, so a call that
    // answers ok with nothing on stdout — a dropped buffer from the runner over
    // a flaky tailnet — would read as "no commits of its own" and go on to
    // delete. Counted output that is not a count is a failed count.
    const counted = ahead.ok ? ahead.stdout.trim() : '';
    const own = /^\d+$/.test(counted) ? Number(counted) : NaN;
    if (!Number.isFinite(own)) {
      return {
        deleted: false,
        reason: 'error',
        message: `could not compare ${branch} with origin/${base} (${lastLine(ahead)}):`
          + ' leaving the branch where it is',
      };
    }
    if (own > 0) {
      return {
        deleted: false,
        reason: 'unmerged',
        message: `the branch ${branch} has ${own} commit${own === 1 ? '' : 's'}`
          + ` not in origin/${base}: not deleting it`,
      };
    }

    await machine.exec('git', ['worktree', 'prune'], { cwd: repo });

    // `advice.forceDeleteBranch=false`: without it a refusal ends in two `hint:`
    // lines recommending `-D`, and `lastLine` would report that advice instead
    // of the reason. Recommending `-D` is the one thing this must not relay.
    const r = await machine.exec('git', [
      '-c', 'advice.forceDeleteBranch=false', 'branch', '-d', branch,
    ], { cwd: repo, ...GIT_WRITE });

    if (r.ok) return { deleted: true, reason: null, message: `local branch ${branch} deleted` };

    // Both spellings of the refusal: git says "used by worktree at" since 2.45,
    // "checked out at" before that.
    const stderr = String(r.stderr ?? '');
    const reason = /not fully merged/i.test(stderr) ? 'unmerged'
      : /checked out|used by worktree/i.test(stderr) ? 'checked-out'
        : 'error';
    return { deleted: false, reason, message: lastLine(r) };
  } catch (e) {
    // `machine.exec` does not reject locally, but a runner's does when the
    // tailnet drops mid-call. Losing the board over a tidy-up would be absurd.
    return { deleted: false, reason: 'error', message: e?.message ?? String(e) };
  }
}

/**
 * Bytes under `dir`, or null when it cannot be told in time. A built worktree
 * of this project runs to tens of GB and walking it may well take longer than
 * a dialog should wait: null is the honest answer, not a guess.
 */
export async function dirSize(machine, dir, { timeoutMs = 15_000 } = {}) {
  try {
    // Checked first: on Windows a missing directory measures as an empty sum,
    // which would read as 0 bytes.
    if (!dir || !(await machine.fs.exists(dir))) return null;
    if (machine.platform === 'win32') {
      const literal = `'${dir.replaceAll("'", "''")}'`;
      const script = `(Get-ChildItem -LiteralPath ${literal} -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum`;
      const r = await machine.exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs });
      if (r.code === -2 || r.code === -1) return null;
      const text = r.stdout.trim();
      if (!text && !r.ok) return null;
      const n = Number(text || 0);
      return Number.isFinite(n) ? n : null;
    }
    // `du` exits non-zero over an unreadable subdirectory but still prints a
    // total for the rest: that total is still worth showing. `-b` counts file
    // lengths like the Windows sum above (`-k` counts disk blocks, which on a
    // compressed filesystem such as ZFS is far below the bytes); a `du` without
    // `-b` (BSD) falls back to blocks.
    const bytes = await machine.exec('du', ['-sb', dir], { timeoutMs });
    if (bytes.code === -2 || bytes.code === -1) return null;
    const exact = /^\s*(\d+)/.exec(bytes.stdout);
    if (exact) return Number(exact[1]);
    const r = await machine.exec('du', ['-sk', dir], { timeoutMs });
    if (r.code === -2 || r.code === -1) return null;
    const m = /^\s*(\d+)/.exec(r.stdout);
    return m ? Number(m[1]) * 1024 : null;
  } catch {
    return null;
  }
}
