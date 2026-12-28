import { store } from './store.js';
import { machineOf } from './machine.js';
import { keyOf } from './keys.js';
import { baseBranchOf } from './projects.js';
import { runClaude } from './claude.js';
import { renderPrompt } from './prompts.js';
import { currentLogin, openPrsInto } from './github.js';
import { assertNoUpgradeRunning, upgradeHoldsNewWork } from './upgrade.js';
import { assertNoQuotaHold } from './quota.js';
import { tellSiblings } from './chats.js';
import {
  isProjectWorktree, resolveRef, analyzeMerge, mergeBlockers, mergeInProgress, rebaseInProgress, pendingWork, ownCommits,
  remoteOnlyCommits, branchesContaining, squashOnMain, moveBranchTo, saveBackup, forcePushBranch, sameTree, trackedChanges, RO,
} from './worktree.js';
import {
  gitBusyReason, gitMutex, movingReason, isPublished, carryMarks, hasNoVerification, startRewriteResolution, refreshBranchStatus, restoreInterruptedRebase,
  tunedSession, withInfraRetries, markRunning, mayPush, assertMayPush, mergeHooks, ghGateHooks, noGitHubWriteHooks,
} from './pipeline.js';
import { withStaleLockRecovery } from './stalelock.js';
import { combineMessages, completeMessage, parseMessage, MESSAGE_MAX } from './squashmessage.js';

/**
 * «Rebase + squash»: the whole branch as one commit of the person's, dated now,
 * on top of `origin/<base>`.
 *
 * Three calls, all from one dialog. `checkRewrite` says whether it can be done
 * and what would happen; `draftRewriteMessage` has an agent write the commit
 * message; `runRewrite` does it, with the message the person confirmed. On a
 * published branch it replaces what origin has, so it wants an explicit
 * confirmation and pushes with a lease on the commit that was shown.
 *
 * Every refusal carries a `code` the dialog has words for.
 */

/** Seams for tests: what goes out of this machine. */
export const rewriteHooks = {
  runClaude: (o) => runClaude(o),
  openPrsInto: (branch, project) => openPrsInto(branch, project),
  currentLogin: (project) => currentLogin(project),
};

const DIFF_MAX = 60_000;

const refuse = (code, message, detail = null) => Object.assign(new Error(message), { status: 409, code, detail });
const some = (list) => `${list.slice(0, 3).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more` : ''}`;

/** What can be refused without git: the task's own state. */
function assertTaskFree(task, { mine = false } = {}) {
  assertNoUpgradeRunning();
  if (upgradeHoldsNewWork()) throw refuse('busy', 'the board is waiting to upgrade');
  const moving = movingReason(task);
  if (moving) throw refuse('moving', moving);
  const pr = task.prNumber ? (task.prs ?? []).find((p) => p.number === task.prNumber) : null;
  if (task.state === 'done' || ['MERGED', 'CLOSED'].includes(pr?.state)) throw refuse('finished', 'the task is finished');
  if (task.unassigned) throw refuse('finished', 'the issue is no longer assigned to you');
  const busy = gitBusyReason(task, { mine });
  if (busy) throw refuse('busy', busy);
}

/**
 * Everything known about the branch before touching it, or a refusal. Fetches
 * first: the commit it reads from origin is the one the forced push demands.
 */
async function inspect(task, { mine = false } = {}) {
  assertTaskFree(task, { mine });
  const machine = machineOf(task);
  const cwd = task.worktreePath;
  const { branch } = task;
  if (!branch || !(await isProjectWorktree(machine, cwd))) throw refuse('no_worktree', 'this task has no valid worktree');
  const base = baseBranchOf(task.project);
  const git = (args) => machine.exec('git', [RO, ...args], { cwd });

  if (await mergeInProgress(machine, cwd) || await rebaseInProgress(machine, cwd)) throw refuse('half_done', 'there is a half-finished merge or rebase in the worktree');
  const on = (await git(['symbolic-ref', '--quiet', 'HEAD'])).stdout.trim();
  if (on !== `refs/heads/${branch}`) throw refuse('other_branch', `the worktree is not on ${branch}`);

  const fetched = await withStaleLockRecovery(machine, cwd, (env) => machine.exec('git', ['fetch', 'origin', '--prune'], {
    cwd, timeoutMs: 3 * 60 * 1000, env: { ...env, GIT_TERMINAL_PROMPT: '0' },
  }));
  if (!fetched.ok) throw refuse('fetch_failed', `could not read origin: ${fetched.stderr.trim().split('\n').pop()}`);

  const head = await resolveRef(machine, cwd, 'HEAD');
  const mainSha = await resolveRef(machine, cwd, `refs/remotes/origin/${base}`);
  if (!head || !mainSha) throw refuse('fetch_failed', `could not read origin/${base}`);
  const remote = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
  const remoteSha = remote.ok ? remote.stdout.trim() : null;
  const published = await isPublished(task);
  if (published && !remoteSha) throw refuse('remote_gone', `the task has a PR but origin no longer has ${branch}`);

  // Rewritten here only, it would no longer fit on what origin has.
  if (remoteSha && !mayPush(task)) throw refuse('held', 'origin has this branch and the task is not to be published yet');

  if (remoteSha) {
    const missing = await remoteOnlyCommits(machine, cwd, branch);
    const inside = await git(['merge-base', '--is-ancestor', remoteSha, 'HEAD']);
    if (missing.length || !inside.ok) {
      throw refuse('origin_ahead', `origin/${branch} has commits this worktree does not have: ${some(missing.map((c) => `${c.sha} ${c.subject} (${c.author})`))}`, missing.map((c) => `${c.sha} ${c.subject} (${c.author})`));
    }
  }

  const commits = await ownCommits(machine, cwd, mainSha);
  if (!commits.length) throw refuse('nothing', `the branch has no commits of its own on top of origin/${base}`);
  // Somebody else's commit that origin already has: they worked on this branch.
  const me = await identity(task, machine, cwd);
  const foreign = commits.filter((c) => !c.merge && !me.is(c));
  if (remoteSha && foreign.length) {
    const theirs = [];
    for (const c of foreign) if ((await git(['merge-base', '--is-ancestor', c.sha, remoteSha])).ok) theirs.push(`${c.sha.slice(0, 7)} ${c.message.split('\n')[0]} (${c.name})`);
    if (theirs.length) throw refuse('foreign_commits', `other people have commits on this branch: ${some(theirs)}`, theirs);
  }

  const stacked = new Set();
  // Its own first commits: with more than one root, a branch can hang from any.
  const shas = new Set(commits.map((c) => c.sha));
  for (const c of commits.filter((x) => !shas.has(x.parent))) {
    for (const b of await branchesContaining(machine, cwd, c.sha, branch)) stacked.add(b);
  }
  if (published) {
    let prs;
    try {
      prs = await rewriteHooks.openPrsInto(branch, task.project);
    } catch (e) {
      throw refuse('github_down', `could not ask GitHub whether another PR is based on this branch: ${e.message}`);
    }
    for (const n of prs) stacked.add(`PR #${n}`);
  }
  if (stacked.size) throw refuse('stacked', `other branches are built on this one: ${some([...stacked])}`, [...stacked]);

  // What is regenerated and not the branch's (test output) does not matter; its own unsaved work does.
  const { dirty } = await pendingWork(machine, cwd, branch, { base });
  const blockers = await mergeBlockers(machine, cwd, mainSha);
  const inTheWay = [...new Set([...dirty, ...blockers.overlapping, ...blockers.staged, ...blockers.inTheWay])];
  if (inTheWay.length) throw refuse('dirty', `there is uncommitted work: ${some(inTheWay)}`, inTheWay);

  const verdict = await analyzeMerge(machine, cwd, mainSha);
  if (!verdict.clean) {
    const tracked = await trackedChanges(machine, cwd);
    if (tracked.length) throw refuse('dirty', `the rebase conflicts, and resolving it needs a worktree with no uncommitted changes: ${some(tracked)}`, tracked);
  }
  return {
    machine, cwd, branch, base, head, mainSha, remoteSha, published, commits, foreign, verdict,
    messages: commits.filter((c) => !c.merge).map((c) => c.message),
    coAuthors: foreign.map((c) => ({ name: c.name, email: c.email })),
  };
}

/** Who «the person» is in this worktree: the git identity it commits with, and their GitHub login. */
async function identity(task, machine, cwd) {
  const conf = async (k) => (await machine.exec('git', [RO, 'config', '--get', k], { cwd })).stdout.trim().toLowerCase();
  const [name, email] = [await conf('user.name'), await conf('user.email')];
  const login = String(await rewriteHooks.currentLogin(task.project).catch(() => '') ?? '').toLowerCase();
  return {
    is: (c) => {
      const e = c.email.toLowerCase();
      return e === email || (name && c.name.toLowerCase() === name)
        || (login && (e === `${login}@users.noreply.github.com` || e.endsWith(`+${login}@users.noreply.github.com`)));
    },
  };
}

const fallbackOf = (task, at) => combineMessages(at.messages, { issue: task.issue, coAuthors: at.coAuthors });

/** What the dialog shows: the facts, and a message made of the commits until the agent's arrives. */
export async function checkRewrite(task) {
  if (task.conflictRun?.restore) await restoreInterruptedRebase(task);
  const at = await inspect(task);
  return {
    branch: at.branch, base: at.base, head: at.head, remoteSha: at.remoteSha, published: at.published,
    prNumber: task.prNumber ?? null, commits: at.commits.filter((c) => !c.merge).length,
    behind: at.verdict.behind ?? 0, conflicts: at.verdict.conflicts, clean: at.verdict.clean,
    message: fallbackOf(task, at),
  };
}

/** The commit message, written by an agent from the commits and the diff. Touches nothing. */
export async function draftRewriteMessage(task) {
  const at = await inspect(task);
  try {
    assertNoQuotaHold();
    const diff = await at.machine.exec('git', [RO, 'diff', '--stat', '--patch', `${at.mainSha}...HEAD`], { cwd: at.cwd, timeoutMs: 60_000 });
    const text = diff.ok ? diff.stdout : '';
    const session = await rewriteHooks.runClaude({
      machine: at.machine,
      cwd: at.cwd,
      ...tunedSession(task, 'reply', { stage: 'squash', record: false }),
      maxTurns: 3,
      // It reads what is in the prompt and writes text: no tool to change anything with.
      tools: [],
      hooks: mergeHooks(ghGateHooks(task, 'squash'), noGitHubWriteHooks(task, 'squash')),
      onEvent: () => {},
      prompt: renderPrompt('squash-message', {
        issueNumber: task.issue,
        issueTitle: task.title,
        branch: at.branch,
        baseBranch: at.base,
        commits: at.messages.join('\n\n---\n\n').slice(0, DIFF_MAX),
        diff: text.length > DIFF_MAX ? `${text.slice(0, DIFF_MAX)}\n[…the rest of the diff is cut]` : text,
      }),
    });
    const message = parseMessage(session?.resultText);
    if (!message) throw new Error('the agent returned no usable message');
    return { message: completeMessage(message, { messages: at.messages, issue: task.issue, coAuthors: at.coAuthors }), written: true };
  } catch (e) {
    store.addLog(task, 'merge', `⚠️ the message of the single commit was not written by the agent (${e.message}): the ones of the commits are used`);
    return { message: fallbackOf(task, at), written: false };
  }
}

/**
 * Does it. `head` and `remoteSha` are what `checkRewrite` answered: anything
 * that moved since then is refused, because it is not what was confirmed.
 *
 * Returns `{ head, backup }`, or `{ resolving: true }` when the rebase
 * conflicts and the task's session is on it, in the background.
 */
export async function runRewrite(task, { message, head, remoteSha = null, confirmPublished = false } = {}) {
  const typed = String(message ?? '').trim();
  if (!typed) throw refuse('no_message', 'the commit needs a message');
  if (typed.length > MESSAGE_MAX) throw refuse('no_message', `the message is over ${MESSAGE_MAX} characters`);

  if (task.conflictRun?.restore) await restoreInterruptedRebase(task);
  assertTaskFree(task);
  // Held from here to the push: no pipeline, chat push or sync starts in between.
  const key = keyOf(task);
  markRunning(key, true);
  const result = await gitMutex.runExclusive(task.worktreePath, async () => {
    const at = await inspect(task, { mine: true });
    if (at.head !== head || at.remoteSha !== (remoteSha || null)) throw refuse('moved', 'the branch changed since the dialog opened');
    if (at.published && confirmPublished !== true) throw refuse('confirm', 'the branch is published: replacing its commits needs an explicit confirmation');
    const text = completeMessage(typed, { messages: at.messages, issue: task.issue, coAuthors: at.coAuthors });
    if (!at.verdict.clean) return { at, resolve: { message: text, expected: at.remoteSha } };

    const { machine, cwd, branch, base } = at;
    const next = await squashOnMain(machine, cwd, { mainSha: at.mainSha, message: text });
    if (!next) throw refuse('nothing', `the work of this branch is already in origin/${base}`);
    const same = await sameTree(machine, cwd, at.head, next);
    const backup = await saveBackup(machine, cwd, branch, at.head);
    // A chat may have started while git was being asked.
    assertTaskFree(task, { mine: true });
    // On disk before the branch moves: a board that dies before the push finishes it, or undoes this.
    const before = task.conflictRun ?? null;
    if (at.remoteSha) {
      task.conflictRun = { ...before, restore: { head: at.head, backup, pushing: next, expected: at.remoteSha, clean: true } };
      store.touch(task);
      store.flush();
    }
    await moveBranchTo(machine, cwd, next).catch((e) => { task.conflictRun = before; store.touch(task); throw e; });
    if (at.remoteSha) {
      try {
        await withInfraRetries(task, 'merge', 'the push', async () => {
          assertMayPush(task);
          return forcePushBranch(machine, cwd, branch, { head: next, expected: at.remoteSha, onLine: (l) => store.addLog(task, 'merge', l) });
        });
      } catch (e) {
        // The person is told it failed: from here on the next check may put the branch back, never push it.
        task.conflictRun.restore.expected = null;
        store.touch(task);
        store.flush();
        await putBack(task, at, next, backup);
        task.conflictRun = before;
        store.touch(task);
        throw Object.assign(new Error(`origin did not take the rewritten branch, so it is back as it was: ${e.message}`), { status: 409, code: 'push_failed' });
      }
    }
    task.conflictRun = before;
    // The same files only keep a pass there was: commits made after it were never tested.
    const tested = task.e2ePassedAt === at.head;
    carryMarks(task, at.head, next, { same });
    const testsNote = !same ? 'the base brought changes, so the tests are needed again'
      : hasNoVerification(task) ? 'the files are the same'
        : tested ? 'the files are the same, so what was tested still holds'
          : 'the files are the same, but the tests had not passed on the last commit, so they are still needed';
    store.addLog(task, 'merge', `rebase + squash: ${at.commits.length} commit(s) are now ${next.slice(0, 8)} on origin/${base}`
      + `${at.remoteSha ? ', pushed with a lease' : '; nothing was pushed'}; `
      + `${testsNote}; the branch as it was: ${backup}`);
    tellSiblings(task, null, `El tablero ha reescrito la rama \`${branch}\`: sus commits son ahora uno solo (\`${next.slice(0, 8)}\`) encima de \`origin/${base}\`. Los SHA anteriores ya no están en la rama; no los recuperes ni los mezcles.`);
    store.touch(task);
    return { head: next, backup };
  }).finally(() => {
    markRunning(key, false);
    store.touch(task);   // after the release: the card is locked while it runs
  });

  if (result.resolve) {
    if (!startRewriteResolution(task, result.resolve, result.at.mainSha)) throw refuse('busy', 'the task is working');
    return { resolving: true };
  }
  await refreshBranchStatus(task).catch(() => {});
  return result;
}

/** The branch back at what it was after a push that did not go through, unless something else moved it. */
async function putBack(task, at, next, backup) {
  try {
    if (await resolveRef(at.machine, at.cwd, 'HEAD') !== next) throw new Error('somebody committed on it meanwhile');
    await moveBranchTo(at.machine, at.cwd, at.head);
  } catch (e) {
    store.addLog(task, 'merge', `⚠️ could not put ${at.branch} back (${e.message}): as it was, it is ${backup}; nothing is pushed, and the next check tries to put it back`);
    store.touch(task);
    throw Object.assign(new Error(`the push failed and the branch could not be put back (${e.message}): as it was, it is ${backup}`), { status: 409, code: 'not_restored' });
  }
}
