import { EventEmitter } from 'node:events';
import { machines, machineFor, ensureHome, declaredProject, DEFAULT_PROJECTS_ROOT } from './machine.js';
import { projectOf, baseBranchOf, machineOptionsOf, adoptMachine } from './projects.js';
import { config } from './config.js';
import { DEFAULT_PROJECT_ID } from './keys.js';
import { parseGitHubRemote, detectRepo } from './repo-identity.js';
import { classifyRepoState } from './worktree.js';
import { withStaleLockRecovery } from './stalelock.js';

/**
 * "The checkout of this project is on this machine": the one step that runs
 * before anything cuts a worktree on a runner.
 *
 * One job per project and machine: a second request for the same project joins
 * the job in flight (and its log). Clones and installs go through one queue per
 * machine, one at a time; looking at a checkout that is already there does not,
 * so a usable one never waits for another project. A missing checkout is cloned
 * with the runner's own `gh` credentials (no token ever leaves the board) into a
 * reserved sibling directory, checked there, and only then renamed into place.
 * Whatever already sits at the final path is never deleted or overwritten: it is checked, and
 * what is wrong with it is reported.
 *
 * A project only arrives on a runner the owner authorised for it
 * ({@link assertAuthorised}). Nothing else is gated: a checkout already there
 * keeps working, and a correct one counts as that permission while the owner
 * has not decided ({@link adoptCheckout}).
 *
 * On the board's own machine there is nothing to clone or check: only a caller
 * that passes `install` gets a job there, and it just runs the install.
 *
 * Keep this module a leaf: `pipeline.js` imports it, so it must not import
 * `pipeline.js` or `upgrade.js` (the upgrade guard comes in as a hook).
 */

/** A refusal or failure of the checkout step; `code` says which. */
export class CheckoutError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = 'CheckoutError';
    this.code = code;
    this.status = status;
  }
}

export const checkoutHooks = {
  cloneTimeoutMs: 15 * 60_000,
  fetchTimeoutMs: 10 * 60_000,
  probeTimeoutMs: 30_000,
  /** True while a board upgrade is pending or running: nothing new is cloned or installed. */
  holdsNewWork: () => false,
  /** Swappable by tests whose origins are not GitHub URLs. */
  readiness: checkoutReadiness,
};

/**
 * Refuses to put a project on a runner nobody authorised it for. The board's
 * own machine passes: nothing is ever cloned there.
 *
 * @param {string} machine
 * @param {string} project
 * @throws {CheckoutError} `not_authorised` (403), with `.machine` and `.project`.
 */
export function assertAuthorised(machine, project) {
  if (machine === 'local' || machines()[machine]?.kind === 'local') return;
  if (machineOptionsOf(project, machine).authorised === true) return;
  const error = new CheckoutError(
    `The project "${project}" is not authorised on ${machine}, so it is not cloned there: authorise it for that runner and retry`,
    'not_authorised',
    403,
  );
  throw Object.assign(error, { machine, project });
}

/**
 * The refusal a caller must see at once rather than on a job: a runner with no
 * checkout and no permission to get one. A runner that cannot be asked passes,
 * and its job says what is wrong.
 *
 * @param {object} machine the project's view of it (`machineFor`).
 * @param {string} project
 * @throws {CheckoutError} `not_authorised`.
 */
export async function assertArrivalAllowed(machine, project) {
  if (machineOptionsOf(project, machine.name).authorised === true) return;
  let there;
  try {
    there = await machine.fs.exists(machine.repoPath);
  } catch {
    return;
  }
  if (!there) assertAuthorised(machine.name, project);
}

/**
 * A correct copy already on a runner counts as permission: stores it while the
 * owner has not decided. A permission removed (`false`) is never granted again.
 */
export function adoptCheckout(machine, project) {
  if (machines()[machine]?.kind !== 'runner' || !projectOf(project)) return;
  if (machineOptionsOf(project, machine).authorised !== null) return;
  try {
    adoptMachine(project, machine);
  } catch (e) {
    // The copy keeps working without it; it is looked at again next time.
    console.error(`[checkout] could not record that ${project} is on ${machine}: ${e.message}`);
  }
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const KEEP_LINES = 30;

/** git/gh words for "these credentials cannot read that repository". */
const NO_ACCESS_RE = /could not resolve to a repository|repository not found|not logged in|gh auth login|authentication failed|permission denied \(publickey\)|could not read (username|password)|terminal prompts disabled|HTTP 40[134]|correct access rights|write access to repository not granted/i;

/**
 * `change` fires with `{machine, project, status, step, error, code, skipped}` each time
 * a job's status or step changes; never for a log line.
 */
export const checkoutEvents = new EventEmitter();

/** `${machine}\n${project}` -> the last (or current) job. */
const jobs = new Map();
/** machine -> promise that settles when its last queued clone or install does. */
const queues = new Map();

const keyOf = (machine, project) => `${machine}\n${project}`;
const tail = (r) => String(r?.stderr || r?.stdout || '').trim().split('\n').slice(-3).join(' | ');

/**
 * The GitHub `owner/name` of a project, or null. A project may leave it unset
 * and have it read from the `origin` of the board's own checkout, as
 * `github.js` does.
 */
export function projectRepo(projectId) {
  const project = projectOf(projectId);
  const declared = typeof project?.repo === 'string' ? project.repo.trim() : '';
  if (declared) return REPO_RE.test(declared) ? declared : null;
  if (projectId === DEFAULT_PROJECT_ID) return config.github.repo ?? detectRepo(config.project.repoPath);
  return detectRepo(project?.repoPath);
}

/** `owner/name` of an origin URL, also with a login in HTTPS or in `ssh://` form. */
function originRepo(url) {
  return parseGitHubRemote(String(url ?? '').trim()
    .replace(/^https:\/\/[^@/]+@/, 'https://')
    .replace(/^ssh:\/\/git@github\.com(?::22)?\//, 'git@github.com:'));
}

function noAccess(repo, machineName, detail) {
  return new CheckoutError(
    `Runner "${machineName}" cannot read the GitHub repository ${repo}. `
    + `On ${machineName}, run \`gh auth login\` (then \`gh auth setup-git\`) with an account that can read ${repo}, and retry. (${detail})`,
    'no_access',
  );
}

/**
 * Is the checkout at `repoPath` (default `machine.repoPath`) usable for `repo`?
 * In order: it is a git checkout, its `origin` is `repo`, a fetch works and
 * `origin/<baseBranch>` resolves. Changes nothing but remote-tracking refs.
 *
 * @returns {Promise<{ready: true} | {ready: false, code: string, reason: string, error: Error}>}
 *   `code`: `missing` (nothing at the path), `incomplete`, `no_repo`,
 *   `no_remote`, `wrong_origin`, `no_access`, `fetch_failed`, `empty_repo`,
 *   `remote_empty`, `base_missing`. `error` is what to throw (a
 *   `RepoStateError` for the repository states).
 * @throws if the runner cannot be reached.
 */
export async function checkoutReadiness(machine, {
  repo, baseBranch = 'main', repoPath = machine.repoPath, onLine, fetchTimeoutMs = checkoutHooks.fetchTimeoutMs,
} = {}) {
  const where = `${repoPath} on ${machine.name}`;
  const git = (args, timeoutMs = checkoutHooks.probeTimeoutMs, extra = {}) => machine.exec('git', ['-C', repoPath, ...args], { timeoutMs, ...extra });

  if (!repo) return not('no_repo', 'the project has no GitHub repository (owner/name) set: set it in the project settings');
  const wrong = await shapeProblem(machine, { repo, baseBranch, repoPath });
  if (wrong) return wrong;

  const fetched = await withStaleLockRecovery(machine, repoPath, (env) => git(['fetch', '--prune', 'origin'], fetchTimeoutMs, { onLine, env }), { onLine });
  if (!fetched.ok) {
    if (NO_ACCESS_RE.test(tail(fetched))) {
      const error = noAccess(repo, machine.name, tail(fetched));
      return not(error.code, error.message, error);
    }
    return not('fetch_failed', `git fetch failed in ${where} (exit ${fetched.code}): ${tail(fetched)}`);
  }

  const base = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}`]);
  if (!base.ok) {
    const error = await repoState(machine, repoPath, baseBranch);
    if (error) return not(error.code, error.message, error);
    return not('base_missing', `origin/${baseBranch} does not resolve in ${where}: check the project's base branch`);
  }
  return { ready: true };
}

/**
 * What sits at the checkout's path, without the network: `missing`, `ready` (a
 * git checkout of `repo`; nothing is fetched), `incomplete` or `wrong_origin`
 * (another `origin`, or none).
 *
 * @returns {Promise<'missing'|'ready'|'incomplete'|'wrong_origin'>}
 * @throws if the runner cannot be reached.
 */
export async function checkoutShape(machine, { repo, baseBranch = 'main', repoPath = machine.repoPath } = {}) {
  const wrong = await shapeProblem(machine, { repo, baseBranch, repoPath });
  if (!wrong) return 'ready';
  return wrong.code === 'missing' || wrong.code === 'incomplete' ? wrong.code : 'wrong_origin';
}

const not = (code, reason, error = new CheckoutError(reason, code)) => ({ ready: false, code, reason, error });

// Every git call of it runs inside `repoPath`.
const repoState = (machine, repoPath, baseBranch) => classifyRepoState(
  { repoPath, exec: (...args) => machine.exec(...args) }, baseBranch,
);

/** The part of {@link checkoutReadiness} that needs no network: what is wrong, or null. */
async function shapeProblem(machine, { repo, baseBranch, repoPath }) {
  const where = `${repoPath} on ${machine.name}`;
  const git = (args) => machine.exec('git', ['-C', repoPath, ...args], { timeoutMs: checkoutHooks.probeTimeoutMs });

  if (!await machine.fs.exists(repoPath)) return not('missing', `there is no checkout at ${where}`);
  const incomplete = () => not('incomplete',
    `${where} exists but is not a complete git checkout (an interrupted clone, or something else): it was left untouched. Move it away or fix it, then retry.`);
  if (!await machine.fs.exists(machine.path.join(repoPath, '.git'))) return incomplete();
  // A non-empty `--show-cdup` means git skipped a broken `.git` and found a parent repository.
  const top = await git(['rev-parse', '--show-cdup']);
  if (!top.ok || top.stdout.trim()) return incomplete();

  const origin = await git(['remote', 'get-url', 'origin']);
  if (!origin.ok) {
    const error = await repoState(machine, repoPath, baseBranch);
    if (error?.code === 'no_remote') return not(error.code, error.message, error);
    return not('no_remote', `the checkout at ${where} has no origin remote: ${tail(origin)}`);
  }
  const found = originRepo(origin.stdout);
  if (!found || found.toLowerCase() !== repo.toLowerCase()) {
    return not('wrong_origin', `the checkout at ${where} has origin ${found ?? (origin.stdout.trim() || '(none)')}, not ${repo}: it was left untouched`);
  }
  return null;
}

const nothingSkipped = () => ({ take: null, install: null });

// `code` appears only on a failure that has one.
const view = (job) => ({
  status: job.status, step: job.step, lines: [...job.lines], error: job.error, skipped: { ...job.skipped },
  ...(job.code ? { code: job.code } : {}),
});

/** Changes a job's state and announces it, once per real change of status or step. */
function update(job, patch = {}) {
  Object.assign(job, patch);
  const key = `${job.status}\n${job.step}`;
  if (key === job.announced) return;
  job.announced = key;
  const { machine, project, status, step, error, code } = job;
  // A listener that fails must not fail the job.
  try {
    checkoutEvents.emit('change', { machine, project, status, step, error, code, skipped: { ...job.skipped } });
  } catch (e) {
    console.error(`[checkout] change listener failed: ${e.message}`);
  }
}

/**
 * The last (or current) job of this project on this machine. `status`: idle,
 * queued, running, done, failed. A failed job also carries the error's `code`,
 * when it has one. `skipped` says what the job found already there: `take`
 * (`present`: the checkout) and `install` (`present`: `node_modules`;
 * `nothing`: no lockfile).
 */
export function checkoutStatus(machineName, projectId) {
  const job = jobs.get(keyOf(machineName, projectId));
  return job ? view(job) : { status: 'idle', step: null, lines: [], error: null, skipped: nothingSkipped() };
}

const unfinished = (job) => job.status === 'queued' || job.status === 'running';

/** Every job running or waiting its turn. */
export function checkoutsBusy() {
  return [...jobs.values()].filter(unfinished)
    .map((j) => ({ machine: j.machine, project: j.project, repo: j.repo, status: j.status, step: j.step }));
}

function push(job, line) {
  const text = String(line).slice(0, 400);
  job.lines.push(text);
  if (job.lines.length > KEEP_LINES) job.lines.splice(0, job.lines.length - KEEP_LINES);
  for (const listener of job.listeners) deliver(listener, text);
}

function deliver(listener, line) {
  // A caller's log that fails must not fail everybody's clone.
  try { listener(line); } catch (e) { console.error(`[checkout] log listener failed: ${e.message}`); }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  promise.catch(() => {});   // nobody has to be waiting on it
  return { promise, resolve, reject };
}

/**
 * How the last install attempted in each checkout ended since the board started:
 * `ran`, `failed`, or why no installer ran (`present`, `nothing`), by pair and
 * path. It outlives the job (a later clone-only job, or an install no longer
 * wanted, says nothing about it) but not a new clone there. An install the
 * board's update put off was never attempted.
 */
const installOutcomes = new Map();
/** Same keys: an install asked there that failed before any installer started, so it has no outcome. */
const failedEarly = new Set();

const installKey = (machineName, projectId, repoPath) => `${keyOf(machineName, projectId)}\n${repoPath}`;

/** `ran`, `failed`, `present`, `nothing`, or null when none was attempted there; see `installOutcomes`. */
export function installOutcome(machineName, projectId, repoPath) {
  return installOutcomes.get(installKey(machineName, projectId, repoPath)) ?? null;
}

/**
 * True once an install was tried there, also one that failed before any
 * installer started: either way the board does not try it again by itself.
 */
export function installTried(machineName, projectId, repoPath) {
  const key = installKey(machineName, projectId, repoPath);
  return installOutcomes.has(key) || failedEarly.has(key);
}

/** True when this pair's last job got as far as having the checkout there. */
export function checkoutWasReady(machineName, projectId) {
  return jobs.get(keyOf(machineName, projectId))?.checkoutReady === true;
}

/** Drops a finished job whose outcome no longer says anything; a running one stays. */
export function forgetCheckout(machineName, projectId) {
  const key = keyOf(machineName, projectId);
  const job = jobs.get(key);
  if (!job || unfinished(job)) return;
  jobs.delete(key);
  update(job, { status: 'idle', step: null, error: null, code: null });
}

/** Thrown inside a job nobody wants any more; it never reaches a caller. */
const CANCELLED = Symbol('cancelled');

/**
 * At a queued job's turn to clone: gives it up when only the board's own
 * initiative asked for it and that no longer wants it.
 */
async function dropIfUnwanted(job) {
  if (job.asked) return;
  // A config reload while this waited forgets the runner's `~`.
  await ensureHome(job.machine).catch(() => {});
  // No `await` from here to the removal: a caller joining now either counts or
  // gets a job of its own.
  if (job.asked || job.stillWanted.clone()) return;
  jobs.delete(keyOf(job.machine, job.project));
  throw CANCELLED;
}

/**
 * Makes sure the checkout of a project is on a machine, cloning it if missing
 * and authorised there (else `not_authorised`). Does not create the worktree root. The job is registered before this returns
 * its promise, so {@link checkoutStatus} sees it at once.
 *
 * A checkout is cloned only where the runner's `projectsRoot` convention put
 * it. A path written in the config (`machines.<name>.projects.<id>`, and the
 * default project's own) is only checked, unless `install` is given: that is
 * the explicit Prepare action.
 *
 * On the local machine, without `install` nothing happens; with it, the job
 * skips the clone and the check and goes straight to the queue.
 *
 * @param {string} machineName
 * @param {string} projectId
 * @param {object} [options]
 * @param {(line: string) => void} [options.onLine] progress, including what the job already said.
 * @param {(machine, tools: {push: Function, setStep: Function, started: Function, lastOutcome: string|null}) => Promise<'present'|'nothing'|void>} [options.install]
 *   runs on the queue once the checkout is ready, and answers why it ran no
 *   installer (nothing when it did). It calls `started` right before running
 *   one: a failure before that is no install outcome. Only the callers that pass one wait for it
 *   (and see it fail); the others are answered at "ready".
 * @param {{clone: () => boolean, install: () => boolean, settled?: () => void}} [options.stillWanted]
 *   passed by a caller nobody asked (background cloning). While only such
 *   callers hold a job, `clone` and `install` are asked again at its turn in the
 *   queue: the clone is given up, or the install skipped, when the answer is no.
 *   A caller without it makes what it asks for unconditional. `settled` is
 *   called once a job that has one ends, however it ends.
 * @returns {Promise<{cloned: boolean, warnings: string[], cancelled?: boolean}>}
 */
export async function ensureCheckout(machineName, projectId, { onLine, install, stillWanted } = {}) {
  const base = machines()[machineName];
  if (!base) throw new CheckoutError(`There is no machine "${machineName}" in config.machines`, 'unknown_machine', 404);
  const local = base.kind === 'local';
  if (local && !install) return { cloned: false, warnings: [] };
  if (!projectOf(projectId)) throw new CheckoutError(`There is no project "${projectId}"`, 'unknown_project', 404);
  // A local install needs no repository: the project id then stands in for it.
  const repo = projectRepo(projectId) ?? (local ? projectId : null);
  if (!repo) {
    throw new CheckoutError(
      `The project "${projectId}" has no GitHub repository (owner/name) to clone on ${machineName}: `
      + 'set its repo in the project settings, or give its checkout on the board a GitHub origin',
      'no_repo',
    );
  }

  const key = keyOf(machineName, projectId);
  let job = jobs.get(key);
  const fresh = !job || !unfinished(job);
  if (fresh) {
    job = {
      machine: machineName, project: projectId, repo, local,
      status: 'running', step: local ? 'install' : 'check', lines: [], error: null, code: null,
      listeners: new Set(), install: null, ready: deferred(), done: deferred(),
      asked: false, installAsked: false, stillWanted: null, checkoutReady: false, skipped: nothingSkipped(),
    };
    jobs.set(key, job);
  }
  if (install) job.install ??= install;
  if (stillWanted) {
    job.stillWanted ??= stillWanted;
  } else {
    job.asked = true;
    if (install) job.installAsked = true;
  }
  if (fresh) update(job);

  if (onLine) {
    for (const line of job.lines) deliver(onLine, line);
    job.listeners.add(onLine);
  }
  if (fresh) void runJob(job);
  try {
    return await (install ? job.done : job.ready).promise;
  } finally {
    job.listeners.delete(onLine);
  }
}

/** Runs `work` once the clones and installs queued before it on the job's machine are done. */
async function inMachineTurn(job, work) {
  const previous = queues.get(job.machine);
  if (previous) {
    update(job, { status: 'queued', step: 'queued' });
    push(job, `waiting for another checkout on ${job.machine} to finish`);
  }
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const turn = (previous ?? Promise.resolve()).then(() => mine);
  queues.set(job.machine, turn);
  try {
    await previous;
    update(job, { status: 'running' });
    return await work();
  } finally {
    release();
    if (queues.get(job.machine) === turn) queues.delete(job.machine);
  }
}

/** Never rejects: the outcome goes to the job. */
async function runJob(job) {
  try {
    const { machine, result } = job.local
      ? { machine: machineFor(job.machine, job.project), result: { cloned: false, warnings: [] } }
      : await bringCheckout(job);
    job.checkoutReady = true;
    job.ready.resolve(result);
    // Read only now: a caller that wants an install may have joined meanwhile.
    if (job.install) {
      await inMachineTurn(job, async () => {
        // The answer may have changed while this waited.
        if (!job.installAsked) {
          // A config reload meanwhile forgets the runner's `~`.
          await ensureHome(job.machine).catch(() => {});
          if (!job.installAsked && !job.stillWanted.install()) return;
        }
        assertNotUpgrading();
        const where = installKey(job.machine, job.project, machine.repoPath);
        let skipped;
        let started = false;
        try {
          skipped = await job.install(machine, {
            push: (line) => push(job, line),
            setStep: (step) => update(job, { step }),
            started: () => { started = true; },
            lastOutcome: installOutcomes.get(where) ?? null,
          });
        } catch (e) {
          // With no installer run, what was known about this checkout still holds.
          if (started) installOutcomes.set(where, 'failed');
          else failedEarly.add(where);
          throw e;
        }
        job.skipped.install = skipped ?? null;
        installOutcomes.set(where, skipped ?? 'ran');
      });
    }
    // No `await` between reading `job.install` and this, or between the install's turn and this.
    update(job, { status: 'done', step: null });
    job.done.resolve(result);
  } catch (raw) {
    if (raw === CANCELLED) {
      update(job, { status: 'idle', step: null });
      const result = { cloned: false, warnings: [], cancelled: true };
      job.ready.resolve(result);
      job.done.resolve(result);
      return;
    }
    const e = raw?.code === 'RUNNER_OFFLINE'
      ? new CheckoutError(`Runner "${job.machine}" is unreachable: ${raw.message}`, 'runner_unreachable', 502)
      : raw;
    update(job, { status: 'failed', error: e.message, code: typeof e.code === 'string' ? e.code : null });
    job.ready.reject(e);   // a no-op when only the install failed
    job.done.reject(e);
  } finally {
    // A listener that fails must not become an unhandled rejection.
    try { job.stillWanted?.settled?.(); } catch (e) { console.error(`[checkout] settled listener failed: ${e.message}`); }
  }
}

function assertNotUpgrading() {
  if (checkoutHooks.holdsNewWork()) {
    throw new CheckoutError('The board is updating: retry when the update has finished', 'upgrading', 409);
  }
}

/** True for a path the `projectsRoot` convention chose, which is the only kind cloned unasked. */
const isConventionPath = (machineName, projectId) => !offConvention(machineName, projectId);

/**
 * Why this path was not chosen by the `projectsRoot` convention, or null when
 * it was.
 */
function offConvention(machineName, projectId) {
  if (projectId === DEFAULT_PROJECT_ID) return 'default_project';
  const explicit = config.machines?.[machineName]?.projects?.[projectId];
  return explicit?.repoPath && explicit?.worktreeRoot ? 'explicit_path' : null;
}

/**
 * Whether the board may clone this project on this machine on its own, and if
 * not, the first reason why: `unknown_machine`, `local`, `unknown_project`,
 * `no_repo`, `default_project`, `explicit_path`, `projects_root_off`,
 * `not_authorised` or `home_unknown`. `home_unknown` goes away once the runner has
 * answered `/info` (`ensureHome`). Looks at nothing on the runner and asks it
 * nothing.
 *
 * @returns {{eligible: boolean, reason: string|null}}
 */
export function backgroundEligible(machineName, projectId) {
  const no = (reason) => ({ eligible: false, reason });
  const base = machines()[machineName];
  if (!base) return no('unknown_machine');
  if (base.kind === 'local') return no('local');
  if (!projectOf(projectId)) return no('unknown_project');
  if (!projectRepo(projectId)) return no('no_repo');
  const off = offConvention(machineName, projectId);
  if (off) return no(off);
  const declared = config.machines?.[machineName]?.projectsRoot;
  const root = declared === undefined ? DEFAULT_PROJECTS_ROOT : declared;
  if (typeof root !== 'string' || !root.trim()) return no('projects_root_off');
  const paths = declaredProject(machineName, projectId);
  // A `~` root gives no path until the runner has told its home.
  const homeUnknown = !paths && root.trim().startsWith('~') && !base.home;
  // A runner that can never hold it says so before any permission is asked for.
  if (!paths && !homeUnknown) return no('projects_root_off');
  if (machineOptionsOf(projectId, machineName).authorised !== true) return no('not_authorised');
  if (homeUnknown) return no('home_unknown');
  return { eligible: true, reason: null };
}

async function bringCheckout(job) {
  await ensureHome(job.machine);
  const machine = machineFor(job.machine, job.project);
  const { repoPath } = machine;
  const options = { repo: job.repo, baseBranch: baseBranchOf(job.project), onLine: (line) => push(job, line) };
  const check = async () => {
    const state = await checkoutHooks.readiness(machine, options);
    if (!state.ready) throw state.error;
    job.skipped.take = 'present';
    adoptCheckout(job.machine, job.project);
  };

  let cloned = false;
  // Outside the queue: looking at what is there never waits for another project.
  if (await machine.fs.exists(repoPath)) {
    await check();
  } else {
    // A job nobody asked for is given up at its turn instead (`dropIfUnwanted`).
    if (job.asked) assertAuthorised(job.machine, job.project);
    if (!job.install && !isConventionPath(job.machine, job.project)) {
      throw new CheckoutError(
        `There is no checkout at ${repoPath} on ${job.machine}. That path is set in the board's config, so it is not cloned automatically: `
        + `clone ${job.repo} there (or use Prepare) and retry.`,
        'missing',
      );
    }
    cloned = await inMachineTurn(job, async () => {
      await dropIfUnwanted(job);
      // Looked at again: it may have appeared while this waited.
      if (await machine.fs.exists(repoPath)) {
        update(job, { step: 'check' });
        await check();
        return false;
      }
      assertAuthorised(job.machine, job.project);
      assertNotUpgrading();
      update(job, { step: 'clone' });
      await clone(job, machine, options);
      installOutcomes.delete(installKey(job.machine, job.project, repoPath));
      failedEarly.delete(installKey(job.machine, job.project, repoPath));
      return true;
    });
  }
  return { machine, result: { cloned, warnings: await pushWarnings(job, machine) } };
}

async function clone(job, machine, options) {
  assertAuthorised(job.machine, job.project);
  const { repoPath, path } = machine;
  const parent = path.dirname(repoPath);
  // A name only this step creates, so a leftover of an interrupted run is ours to remove.
  const temp = path.join(parent, `.${path.basename(repoPath)}.hfsmon-clone`);
  await machine.fs.mkdir(parent);
  await machine.fs.rm(temp);
  try {
    push(job, `cloning ${job.repo} into ${repoPath} on ${job.machine}`);
    const r = await machine.exec('gh', ['repo', 'clone', job.repo, temp], {
      onLine: options.onLine, timeoutMs: checkoutHooks.cloneTimeoutMs,
    });
    if (!r.ok) {
      const detail = tail(r);
      if (/spawn gh ENOENT/.test(detail)) {
        throw new CheckoutError(`The GitHub CLI (gh) is not installed on ${job.machine}: install it, run \`gh auth login\` there, and retry`, 'no_gh');
      }
      if (NO_ACCESS_RE.test(detail)) throw noAccess(job.repo, job.machine, detail);
      throw new CheckoutError(`Cloning ${job.repo} on ${job.machine} failed: gh repo clone exit ${r.code}: ${detail}`, 'clone_failed');
    }
    const state = await checkoutHooks.readiness(machine, { ...options, repoPath: temp });
    if (!state.ready) throw state.error;

    // Removed while it was cloning: it does not arrive, and only the clone's own folder goes.
    assertAuthorised(job.machine, job.project);

    // `-n` and `-T`: never over, nor inside, something that appeared meanwhile.
    // `mv -n` may exit 0 without moving, so the outcome is read from the disk.
    const moved = await machine.exec('mv', ['-T', '-n', temp, repoPath], { timeoutMs: checkoutHooks.probeTimeoutMs });
    if (await machine.fs.exists(temp) || !await machine.fs.exists(path.join(repoPath, '.git'))) {
      throw new CheckoutError(
        `Could not move the new clone into ${repoPath} on ${job.machine} (something else may have appeared there; it was left untouched): ${tail(moved)}`,
        'rename_failed',
      );
    }
    push(job, `cloned ${job.repo} into ${repoPath}`);
  } catch (e) {
    // Best effort: the next attempt removes it anyway.
    await machine.fs.rm(temp).catch(() => {});
    throw e;
  }
}

/** A warning when the runner's account can read but not push. Silent when `gh` cannot tell. */
async function pushWarnings(job, machine) {
  try {
    const r = await machine.exec('gh', ['api', `repos/${job.repo}`, '--jq', '.permissions.push'], { timeoutMs: checkoutHooks.probeTimeoutMs });
    if (r.ok && r.stdout.trim() === 'false') {
      return [`⚠️ The GitHub account on ${job.machine} can read ${job.repo} but not push to it: branches cannot be pushed from ${job.machine}.`];
    }
  } catch { /* only a warning: never a reason to fail */ }
  return [];
}

/** For tests: forget every job and queue. */
export function resetCheckouts() {
  jobs.clear();
  queues.clear();
  installOutcomes.clear();
  failedEarly.clear();
}
