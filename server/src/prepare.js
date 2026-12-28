import { machines, machineFor, ensureHome } from './machine.js';
import { projectOf } from './projects.js';
import { detectPackageManager, installCommand } from './pkgmanager.js';
import { installMissed, installPassEnv } from './stack.js';
import {
  ensureCheckout, checkoutStatus, checkoutsBusy, checkoutHooks, projectRepo, resetCheckouts, assertArrivalAllowed,
} from './checkout.js';

/**
 * «Prepare»: puts a registered project on a runner so tasks of that project can
 * run there — clone it under the runner's `projectsRoot`, make its worktree
 * root, install its dependencies — using only the runner's own `exec`.
 *
 * The checkout itself, the job (one per project, shared with the ones chats and
 * tasks start) and the per-machine queue for clones and installs are
 * `checkout.js`; this adds the worktree root and the dependencies.
 *
 * What this deliberately does NOT take from the caller: a URL, a path or a
 * command. The runner's token is root-equivalent, so everything that reaches it
 * is built here and in `checkout.js` from the registry: the repository is the
 * project's `repo` (`owner/name`, validated), the paths come from `machineFor`
 * (the runner's `~/src` convention or an explicit declaration), the install
 * command is one of a few fixed strings picked by `packageManager` and the
 * lockfile, and the arguments go through `exec`, never through a shell string.
 *
 * Safe to repeat: what already exists is never repeated. An existing checkout is
 * checked and fetched, not cloned again, and where there is a `node_modules` no
 * installer runs, on any machine, so an install the person made is never
 * touched. The one exception is a run that failed there: pnpm, yarn and bun run again in
 * place, while npm (whose `npm ci` removes the folder) fails with
 * `partial_install`. How a run ended is forgotten by a board restart, so an
 * install a restart cut off counts as present.
 *
 * Cloning onto a runner needs the owner's permission (`checkout.js`).
 *
 * On the board's own machine there is nothing to clone and no worktree root to
 * make: it only installs the dependencies of the project's checkout.
 */

/** Refusal with the HTTP status it deserves, and a `code` where a caller has to tell it apart. */
export class PrepareError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.name = 'PrepareError';
    this.status = status;
    this.code = code;
  }
}

export const prepareHooks = {
  installTimeoutMs: 20 * 60_000,
};

/**
 * The installer of the checkout's root lockfile, or null without one. npm keeps
 * `npm ci`: here there is never a `node_modules` to lose. pnpm on Windows has to
 * be installed already (`needs`), and so does any manager corepack cannot bring.
 */
async function installerOf(machine) {
  const pm = await detectPackageManager(machine, machine.repoPath);
  if (!pm.lockfile) return null;
  if (pm.name === 'npm') return { label: 'npm', command: 'npm ci --no-audit --no-fund' };
  const needs = machine.platform === 'win32' || pm.name === 'bun' ? pm.name : undefined;
  return { label: pm.name, command: installCommand(pm, machine.platform), ...(needs ? { needs } : {}) };
}

/**
 * What the checkout job of this project on this machine looks like, whoever
 * started it. `status`: idle, queued, running, done, failed.
 */
export function prepareStatus(machineName, projectId) {
  return checkoutStatus(machineName, projectId);
}

const hasNodeModules = (machine) => machine.fs.exists(machine.path.join(machine.repoPath, 'node_modules'));

/** `npm`, `pnpm`, `yarn`, `bun`, or null when the checkout has no lockfile. */
export async function installerLabel(machine) {
  return (await installerOf(machine))?.label ?? null;
}

/** True when this checkout has something to install and no `node_modules` yet. */
export async function dependenciesMissing(machine) {
  return !await hasNodeModules(machine) && !!await installerOf(machine);
}

const inFlight = (machineName, projectId) => checkoutsBusy().some((j) => j.machine === machineName && j.project === projectId);

/**
 * Starts a run. One already going for this project here is joined (a clone a
 * chat or a task started gets the install chained to it); its clone and its
 * install wait for those of other projects on the same machine.
 *
 * @param {object} [options]
 * @param {object} [options.stillWanted] see `ensureCheckout`; only background cloning passes it.
 * @returns {Promise<object>} the state right after starting; the run goes on in the background.
 * @throws {PrepareError} unknown machine or project, board updating; on a runner, no GitHub repo
 *   or no known path yet; on the board's machine, no checkout (`repo_path_missing`).
 * @throws {import('./checkout.js').CheckoutError} `not_authorised` (403): a runner with no
 *   checkout and no permission to get one.
 */
export async function startPrepare(machineName, projectId, { stillWanted } = {}) {
  const base = machines()[machineName];
  if (!base) throw new PrepareError(`There is no machine "${machineName}" in config.machines`, 404);
  const local = base.kind === 'local';

  if (!projectOf(projectId)) throw new PrepareError(`There is no project "${projectId}"`, 404);
  // Nothing is cloned on the board's machine, so it needs no repository.
  if (!local && !projectRepo(projectId)) throw new PrepareError(`The project "${projectId}" has no GitHub repository (owner/name) to clone`);

  // The runner's `~` is only known once it has answered (`projectsRoot`). An
  // unreachable one only matters here if the path depends on it.
  if (!local) await ensureHome(machineName).catch(() => {});
  let machine;
  try {
    machine = machineFor(machineName, projectId);
  } catch (e) {
    throw new PrepareError(e.message);
  }

  if (local && !inFlight(machineName, projectId) && !await machine.fs.exists(machine.repoPath)) {
    throw new PrepareError(`There is no checkout at ${machine.repoPath} on ${machineName}`, 400, 'repo_path_missing');
  }
  if (!local) await assertArrivalAllowed(machine, projectId);

  if (!inFlight(machineName, projectId) && checkoutHooks.holdsNewWork()) {
    throw new PrepareError('The board is updating: retry when the update has finished', 409, 'upgrading');
  }

  // The job is registered before the promise comes back; how it ends is read
  // from its status.
  ensureCheckout(machineName, projectId, { install: (m, job) => install(m, projectId, job), stillWanted }).catch(() => {});
  return prepareStatus(machineName, projectId);
}

/** What Prepare does once the checkout is ready, in its turn on the machine's queue. */
async function install(machine, projectId, { push, setStep, started, lastOutcome }) {
  const { repoPath, worktreeRoot } = machine;
  const local = machine.kind === 'local';

  // 1. Dependencies already there are never installed over: decided first.
  const installer = await installerOf(machine);
  const retrying = lastOutcome === 'failed';
  const there = await hasNodeModules(machine);
  if (there && retrying && installer?.label === 'npm') {
    throw new PrepareError(
      `The last install in ${repoPath} on ${machine.name} failed and left a node_modules, which npm would delete: `
      + `remove ${machine.path.join(repoPath, 'node_modules')} by hand, then retry`,
      409,
      'partial_install',
    );
  }

  // 2. Where the task worktrees will go (the board's machine needs nothing here).
  if (!local) {
    setStep('worktrees');
    await machine.fs.mkdir(worktreeRoot);
    push(`worktrees go in ${worktreeRoot}`);
  }

  // 3. Dependencies.
  setStep('install');
  const present = () => {
    push(`node_modules is already there on ${machine.name}: nothing is installed`);
    return 'present';
  };
  if (there && (!retrying || !installer)) return present();
  if (!installer) {
    push('no lockfile: nothing to install');
    return 'nothing';
  }
  const probe = machine.platform === 'win32' ? ['where', [installer.needs]] : ['which', [installer.needs]];
  if (installer.needs && !(await machine.exec(...probe, { timeoutMs: checkoutHooks.probeTimeoutMs })).ok) {
    throw new PrepareError(
      `This project installs with ${installer.needs}, which is not installed on ${machine.name}: install it (npm install -g ${installer.needs}) and retry`,
      400,
      'installer_missing',
    );
  }
  // Looked at again, right before the installer: it may have appeared meanwhile.
  if (!retrying && await hasNodeModules(machine)) return present();
  push(`installing with ${installer.label}`);
  started();
  // As in a task: a package's own code does not get the board's keys.
  const passEnv = await installPassEnv(projectId, machine.name);
  const r = await machine.shell(installer.command, { cwd: repoPath, passEnv, onLine: push, timeoutMs: prepareHooks.installTimeoutMs });
  if (!r?.ok) {
    const missed = await installMissed(machine, passEnv, repoPath);
    if (missed) push(missed);
    const tail = String(r?.stderr || r?.stdout || '').trim().split('\n').slice(-3).join(' | ');
    throw new Error(`${installer.label} install failed (exit ${r?.code ?? '?'}): ${tail}`);
  }
  return undefined;
}

/** For tests: forget every run. */
export function resetPrepare() {
  resetCheckouts();
}
