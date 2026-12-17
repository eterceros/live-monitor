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
import { fileURLToPath } from 'node:url';
import { checkoutUse, descendants, listProcesses } from './procscan.js';
import { readHosting } from './runner/hosting.js';
import { unitFromCgroup } from './systemd.js';

export const DEFAULT_RUNNER_UNITS = ['livemon-runner.service', 'hfsmon-runner.service'];
export const RESTART_DELAY = '3s';
export const GUARD_SCRIPT = fileURLToPath(new URL('../restart-if-idle.mjs', import.meta.url));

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
 * What the runner itself says it hosts (`<data dir>/runner-hosting.json`,
 * written by it), or, without that file for this very process, `processReport`.
 */
export function hostedReport(runner, { dataDir = null, ...opts } = {}) {
  let v = null;
  try { v = JSON.parse(readFileSync(path.join(dataDir, 'runner-hosting.json'), 'utf8')); } catch { /* none */ }
  const h = v?.pid === runner.pid ? readHosting(v) : null;
  if (!h) return processReport(runner, opts);
  return {
    items: [
      ...h.claude.map((c) => ({ kind: 'claude', what: c.cwd ?? `pid ${c.pid}` })),
      ...h.daemons.map((d) => ({ kind: 'daemon', what: `${d.bin} in ${d.cwd ?? '?'}` })),
      ...h.exec.map((e) => ({ kind: 'exec', what: e.cwd ?? '?' })),
    ],
  };
}

/**
 * Restarts the sibling runner if it is idle, or `force`. `hosted({ unit, pid })`
 * answers `{ items: [{ kind, what }] }`, or null/throws when unknown = busy.
 * Returns `{ status, unit, cut, error? }`: `absent`, `scheduled` (the restart
 * fires `RESTART_DELAY` later, after the caller got its answer), `busy` (left
 * pending; `cut` says what it would end, null when unknown) or `error`.
 */
export async function restartSibling({ root, boardUnit, units, run, force = false, hosted = processReport, procRoot = '/proc', stamp = Date.now().toString(36), settleMs = 15_000, dataDir = path.join(root, 'server', 'data'), now = Date.now, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) }) {
  const runner = await findRunner({ root, boardUnit, units, run, procRoot });
  if (!runner) return { status: 'absent', unit: null, cut: [] };
  let report = null;
  // Plain commands (the msi board polling, a git read) come and go: give them
  // a moment to end before calling the runner busy.
  const until = now() + settleMs;
  for (;;) {
    try { report = await hosted(runner, { procRoot }); } catch { report = null; }
    const items = Array.isArray(report?.items) ? report.items : [];
    if (force || !items.length || items.some((c) => c.kind !== 'exec') || now() >= until) break;
    await sleep(500);
  }
  const cut = Array.isArray(report?.items) ? report.items : null;
  if (!force && (!cut || cut.length)) return { status: 'busy', unit: runner.unit, cut };
  const r = await run('systemd-run', [
    '--user', '--collect', '--quiet', `--unit=hfsmon-restart-runner-${stamp}`, '--timer-property=AccuracySec=1s', `--on-active=${RESTART_DELAY}`,
    // Unless forced, the transient unit looks again just before restarting.
    ...(force
      ? ['systemctl', '--user', 'restart', runner.unit]
      : [process.execPath, GUARD_SCRIPT, '--unit', runner.unit, '--data', dataDir]),
  ]);
  if (r.code !== 0) {
    return { status: 'error', unit: runner.unit, cut, error: String(r.stderr || r.stdout || `systemd-run exited ${r.code}`).trim().slice(-300) };
  }
  return { status: 'scheduled', unit: runner.unit, cut };
}

/**
 * The last look, from the transient unit, before an unforced restart fires: a
 * session or server started since the decision keeps the runner as it is, and
 * so does a command that outlives `execWaitMs` (an install, a build, tests).
 * A command that ends within it is waited for. Returns `restarted`, `busy` or
 * `error`.
 */
export async function restartIfIdle({
  unit, dataDir, run, procRoot = '/proc', execWaitMs = 15_000, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), now = Date.now,
}) {
  const pid = await mainPid(run, unit);
  if (pid) {
    const until = now() + execWaitMs;
    for (;;) {
      const report = hostedReport({ unit, pid }, { dataDir, procRoot });
      if (!report || report.items.some((c) => c.kind !== 'exec')) return 'busy';
      if (!report.items.length) break;
      if (now() >= until) return 'busy';
      await sleep(500);
    }
  }
  return (await run('systemctl', ['--user', 'restart', unit])).code === 0 ? 'restarted' : 'error';
}

/** What would be cut, in one line. */
export function cutSummary(cut, max = 10) {
  if (!cut) return 'what it hosts is unknown';
  const shown = cut.slice(0, max).map((c) => `${c.kind}: ${c.what}`).join('; ');
  return cut.length > max ? `${shown}; and ${cut.length - max} more` : shown;
}
