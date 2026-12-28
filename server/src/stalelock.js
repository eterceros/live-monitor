/**
 * Recovery from git lock files nobody holds any more.
 *
 * Git killed half way (the board process dying right as a `git push -u` or a
 * `git fetch --prune` ends) leaves its lock behind and never removes it, and
 * from then on that clone is stuck:
 *  - `refs/remotes/<remote>/<branch>.lock` and `packed-refs.lock`: every fetch fails;
 *  - `config.lock`: `git worktree add -b` fails and no branch gets its upstream.
 *
 * Deleting a lock that a live git holds can corrupt the repository, so one goes
 * only if
 *  - git has just named it as what stood in the way,
 *  - it is a regular file and one of those three kinds, in this very clone
 *    (never the index, HEAD or a local branch),
 *  - it is older than `minAgeMs`, and
 *  - no git process that was already running when it was made is still running
 *    on that machine: whoever made it is gone. If that cannot be found out, it stays.
 *
 * A holder outside that machine's process list (WSL, a container, a network
 * share) is not seen: against those there is only the age.
 */
export const staleLockHooks = { minAgeMs: 5 * 60 * 1000 };

/**
 * git's messages untranslated, for the patterns below (and the callers' own).
 * Only the messages: `LC_ALL=C` would also change the encoding of the hooks a
 * push or a `worktree add` runs.
 */
export const UNTRANSLATED = Object.freeze({ LC_MESSAGES: 'C', LANGUAGE: 'C' });

const LOCK_RE = /Unable to create '(.+?\.lock)': File exists/g;
const CONFIG_RE = /could not lock config file (.+?): File exists/g;   // names the file, not its lock
// Written by whoever holds `packed-refs.lock`, and left behind with it.
const PACKED_NEW_RE = /unable to create file (.+?[\\/]packed-refs\.new): File exists/g;

/** The locks of the kinds above that git's own error text says were in the way. */
export function lockPathsIn(stderr) {
  const text = String(stderr ?? '');
  const all = (re) => [...text.matchAll(re)].map((m) => m[1]);
  return [...new Set([
    ...all(LOCK_RE).filter((p) => /[\\/]refs[\\/]remotes[\\/]|(^|[\\/])packed-refs\.lock$/.test(p)),
    ...all(CONFIG_RE).filter((p) => /(^|[\\/])config$/.test(p)).map((p) => `${p}.lock`),
    ...all(PACKED_NEW_RE),
  ])];
}

/**
 * Runs `command` (a git command; resolves to an exec result) and, if an
 * abandoned lock made it fail, removes the lock and runs it once more.
 * Otherwise the first result. `cwd` is where it runs on `machine`. `command` is
 * given the environment ({@link UNTRANSLATED}) it must run git with.
 *
 * `evenIfOk`: also when it exited 0, for a push: one that reached origin but
 * could not note it down here (tracking ref, upstream) says so only in stderr.
 * What the second run answers cannot turn that success into a failure.
 */
export async function withStaleLockRecovery(machine, cwd, command, { onLine, evenIfOk = false } = {}) {
  const first = await command(UNTRANSLATED);
  if (first.ok && !evenIfOk) return first;
  const locks = lockPathsIn(first.stderr);
  if (!locks.length) return first;

  const say = (line) => { console.warn(`[git] ${machine.name}: ${line}`); onLine?.(line); };
  const results = await clearLocks(machine, cwd, locks);
  for (const r of results) {
    if (r.removed) say(`removed the abandoned git lock ${r.lock} (${Math.round(r.ageMs / 1000)} s old, no git process holds it); trying again`);
    else if (!r.gone) say(`git lock ${r.lock} left in place: ${r.reason}`);
  }
  if (!results.some((r) => r.removed || r.gone)) return first;
  const second = await command(UNTRANSLATED);
  return first.ok && !second.ok ? first : second;
}

async function clearLocks(machine, cwd, locks) {
  const kept = (reason) => locks.map((lock) => ({ lock, reason }));
  try {
    // As one script on the machine that has the clone: its clock, its processes,
    // and no network between the last look at the file and its removal.
    const node = machine.kind === 'local' ? process.execPath : 'node';
    const input = JSON.stringify({ locks, minAgeMs: staleLockHooks.minAgeMs });
    const r = await machine.exec(node, ['-e', `${mayHoldLock}\n(${clearLocksHere})(JSON.parse(process.argv[1]))`, input], { cwd, timeoutMs: 60_000 });
    if (!r.ok) return kept(`it could not be checked (${String(r.stderr).trim().split('\n').pop()})`);
    return JSON.parse(r.stdout);
  } catch (e) {
    return kept(`it could not be checked (${e.message})`);
  }
}

/**
 * Whether a process can be the one that holds a lock: `git` itself or a `git-*`
 * program, not whatever starts with those letters (GitHubDesktop, gitlab-runner).
 * Nor what lives for days or waits for a person and never writes to the
 * repository: the file watcher and the credential helpers (the git that asked
 * for a password is in the list on its own).
 */
export function mayHoldLock(name, commandLine) {
  const program = name.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
  if (program !== 'git' && !program.startsWith('git-')) return false;
  if (program.startsWith('git-credential-')) return false;
  return !/^\s*("[^"]*[\\/])?\S*git(\.exe)?"?\s+(fsmonitor--daemon|credential-cache--daemon)(\s|$)/i.test(commandLine);
}

/**
 * Sent as source text to `node -e`, with `mayHoldLock` (a runner needs no
 * upgrade for it), so neither may use anything else from this file.
 */
function clearLocksHere({ locks, minAgeMs }) {
  const fs = require('fs');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 40_000, stdio: ['ignore', 'pipe', 'pipe'] });
  const SLACK_MS = 5000;   // `ps` counts whole seconds

  /** When each running git started, in ms. Throws if the list cannot be had. */
  const gitStarts = () => {
    if (process.platform === 'win32') {
      const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter \"Name LIKE 'git%'\" | ForEach-Object { '{0}|{1}|{2}' -f ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $_.Name, ([string]$_.CommandLine -replace '\\s+',' ') }; 'END'"]);
      const rows = out.split(/\r?\n/).filter(Boolean);
      if (rows.pop() !== 'END') throw new Error('incomplete process list');
      return rows.map((l) => /^(\d+)\|([^|]*)\|(.*)$/.exec(l))
        .filter((m) => !m || mayHoldLock(m[2], m[3])).map((m) => Number(m?.[1]));   // unreadable: NaN, taken for a holder
    }
    const now = Date.now();
    const starts = [];
    for (const line of run('ps', ['-A', '-o', 'etime=,comm=,args=']).split('\n')) {
      const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(\S+)\s*(.*)$/.exec(line);
      if (!m || !mayHoldLock(m[5], m[6]) || m[6].includes('<defunct>')) continue;
      const [d, h, min, s] = m.slice(1, 5).map((n) => Number(n ?? 0));
      starts.push(now - (((d * 24 + h) * 60 + min) * 60 + s) * 1000);
    }
    return starts;
  };

  const common = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  const gitDir = fs.realpathSync.native(common);
  const root = path.join(gitDir, 'refs', 'remotes');
  const single = ['config.lock', 'packed-refs.lock', 'packed-refs.new'].map((n) => path.join(gitDir, n));
  const look = (file) => fs.lstatSync(file, { bigint: true });
  let starts = null;

  const clear = (lock) => {
    try {
      const given = path.resolve(lock);
      const file = path.join(fs.realpathSync.native(path.dirname(given)), path.basename(given));
      const rel = path.relative(root, file);
      const tracking = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
      if (!tracking && !single.some((p) => path.relative(p, file) === '')) return { lock, reason: 'it is not one the board may remove in this clone' };
      const seen = look(file);
      if (!seen.isFile()) return { lock, reason: 'it is not a regular file' };
      const made = Number(seen.mtimeMs);
      const ageMs = Date.now() - made;
      if (ageMs < minAgeMs) return { lock, reason: `it is only ${Math.round(ageMs / 1000)} s old` };
      starts ??= gitStarts();
      if (starts.some((at) => !(at > made + SLACK_MS))) return { lock, reason: 'a git process from when it was made is still running' };
      const now = look(file);
      if (now.ino !== seen.ino || now.mtimeNs !== seen.mtimeNs) return { lock, reason: 'it has just changed' };
      fs.unlinkSync(file);
      return { lock, removed: true, ageMs };
    } catch (e) {
      if (e.code === 'ENOENT' && !String(e.syscall).startsWith('spawn')) return { lock, gone: true };
      return { lock, reason: `it could not be checked (${e.message.split('\n')[0]})` };
    }
  };
  const results = [];
  for (const lock of locks) {
    const r = clear(lock);
    results.push(r);
    if (!r.removed || path.basename(lock) !== 'packed-refs.lock') continue;
    const half = clear(path.join(path.dirname(lock), 'packed-refs.new'));
    if (!half.gone) results.push(half);
  }
  process.stdout.write(JSON.stringify(results));
}
