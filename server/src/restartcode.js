// «Reiniciar tablero» with «bring the latest code»: whether the board's checkout
// can fast-forward to origin/main (asked before a single session closes), and
// the Linux hand-over that does it. On Windows restart.ps1 does the pull.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR, ROOT } from './config.js';
import { run } from './exec.js';
import { fetchRetry } from './gitfetch.js';
import { checkoutUse, checkoutUseProblems } from './procscan.js';
import { startTransient } from './systemd.js';
import { BOARD_TRUNK } from './upgrade.js';

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const SAFE_ARG_RE = /^[A-Za-z0-9_@.:+/=-]+$/;

export const codeHooks = {
  git: (args, { cwd = ROOT, timeoutMs = 60_000 } = {}) => run('git', args, { cwd, env: GIT_ENV, timeoutMs }),
  /** Linux only: who else is using the checkout; `upgrade-local.mjs` refuses the same. */
  inUse: (root) => (process.platform === 'linux' ? checkoutUseProblems(checkoutUse(root)) : []),
};

/** The PID of a live process holding the checkout's update lock, or 0. */
export function lockHolder(root = ROOT) {
  try {
    const text = readFileSync(path.join(root, '.hfs-monitor.upgrading'), 'utf8').replace(/^\uFEFF/, '');
    const pid = Number(JSON.parse(text).pid);
    if (!Number.isInteger(pid) || pid <= 0) return 0;
    try { process.kill(pid, 0); return pid; } catch (e) { return e.code === 'EPERM' ? pid : 0; }
  } catch {
    return 0;
  }
}

const no = (code, detail = '') => ({ ok: false, code, detail });

/**
 * `{ ok: true, head, target }` when the checkout can take origin/main with a
 * fast-forward, else `{ ok: false, code, detail }` with `code` one of `locked`,
 * `wrong_branch`, `dirty`, `offline`, `unpushed`, `in_use`, `git`.
 */
export async function checkLatest({ root = ROOT } = {}) {
  const git = (args, o) => codeHooks.git(args, { cwd: root, ...o });
  const holder = lockHolder(root);
  if (holder) return no('locked', `pid ${holder}`);
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch.ok) return no('git', tail(branch));
  if (branch.stdout.trim() !== 'main') return no('wrong_branch', branch.stdout.trim());
  const status = await git(['status', '--porcelain', '--untracked-files=no']);
  if (!status.ok) return no('git', tail(status));
  const dirty = status.stdout.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.slice(3).trim());
  if (dirty.length) return no('dirty', dirty.join(', '));
  const fetched = await fetchRetry(() => git(['fetch', '--quiet', 'origin', 'main'], { timeoutMs: 90_000 }));
  if (!fetched.ok) return no('offline', tail(fetched));
  const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  const target = (await git(['rev-parse', '--verify', BOARD_TRUNK])).stdout.trim();
  if (!head || !target) return no('git', `could not read HEAD or ${BOARD_TRUNK}`);
  const ahead = (await git(['rev-list', '--count', `${BOARD_TRUNK}..HEAD`])).stdout.trim();
  if (ahead !== '0') return no('unpushed', ahead);
  if (head !== target) {
    const busy = codeHooks.inUse(root);
    if (busy.length) return no('in_use', busy.join('; '));
  }
  return { ok: true, head, target };
}

const tail = (r) => String(r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 200);

export const restartJobFile = (dataDir = DATA_DIR) => path.join(dataDir, 'upgrade-restart.json');

/**
 * Linux under systemd: hands the restart to `upgrade-local.mjs --restart` in a
 * transient unit, which stops the board, pulls, installs, builds, starts it
 * again and rolls back on a failure. Returns the job's id.
 */
export async function spawnCodeRestart({
  root = ROOT, unit, port = config.port, dataDir = DATA_DIR, start = startTransient, jobId = `u-${Date.now().toString(36)}`,
}) {
  const script = path.join(root, 'server', 'upgrade-local.mjs');
  if (!existsSync(script)) throw new Error(`${script} is missing`);
  const stopPost = [process.execPath, script, '--ensure-started', '--unit', unit, '--root', root];
  const argv = [process.execPath, script, '--restart', '--job', jobId, '--unit', unit, '--port', String(port), '--root', root, '--data', dataDir];
  const bad = [...stopPost, ...argv, process.env.TMPDIR ?? ''].filter((a) => a && !SAFE_ARG_RE.test(a));
  if (bad.length) throw new Error(`a path systemd cannot take as is: ${bad.join(', ')}`);
  const env = process.env.TMPDIR ? [`--setenv=TMPDIR=${process.env.TMPDIR}`] : [];
  await start(`hfsmon-restart-code-${jobId}`, [...env, `--property=ExecStopPost='${stopPost.join(' ')}'`, '--property=TimeoutStopSec=1800', ...argv].join(' '));
  return jobId;
}
