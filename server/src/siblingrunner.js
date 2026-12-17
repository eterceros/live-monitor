// The runner that shares a board's checkout (on dev-worker1,
// `livemon-runner.service`): finding it, saying what a restart would cut, and
// scheduling that restart. A unit restart kills its whole cgroup, so anything
// it hosts is lost; the rule is to restart only an idle one unless forced.
//
// Every command goes through the caller's `run(file, args)`: this module never
// reaches systemd by itself. Builtins only (like procscan.js and systemd.js),
// because `upgrade-local.mjs` loads it while node_modules is replaced.
import { readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { checkoutUse, descendants, listProcesses } from './procscan.js';
import { unitFromCgroup } from './systemd.js';

export const DEFAULT_RUNNER_UNITS = ['livemon-runner.service', 'hfsmon-runner.service'];
export const RESTART_DELAY = '3s';

const unitOf = (pid, procRoot) => {
  try { return unitFromCgroup(readFileSync(path.join(procRoot, String(pid), 'cgroup'), 'utf8')); } catch { return null; }
};

const mainPid = async (run, unit) => {
  const r = await run('systemctl', ['--user', 'show', '--property=MainPID', '--value', unit]);
  return r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
};

/**
 * `{ unit, pid }` of the systemd user unit whose main process runs from
 * `<root>/server` and is not the board's, or null. Without such a process
 * nothing is asked of systemd.
 */
export async function findRunner({ root, boardUnit, units = DEFAULT_RUNNER_UNITS, run, procRoot = '/proc' }) {
  const serverDir = path.join(root, 'server');
  const pids = new Set(checkoutUse(root, { procRoot }).siblings.map((p) => p.pid));
  // A runner with children is one sibling; its own cwd is what counts.
  for (const pid of pids) {
    let cwd = null;
    try { cwd = readlinkSync(path.join(procRoot, String(pid), 'cwd')); } catch { /* gone */ }
    if (cwd !== serverDir) continue;
    const candidates = new Set([unitOf(pid, procRoot), ...units].filter((u) => u && u !== boardUnit));
    for (const unit of candidates) {
      if (await mainPid(run, unit) === pid) return { unit, pid };
    }
  }
  return null;
}

/**
 * The default report of what a runner hosts: every process of its unit besides
 * itself (its descendants and whatever else sits in its cgroup). `null` means
 * it could not be read, which counts as busy.
 */
export function processReport({ unit, pid }, { procRoot = '/proc', selfPid = process.pid } = {}) {
  const procs = listProcesses(procRoot);
  if (!procs.some((p) => p.pid === pid)) return null;
  const mine = descendants(procs, selfPid);
  mine.add(selfPid);
  const below = descendants(procs, pid);
  return {
    items: procs
      .filter((p) => p.pid !== pid && !mine.has(p.pid) && (below.has(p.pid) || unitOf(p.pid, procRoot) === unit))
      .map((p) => ({ kind: 'process', what: `pid ${p.pid} ${(p.argv.join(' ') || p.comm).slice(0, 160)}` })),
  };
}

/**
 * Restarts the sibling runner if it is idle, or `force`. `hosted({ unit, pid })`
 * answers `{ items: [{ kind, what }] }`, or null/throws when unknown = busy.
 * Returns `{ status, unit, cut, error? }`: `absent`, `scheduled` (the restart
 * fires `RESTART_DELAY` later, after the caller got its answer), `busy` (left
 * pending; `cut` says what it would end, null when unknown) or `error`.
 */
export async function restartSibling({ root, boardUnit, units, run, force = false, hosted = processReport, procRoot = '/proc', stamp = Date.now().toString(36) }) {
  const runner = await findRunner({ root, boardUnit, units, run, procRoot });
  if (!runner) return { status: 'absent', unit: null, cut: [] };
  let report = null;
  try { report = await hosted(runner, { procRoot }); } catch { /* unknown */ }
  const cut = Array.isArray(report?.items) ? report.items : null;
  if (!force && (!cut || cut.length)) return { status: 'busy', unit: runner.unit, cut };
  const r = await run('systemd-run', [
    '--user', '--collect', '--quiet', `--unit=hfsmon-restart-runner-${stamp}`, `--on-active=${RESTART_DELAY}`,
    'systemctl', '--user', 'restart', runner.unit,
  ]);
  if (r.code !== 0) {
    return { status: 'error', unit: runner.unit, cut, error: String(r.stderr || r.stdout || `systemd-run exited ${r.code}`).trim().slice(-300) };
  }
  return { status: 'scheduled', unit: runner.unit, cut };
}

/** What would be cut, in one line. */
export function cutSummary(cut, max = 10) {
  if (!cut) return 'what it hosts is unknown';
  const shown = cut.slice(0, max).map((c) => `${c.kind}: ${c.what}`).join('; ');
  return cut.length > max ? `${shown}; and ${cut.length - max} more` : shown;
}
