import { machines, machineFor, ensureHome } from './machine.js';
import {
  listProjects, projectOf, baseBranchOf, machineOptionsOf, setMachineAuthorised, setInstallChoice,
} from './projects.js';
import { config, configEvents } from './config.js';
import { runnerEvents, runnerHealth } from './runner-client.js';
import {
  ensureCheckout, checkoutStatus, checkoutHooks, backgroundEligible, projectRepo, CheckoutError,
  checkoutWasReady, forgetCheckout, installOutcome, installTried, checkoutShape, adoptCheckout, assertArrivalAllowed,
} from './checkout.js';
import { startPrepare, dependenciesMissing, installerLabel } from './prepare.js';

/**
 * Background cloning: gets each project onto every runner that hosts it by
 * convention, and is authorised to have it, before a chat or a task needs it
 * there. It also records as authorised the correct copies it finds on a runner
 * the owner never decided about, and applies the owner's choices (the API).
 *
 * This only decides *what* to clone and *when*. The clone itself is
 * `ensureCheckout` (or `startPrepare` where installing dependencies was
 * accepted), so it shares the job and the per-machine queue with everything
 * else. A checkout folder that is already there is left alone: not even
 * fetched, since a fetch job would hold back a board upgrade.
 *
 * An accepted install is owed while none has been attempted in that checkout
 * since the board started (a restart forgets, a skipped one was not attempted)
 * and it has a lockfile and no `node_modules`.
 *
 * What it starts is checked again at its turn in the queue, and once it ends it
 * is started over if the convention has moved the path meanwhile (`stillWanted`).
 *
 * A failed clone is tried again when its runner becomes reachable or its config
 * is edited, when a sweep is asked for (an import, a runner taken back in) or by
 * hand; never by the timer, except one the board's update put off
 * (`retriesAfterUpgrade`).
 */

export const bgCloneHooks = {
  /** How often runners that are down, or still owed a sweep, are looked at again. */
  intervalMs: 5 * 60_000,
};

/** Runners whose last look at every project got through with nothing put off. */
const swept = new Set();

const unfinished = (job) => job.status === 'queued' || job.status === 'running';
const runnerNames = () => Object.entries(machines()).filter(([, m]) => m.kind === 'runner').map(([name]) => name);
const complain = (what, e) => console.error(`[bgclone] ${what}: ${e.message}`);

/**
 * What is asked again when a job this started reaches its turn: the project may
 * have been removed or moved, its permission removed, or the install answer changed.
 */
function stillWantedOf(machine, project, repoPath) {
  const rootOf = () => config.machines?.[machine]?.projectsRoot;
  const root = rootOf();
  const clone = () => {
    const { eligible, reason } = backgroundEligible(machine, project);
    // A runner that stopped answering is left for the clone itself to report,
    // unless its `projectsRoot` was edited: the path is then another one.
    if (!eligible) return reason === 'home_unknown' && rootOf() === root;
    return machineFor(machine, project).repoPath === repoPath;
  };
  // A sweep skips a job still going, so a path that moved under it is swept here.
  const sweepIfMoved = async () => {
    await ensureHome(machine).catch(() => {});
    if (backgroundEligible(machine, project).eligible && machineFor(machine, project).repoPath !== repoPath) {
      await sweep(machine, project);
    }
  };
  return {
    clone,
    install: () => clone() && machineOptionsOf(project, machine).install === 'yes',
    settled: () => { sweepIfMoved().catch((e) => complain(`${project} on ${machine}`, e)); },
  };
}

/** Starts the job and does not wait for it; how it ends is read from its status. */
function launch(machine, project, repoPath) {
  const stillWanted = stillWantedOf(machine, project, repoPath);
  if (machineOptionsOf(project, machine).install === 'yes') {
    startPrepare(machine, project, { stillWanted }).catch((e) => {
      // Refused before there was a job (409: the board started updating): owed.
      if (e.status === 409) swept.delete(machine);
      else complain(`${project} on ${machine}`, e);
    });
    return;
  }
  // The job records its own failure.
  ensureCheckout(machine, project, { stillWanted }).catch(() => {});
}

/**
 * A correct copy found on a runner counts as permission while the owner has not
 * decided. Every kind of path counts; nothing is fetched and no job starts.
 */
async function adoptWhatIsThere(name, project) {
  if (machineOptionsOf(project, name).authorised !== null || unfinished(checkoutStatus(name, project))) return;
  const repo = projectRepo(project);
  if (!repo) return;
  let machine;
  try {
    machine = machineFor(name, project);
  } catch {
    return;   // no path for it there
  }
  if (await checkoutShape(machine, { repo, baseBranch: baseBranchOf(project) }) === 'ready') adoptCheckout(name, project);
}

/**
 * Whether the sweep will itself run again what the board's update put off: an
 * eligible pair that still lacks its clone, or an accepted install. Anything
 * else is only retried by hand.
 */
function retriesAfterUpgrade(machine, project) {
  return checkoutStatus(machine, project).code === 'upgrading'
    && backgroundEligible(machine, project).eligible
    && (!checkoutWasReady(machine, project) || machineOptionsOf(project, machine).install === 'yes');
}

/** Whether this pair is to be started now, leaving aside what is on the runner's disk. */
function wanted(machine, project, retryFailed) {
  if (!backgroundEligible(machine, project).eligible) return false;
  const job = checkoutStatus(machine, project);
  if (unfinished(job)) return false;
  return retryFailed || job.status !== 'failed' || retriesAfterUpgrade(machine, project);
}

/**
 * Whether a checkout that is already there still waits for its accepted
 * install: the board's update put it off, or none was attempted there. A failed
 * one is only retried by hand, whatever jobs came after it; a job that failed
 * before reaching its install attempted none (the timer still leaves a failed
 * job alone, see `wanted`).
 */
async function installOwed(name, project, machine) {
  if (machineOptionsOf(project, name).install !== 'yes') return false;
  if (checkoutStatus(name, project).code === 'upgrading') return true;
  if (installTried(name, project, machine.repoPath)) return false;
  return dependenciesMissing(machine);
}

async function sweepRunner(name, projects, { retryFailed, complete }) {
  const started = [];
  let putOff = false;
  // A job still going may be another path's: this runner is looked at again.
  let busy = false;
  try {
    if (checkoutHooks.holdsNewWork()) {
      swept.delete(name);
      return started;
    }
    await ensureHome(name);
    for (const project of projects) {
      busy ||= unfinished(checkoutStatus(name, project));
      await adoptWhatIsThere(name, project);
      if (!wanted(name, project, retryFailed)) continue;
      const base = machines()[name];
      const machine = machineFor(name, project);
      const present = await base.fs.exists(machine.repoPath);
      if (present && !await installOwed(name, project, machine)) {
        // A clone the update put off, there by now: nothing is left to run.
        if (retriesAfterUpgrade(name, project) && !checkoutWasReady(name, project)) forgetCheckout(name, project);
        continue;
      }
      // All of this may have changed while the runner was being asked.
      if (checkoutHooks.holdsNewWork()) {
        putOff = true;
        break;
      }
      if (!wanted(name, project, retryFailed)) continue;
      launch(name, project, machine.repoPath);
      started.push({ machine: name, project });
    }
  } catch (e) {
    putOff = true;
    // An unreachable runner is expected, and already reported by the client.
    if (e.code !== 'runner_unreachable' && e.code !== 'RUNNER_OFFLINE') complain(`sweep of ${name}`, e);
  }
  if (putOff || (complete && busy)) swept.delete(name);
  else if (complete) swept.add(name);
  return started;
}

/**
 * Starts the missing clones. Resolves once they are started, not finished, and
 * never rejects.
 *
 * @param {string} [machine] only this runner; every runner when omitted.
 * @param {string} [project] only this project; every project when omitted.
 * @param {{retryFailed?: boolean}} [options] false leaves failed clones alone,
 *   other than those the board's own update put off.
 * @returns {Promise<{machine: string, project: string}[]>} what was started.
 */
export async function sweep(machine, project, { retryFailed = true } = {}) {
  try {
    const names = runnerNames().filter((name) => !machine || name === machine);
    const projects = project ? [project] : listProjects().map((p) => p.id);
    const results = await Promise.all(names.map((name) => sweepRunner(name, projects, { retryFailed, complete: !project })));
    return results.flat();
  } catch (e) {
    complain('sweep', e);
    return [];
  }
}

/** Asks a runner for `/info` (which is also what notices it is back), then sweeps it. */
async function probeAndSweep(name, { retryFailed }) {
  try {
    await machines()[name]?.info();
  } catch {
    swept.delete(name);
    return;
  }
  await sweep(name, undefined, { retryFailed });
}

const owesUpgradeRetry = (name) => listProjects().some((p) => retriesAfterUpgrade(name, p.id));

/**
 * One turn of the fallback timer, for a board with no browser open: nothing
 * else would notice a runner coming back. Never rejects.
 */
export async function retryTick() {
  try {
    const due = runnerNames().filter((name) => !swept.has(name)
      || runnerHealth(name)?.online === false || owesUpgradeRetry(name));
    await Promise.all(due.map((name) => probeAndSweep(name, { retryFailed: false })));
  } catch (e) {
    complain('retry', e);
  }
}

/** Each runner's config as last seen, to tell a new or edited one after a reload. */
let specs = new Map();
const currentSpecs = () => new Map(runnerNames().map((name) => [name, JSON.stringify(config.machines?.[name])]));

const onReachable = ({ machine }) => { void sweep(machine); };

async function onConfigChange() {
  try {
    const before = specs;
    specs = currentSpecs();
    for (const name of [...swept]) if (!specs.has(name)) swept.delete(name);
    await Promise.all([...specs].map(async ([name, spec]) => {
      const changed = before.get(name) !== spec;
      // A reload that rebuilds the runners also forgets their `home`.
      if (!changed && machines()[name].home) return;
      swept.delete(name);
      // A new runner has no health yet, but a removed and re-added one does:
      // `reachable` alone would miss it.
      await probeAndSweep(name, { retryFailed: changed });
    }));
  } catch (e) {
    complain('config change', e);
  }
}

let timer = null;

/**
 * Starts reacting to runners that appear, to config reloads and to the fallback
 * timer. Call it before the first `info()` of each runner, whose answer is what
 * triggers the first sweep. Calling it again does nothing.
 */
export function startBgClone() {
  if (timer) return;
  specs = currentSpecs();
  runnerEvents.on('reachable', onReachable);
  configEvents.on('change', onConfigChange);
  timer = setInterval(() => { void retryTick(); }, bgCloneHooks.intervalMs);
  timer.unref?.();
}

export function stopBgClone() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  runnerEvents.off('reachable', onReachable);
  configEvents.off('change', onConfigChange);
}

/** For tests: stop, and forget which runners were swept. */
export function resetBgClone() {
  stopBgClone();
  swept.clear();
  specs = new Map();
}

function requireKnown(projectId, machineName) {
  if (!projectOf(projectId)) throw new CheckoutError(`There is no project "${projectId}"`, 'unknown_project', 404);
  if (machineName !== undefined && !Object.hasOwn(machines(), machineName)) {
    throw new CheckoutError(`There is no machine "${machineName}" in config.machines`, 'unknown_machine', 404);
  }
}

async function rowOf(projectId, name) {
  const local = machines()[name].kind === 'local';
  // A runner known to be down is not asked: the answer would only be a wait.
  const reachable = local || runnerHealth(name)?.online !== false;
  if (!local && reachable) await ensureHome(name).catch(() => {});

  let machine = null;
  try { machine = machineFor(name, projectId); } catch { /* no path there */ }
  const repoPath = machine?.repoPath ?? null;

  let present = null;
  let checkout = null;
  let nodeModules = null;
  let installer = null;
  let noLockfile = null;
  if (reachable && repoPath) {
    try {
      present = await machine.fs.exists(repoPath);
      nodeModules = await machine.fs.exists(machine.path.join(repoPath, 'node_modules'));
      const repo = projectRepo(projectId);
      if (!present) checkout = 'missing';
      else if (local) checkout = 'ready';
      else if (repo) checkout = await checkoutShape(machine, { repo, baseBranch: baseBranchOf(projectId) });
      if (checkout === 'ready') {
        adoptCheckout(name, projectId);
        installer = await installerLabel(machine);
        noLockfile = installer === null;
      }
    } catch { /* it stopped answering: what is left stays unknown */ }
  }

  // Read after the adoption above, which both of these depend on.
  const { eligible, reason } = backgroundEligible(name, projectId);
  const { authorised, install } = machineOptionsOf(projectId, name);
  const job = checkoutStatus(name, projectId);
  return {
    machine: name,
    kind: local ? 'local' : 'runner',
    eligible,
    reason,
    authorised,
    present,
    checkout,
    repoPath,
    nodeModules,
    installer,
    noLockfile,
    installOutcome: repoPath ? installOutcome(name, projectId, repoPath) : null,
    job: { status: job.status, step: job.step, error: job.error, code: job.code ?? null, skipped: job.skipped },
    // Whether what the update put off will run without anyone asking.
    deferred: retriesAfterUpgrade(name, projectId) && !(present && install !== 'yes' && !checkoutWasReady(name, projectId)),
    install,
  };
}

/**
 * One project on one machine, as the API shows it. `present` and `nodeModules`
 * are null when they cannot be known (no path there, or the runner does not
 * answer).
 *
 * @throws {CheckoutError} 404 on an unknown project or machine.
 */
export async function machineRow(projectId, machineName) {
  requireKnown(projectId, machineName);
  return rowOf(projectId, machineName);
}

/**
 * One row per configured machine, the board's own included.
 *
 * @throws {CheckoutError} 404 on an unknown project.
 */
export async function machineRows(projectId) {
  requireKnown(projectId);
  return Promise.all(Object.keys(machines()).map((name) => rowOf(projectId, name)));
}

/**
 * The retry asked for by hand, which needs no background cloning to be possible
 * there. A path written in the config is still only checked, unless installing
 * was accepted.
 *
 * @returns {Promise<object>} the job's state right after starting.
 * @throws {CheckoutError|import('./prepare.js').PrepareError} with the HTTP `status` it deserves;
 *   `not_authorised` where there is no checkout and no permission to clone one.
 */
export async function retryClone(machineName, projectId) {
  requireKnown(projectId, machineName);
  if (machines()[machineName].kind === 'local') {
    throw new CheckoutError(`${machineName} is this board's own machine: there is nothing to clone`, 'local', 400);
  }
  if (!projectRepo(projectId)) {
    throw new CheckoutError(`The project "${projectId}" has no GitHub repository (owner/name) to clone`, 'no_repo', 400);
  }
  if (machineOptionsOf(projectId, machineName).install === 'yes') return startPrepare(machineName, projectId);
  await ensureHome(machineName).catch(() => {});
  let machine = null;
  try { machine = machineFor(machineName, projectId); } catch { /* the job says why */ }
  if (machine) await assertArrivalAllowed(machine, projectId);
  if (!unfinished(checkoutStatus(machineName, projectId)) && checkoutHooks.holdsNewWork()) {
    throw new CheckoutError('The board is updating: retry when the update has finished', 'upgrading', 409);
  }
  // The job is registered before the promise comes back.
  ensureCheckout(machineName, projectId).catch(() => {});
  return checkoutStatus(machineName, projectId);
}

const CHOICE_KEYS = ['take', 'install'];
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The whole request is checked before anything of it is saved. */
function checkedChoices(choices) {
  const invalid = (message) => new CheckoutError(message, 'invalid_options', 400);
  if (!isObject(choices) || !Object.keys(choices).length) throw invalid('machines must name at least one machine');
  return Object.entries(choices).map(([name, choice]) => {
    if (!Object.hasOwn(machines(), name)) {
      throw new CheckoutError(`There is no machine "${name}" in config.machines`, 'unknown_machine', 404);
    }
    if (!isObject(choice) || Object.keys(choice).some((key) => !CHOICE_KEYS.includes(key))) {
      throw invalid(`machines.${name}: expected take and/or install`);
    }
    if (choice.take !== undefined) {
      if (typeof choice.take !== 'boolean') throw invalid(`machines.${name}.take must be true or false`);
      if (machines()[name].kind === 'local') throw invalid(`machines.${name}.take: nothing is cloned on the board's own machine`);
    }
    if (choice.install !== undefined && choice.install !== 'yes' && choice.install !== 'no') {
      throw invalid(`machines.${name}.install must be "yes" or "no"`);
    }
    return [name, choice];
  });
}

/** Starts what a saved choice asks for and is not there yet; never waits for it. */
async function actOnChoice(projectId, name, choice) {
  const saved = { outcome: 'saved' };
  const alreadyThere = { outcome: 'already_there' };
  const started = { outcome: 'started' };
  const refused = (code, error) => ({ outcome: 'refused', ...(code ? { code } : {}), error });
  const asked = choice.take === true || choice.install === 'yes';
  try {
    const row = await rowOf(projectId, name);
    const installed = row.nodeModules === true && row.installOutcome !== 'failed';
    if (row.kind === 'local') {
      if (choice.install !== 'yes') return saved;
      if (row.checkout === 'ready' && installed) return alreadyThere;
      await startPrepare(name, projectId);
      return started;
    }
    if (row.checkout === null) {
      // Unknown: an offline runner is just saved; one that can never take it says so.
      if (asked && (row.reason === 'no_repo' || row.reason === 'projects_root_off')) {
        return refused(row.reason, `The board has no way to put "${projectId}" on ${name} (${row.reason})`);
      }
      return saved;
    }
    if (row.checkout === 'missing') {
      if (row.authorised !== true) return saved;
      const written = row.reason === 'default_project' || row.reason === 'explicit_path';
      if (written && row.install !== 'yes') {
        return refused('missing', `There is no checkout at ${row.repoPath} on ${name}. That path is set in the board's config, `
          + 'so it is only cloned when installing dependencies is chosen too (or clone it there by hand).');
      }
      await retryClone(name, projectId);
      return started;
    }
    if (row.checkout !== 'ready') {
      return asked ? refused(row.checkout, `Something else is at ${row.repoPath} on ${name}: fix it by hand`) : saved;
    }
    if (choice.install === 'yes' && !installed) {
      await startPrepare(name, projectId);
      return started;
    }
    return asked ? alreadyThere : saved;
  } catch (e) {
    return refused(e.code, e.message);
  }
}

/**
 * The owner's choices for a project, by machine: saves them all, then starts
 * what they ask for and is not there yet, without waiting for it.
 *
 * @param {string} projectId
 * @param {Object<string, {take?: boolean, install?: 'yes'|'no'}>} choices `take`
 *   gives or removes the permission to put the project on that runner.
 * @returns {Promise<{results: Object<string, {outcome: 'saved'|'already_there'|'started'|'refused', code?: string, error?: string}>, machines: object[]}>}
 * @throws {CheckoutError} 400 or 404; nothing is saved then.
 */
export async function applyMachineChoices(projectId, choices) {
  requireKnown(projectId);
  const list = checkedChoices(choices);
  for (const [name, { take, install }] of list) {
    if (take !== undefined) setMachineAuthorised(projectId, name, take);
    if (install !== undefined) setInstallChoice(projectId, name, install);
  }
  const results = await Promise.all(list.map(async ([name, choice]) => [name, await actOnChoice(projectId, name, choice)]));
  return { results: Object.fromEntries(results), machines: await machineRows(projectId) };
}
