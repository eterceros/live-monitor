// Which commit each board / runner is running, and how many commits of
// the board's trunk it has not got yet. Read-only: it never pulls or restarts.
import { execFileSync } from 'node:child_process';
import { upgradeHooks, BOARD_TRUNK } from './upgrade.js';
import { machines } from './machine.js';

const SHA_RE = /^[0-9a-f]{40}$/;
const FETCH_EVERY_MS = 10 * 60_000;
const INFO_TIMEOUT_MS = 8_000;
const FETCH_WAIT_MS = 4_000;

// The commit the process started with: `HEAD` on disk moves on `git pull`, this
// does not, so the two differ exactly when a restart is pending.
let bootCommit = null;
try {
  const out = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: upgradeHooks.root, encoding: 'utf8', timeout: 5000 }).trim();
  bootCommit = SHA_RE.test(out) ? out : null;
} catch { /* not a git checkout: the version stays unknown */ }

let lastFetch = 0;
let fetching = null;
/** A `git fetch` at most every ten minutes; a failure keeps the last known the board's trunk. */
function refreshOrigin() {
  if (Date.now() - lastFetch < FETCH_EVERY_MS) return Promise.resolve();
  if (fetching) return fetching;
  fetching = upgradeHooks.git(['fetch', '--quiet', 'origin', 'main'], { timeoutMs: 30_000 })
    .catch(() => null)
    .finally(() => { lastFetch = Date.now(); fetching = null; });
  return fetching;
}

const ok = (r) => r && r.ok;

/** `{ short, date, subject, behind }` for one commit; `behind` is null when it cannot be counted. */
async function describe(sha, originMain) {
  if (!SHA_RE.test(String(sha ?? ''))) return { commit: null, short: null, date: null, subject: null, behind: null };
  const git = upgradeHooks.git;
  const log = await git(['log', '-1', '--format=%h%x09%cI%x09%s', sha]);
  const [short = null, date = null, ...rest] = ok(log) ? log.stdout.trim().split('\t') : [];
  let behind = null;
  if (originMain) {
    const n = await git(['rev-list', '--count', `${sha}..${originMain}`]);
    if (ok(n)) behind = Number(n.stdout.trim()) || 0;
  }
  return { commit: sha, short: short ?? sha.slice(0, 7), date, subject: rest.join('\t') || null, behind };
}

function withTimeout(p, ms) {
  let timer;
  return Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), ms); })]).finally(() => clearTimeout(timer));
}

/**
 * @returns {Promise<{ board: object, runners: object[], originMain: string|null }>}
 *   `board.running` is the commit the process started with; `restartPending` is
 *   true when the checkout on disk has moved past it.
 */
export async function versionReport() {
  // The fetch runs on its own; the report waits for it only briefly, then uses the last known ref.
  await withTimeout(refreshOrigin(), FETCH_WAIT_MS).catch(() => null);
  const git = upgradeHooks.git;
  const main = await git(['rev-parse', '--verify', BOARD_TRUNK]);
  const originMain = ok(main) && SHA_RE.test(main.stdout.trim()) ? main.stdout.trim() : null;
  const disk = await git(['rev-parse', 'HEAD']);
  const diskCommit = ok(disk) && SHA_RE.test(disk.stdout.trim()) ? disk.stdout.trim() : null;
  const board = {
    ...(await describe(bootCommit, originMain)),
    diskCommit,
    restartPending: Boolean(bootCommit && diskCommit && bootCommit !== diskCommit),
  };
  const runners = await Promise.all(Object.values(machines()).filter((m) => m.kind === 'runner').map(async (m) => {
    try {
      const info = await withTimeout(m.info(), INFO_TIMEOUT_MS);
      const d = await describe(info?.commit, originMain);
      const disk = SHA_RE.test(String(info?.diskCommit ?? '')) ? info.diskCommit : null;
      return { name: m.name, online: true, ...d, diskCommit: disk, restartPending: Boolean(d.commit && disk && d.commit !== disk) };
    } catch {
      return { name: m.name, online: false, commit: null, short: null, date: null, subject: null, behind: null };
    }
  }));
  return { board, runners, originMain };
}
