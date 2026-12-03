import { readFileSync } from 'node:fs';
import path from 'node:path';
import { run } from './exec.js';

/**
 * The systemd user manager, as seen from a process it runs: which unit this
 * process lives in, whether the manager answers, and the `systemd-run --user`
 * command line that starts a transient unit outside this process's cgroup —
 * so that stopping or restarting this process's own unit does not take the
 * transient one down with it.
 *
 * Shared by the runner (`/info` reports its unit), the board's upgrade (a
 * Linux board hands over to `upgrade-local.mjs`) and the board's restart.
 */

const UNIT_RE = /^[A-Za-z0-9@_.:-]+\.service$/;
const USER_MANAGER_RE = /^user@\d+\.service$/;
/** A transient unit name this module writes into a shell command: nothing to quote. */
export const TRANSIENT_NAME_RE = /^[A-Za-z0-9_.:-]+$/;

/**
 * The systemd user service a process lives in, from the text of
 * `/proc/self/cgroup` (cgroup v2 `0::/path` or v1 `N:name=systemd:/path`).
 * Only a service under a `user@<uid>.service` manager counts; a session scope,
 * a system service or anything unparseable is `null`. Returns the full name,
 * `.service` included.
 */
export function unitFromCgroup(text) {
  if (typeof text !== 'string') return null;
  const paths = [];
  for (const line of text.split('\n')) {
    const i = line.indexOf(':');
    const j = i < 0 ? -1 : line.indexOf(':', i + 1);
    if (j < 0) continue;
    const hierarchy = line.slice(i + 1, j);
    if (hierarchy === '' || hierarchy === 'name=systemd') paths.push([hierarchy, line.slice(j + 1).trim()]);
  }
  paths.sort((a, b) => (a[0] === '' ? -1 : 0) - (b[0] === '' ? -1 : 0));
  for (const [, p] of paths) {
    const segs = p.split('/').filter(Boolean);
    const mgr = segs.findIndex((x) => USER_MANAGER_RE.test(x));
    if (mgr < 0) continue;
    for (let k = segs.length - 1; k > mgr; k--) {
      if (segs[k].endsWith('.service')) return UNIT_RE.test(segs[k]) ? segs[k] : null;
    }
  }
  return null;
}

/**
 * The user unit whose cgroup this process sits in, or null (not Linux, not a
 * user service). Only the cgroup: a process started by hand from a session of
 * another unit sits in that unit's cgroup too. `ownUnit()` is the checked answer.
 */
export function readOwnUnit() {
  if (process.platform !== 'linux') return null;
  try { return unitFromCgroup(readFileSync('/proc/self/cgroup', 'utf8')); } catch { return null; }
}

/**
 * A `systemd-run --user` transient unit gets the user manager's environment,
 * not the calling unit's `Environment=PATH=…`: without these, `claude` does not
 * resolve there. `XDG_RUNTIME_DIR` is what lets `--user` find the bus from a
 * process a service started.
 */
export const SYSTEMD_ENV = 'export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"';

/** The shell line that starts `rest` in a transient user unit named `unit`. */
export const systemdRun = (unit, rest) =>
  `${SYSTEMD_ENV}; systemd-run --user --collect --quiet --unit=${unit} --setenv=PATH="$PATH" --setenv=HOME="$HOME" --working-directory="$HOME" ${rest}`;

const realRun = (...args) => run(...args);

/**
 * Seam: every command this module sends to the user manager goes through
 * `systemdHooks.run`. Tests replace it with a recorder and read the command
 * lines; the real one is refused under test (see `runningUnderTest`).
 */
export const systemdHooks = { run: realRun };

const TEST_ENTRY = /[\\/]server[\\/]test[\\/][^\\/]+\.test\.mjs$/;

/**
 * True in a test process however it was started: under the runner
 * (`NODE_TEST_CONTEXT`), with `--test` in this process's own flags, or a test
 * file run directly with `node x.test.mjs`. The same signals `config.js` reads.
 */
export function runningUnderTest() {
  if (process.env.NODE_TEST_CONTEXT) return true;
  if (process.execArgv.some((a) => a === '--test' || a.startsWith('--test-'))) return true;
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
  return TEST_ENTRY.test(entry);
}

/**
 * The real manager is never touched from a test: the tests may well run inside
 * a live unit's cgroup (an agent session under the runner), and a stray
 * `systemctl restart` there would cut that session — or restart the runner.
 */
function systemctlRun(what, file, args, opts) {
  if (systemdHooks.run === realRun && runningUnderTest()) {
    return Promise.reject(new Error(`refusing to ${what} under node --test`));
  }
  return systemdHooks.run(file, args, opts);
}

/** True when `systemctl --user` reaches the user manager from this process. */
export async function systemdUsable() {
  if (process.platform !== 'linux') return false;
  const r = await systemctlRun('query systemd', 'sh', ['-c', `${SYSTEMD_ENV}; systemctl --user show --property=Version --value`], { timeoutMs: 15_000 });
  return r.ok && Boolean(r.stdout.trim());
}

/** The `MainPID` systemd reports for a user unit, or null. */
async function mainPidOf(unit) {
  const r = await systemctlRun('query systemd', 'sh', ['-c', `${SYSTEMD_ENV}; systemctl --user show -p MainPID --value ${unit}`], { timeoutMs: 15_000 });
  const pid = r.ok ? Number(r.stdout.trim()) : NaN;
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * The unit of the cgroup, accepted only when its `MainPID` is this very
 * process. On dev-worker1 every agent session lives in the cgroup of
 * `livemon-runner.service`: a board started by hand from one would otherwise
 * take the runner for its own unit, and «Reiniciar» would restart the runner.
 * A unit started through `env … node` still has node as its MainPID (`env`
 * execs). The parts are injectable for tests.
 */
export async function verifiedOwnUnit({ unit = readOwnUnit(), pid = process.pid, mainPid = mainPidOf } = {}) {
  if (!unit) return null;
  try {
    return (await mainPid(unit)) === pid ? unit : null;
  } catch {
    return null;
  }
}

let ownUnitValue = null;
let ownUnitLookup = null;

/**
 * Looks the unit up once (at boot) and keeps the answer for `ownUnit()`, which
 * callers need synchronously. Until it settles, and when it fails, there is no
 * unit: the board then neither restarts nor updates itself.
 */
export function resolveOwnUnit() {
  ownUnitLookup ??= verifiedOwnUnit().then((u) => { ownUnitValue = u; return u; }, () => null);
  return ownUnitLookup;
}

/** The checked unit of this process, or null (see `resolveOwnUnit`). */
export const ownUnit = () => ownUnitValue;

/**
 * Starts `rest` (already shell-safe) in a transient user unit and resolves once
 * systemd has accepted it; rejects with what `systemd-run` said otherwise.
 */
export async function startTransient(unit, rest) {
  if (!TRANSIENT_NAME_RE.test(String(unit))) throw new Error(`invalid unit name: ${unit}`);
  const r = await systemctlRun('start a systemd unit', 'sh', ['-c', systemdRun(unit, rest)], { timeoutMs: 30_000 });
  if (!r.ok) {
    const said = String(r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-3).join(' | ');
    throw new Error(`systemd-run could not start ${unit} (exit ${r.code})${said ? `: ${said}` : ''}`);
  }
}
