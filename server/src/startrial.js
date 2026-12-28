import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { config, DATA_DIR } from './config.js';
import { readJsonDurable, writeDurableSync } from './durable.js';
import { machineFor, localMachine } from './machine.js';
import { projectOf } from './projects.js';
import { maskValues } from './recipevalues.js';
import { pendingStops, startStack, stopStack, stackProblem } from './stack.js';
import { store } from './store.js';
import { redact } from './secrets.js';
import { dockerHooks, removeTaskDocker } from './taskdocker.js';
import { composeName, taskTmpDir } from './taskenv.js';
import { isProjectWorktree, removeWorktree, RO } from './worktree.js';

/**
 * Tries a start recipe once, without a task: installs, starts, says which
 * services answered, and always stops and deletes everything again.
 *
 * It runs in a detached worktree of the checkout's last commit, made for it at
 * `<worktreeRoot>/_prueba`, for the same reason tasks have one: the person's
 * folder, with work nobody has saved, is never installed in, built in or
 * written to. What is not committed is therefore not in the trial (`dirty`).
 *
 * `stack.js` does the starting and stopping: a trial is a task-shaped object
 * that is in no store (`kind: 'trial'`). What it has running is written down
 * before it exists, so a board that dies halfway cleans up on its next start.
 */

/** Beside the tasks' worktrees and the project chat's (`_proyecto`). */
export const TRIAL_DIR = '_prueba';
const FILE = path.join(DATA_DIR, 'start-trials.json');
const LOG_LINES = 40;
const SERVICE_LINES = 40;
/** How long a recipe that builds images may take to answer when it does not say: the first build downloads everything. */
const BUILD_MINUTES = 40;

/** Test seam: slack over the recipe's own time limits before a trial is cut. */
export const trialHooks = { slackMs: 2 * 60_000 };

/** Project id -> its last trial in this process. */
const trials = new Map();

const refuse = (code, message) => Object.assign(new Error(message), { status: 409, code });

// ---- the file: what a trial must still undo (`pending`), and the last good one (`tried`)

function readFile() {
  const read = readJsonDurable(FILE, { validate: (v) => { if (!v?.pending || !v.tried) throw new Error('not the trials file'); } });
  return read.status === 'ok' ? read.value : { pending: {}, tried: {} };
}

/** Sets one project's entry in a section, or takes it away (`null`). */
function writeEntry(section, projectId, value) {
  const all = readFile();
  if (value) all[section][projectId] = value; else delete all[section][projectId];
  mkdirSync(DATA_DIR, { recursive: true });
  writeDurableSync(FILE, `${JSON.stringify(all)}\n`);
}

const canon = (v) => {
  if (Array.isArray(v)) return v.map(canon);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
};

/** The same recipe gives the same text. The services keep their order: it is the order they start in. */
export function recipeHash({ portRange, services, ...rest }) {
  const text = JSON.stringify([canon(rest), Object.entries(services ?? {}).map(([name, spec]) => [name, canon(spec)])]);
  return createHash('sha256').update(text).digest('hex');
}

/** When the project's last good trial was, if it was of this same recipe. */
export function triedMark(projectId, stack) {
  if (!stack) return null;
  const last = readFile().tried[projectId];
  return last && last.hash === recipeHash(stack) ? { at: last.at, seconds: last.seconds } : null;
}

// ---- one trial

/** The object `stack.js` works on. */
function trialTask(projectId, machineView, fields) {
  return {
    kind: 'trial', project: projectId, machine: 'local', machineView,
    issue: Number.MAX_SAFE_INTEGER,   // `keyOf` needs one; no issue gets there
    worktreePath: machineView.path.join(machineView.worktreeRoot, TRIAL_DIR),
    // Compose names a project after its folder: `prueba` could be the person's own.
    // Husky's install step writes in the config the worktree shares with the checkout.
    env: { COMPOSE_PROJECT_NAME: composeName(`prueba-${projectId}`), COMPOSE_PROGRESS: 'plain', BUILDKIT_PROGRESS: 'plain', HUSKY: '0' },
    log: [], stack: null, createdAt: new Date().toISOString(), ...fields,
  };
}

function newTrial(task, fields = {}) {
  const t = {
    task, ctl: new AbortController(), state: 'preparing', ok: null, cancelled: false, error: null, errorCode: null, errorInfo: null, cleanupError: null,
    startedAt: new Date().toISOString(), endedAt: null, dirty: null, commit: null, services: null,
    recorded: null, docker: false, settled: null, step: null, done: null, hide: maskValues(task.project), ...fields,
  };
  task.signal = t.ctl.signal;
  task.onStep = (step) => { t.step = step; if (t.state !== 'cleaning') t.state = step; };
  task.onFailure = () => containerLogs(t);
  task.changed = () => {
    // Before anything reads it: a value of the person's stays in no log.
    const last = task.log.at(-1);
    if (last) last.line = t.hide(last.line);
    if (t.recorded) {
      try { record(t); } catch (e) { console.error(`[trial] ${task.project}: ${e.message}`); }
    }
    if (task.stack && task.stack.status !== 'starting') t.settled?.();
  };
  return t;
}

const usesDocker = (stack) => /\bdocker\b/.test(JSON.stringify(stack));
/** The compose projects a trial's own stop commands name. */
const composeNames = (task) => pendingStops(task.stack).flatMap(({ command }) => [...String(command).matchAll(/\s(?:-p|--project-name)[ =]["']?([a-z0-9][a-z0-9_-]*)/g)].map((m) => m[1]));

/** Asks before anything is made: 409 when a recipe needs docker and it is not there, or not running. */
async function requireDocker(machine) {
  const r = await dockerHooks.exec(machine, ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 20_000 });
  if (r.ok) return;
  if (r.code === -1) throw refuse('docker_missing', 'this recipe needs docker, and it is not installed on this machine');
  throw refuse('docker_stopped', 'this recipe needs docker, and it is not running: start Docker and try again');
}

/** What the containers said, read before a failed start takes them down: compose only says which one is not well. */
async function containerLogs(t) {
  const { task } = t;
  if (!t.docker) return;
  const ask = async (...args) => { const r = await dockerHooks.exec(task.machineView, args, { timeoutMs: 20_000 }); return `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split(/\r?\n/).filter((l) => l.trim()); };
  for (const [name, svc] of Object.entries(task.stack?.services ?? {})) {
    for (const project of composeNames({ stack: { services: { [name]: svc } } })) {
      for (const row of await ask('ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.ID}} {{.Names}} {{.Status}}')) {
        const [, id, container, status] = /^([0-9a-f]{12,}) (\S+) (.*)$/.exec(row) ?? [];
        // One that is well has nothing to explain.
        if (!id || /^Up .*\(healthy\)/.test(status)) continue;
        // A later step of the command failed, and its own words are the last ones: one that runs would bury them.
        if (svc.exited && svc.exitCode !== 0 && /^Up /.test(status) && !status.includes('(unhealthy)')) continue;
        store.addLog(task, `service:${name}`, `--- ${container}: ${status}`);
        for (const line of (await ask('logs', '--tail', '15', id)).slice(-15)) store.addLog(task, `service:${name}`, line);
      }
    }
  }
}

/** Writes down what there would be to undo if the board died now. */
function record(t) {
  const { machineView, worktreePath, createdAt, stack, composeProjects, dockerVolumes } = t.task;
  const entry = {
    repoPath: machineView.repoPath, worktreeRoot: machineView.worktreeRoot, worktreePath, createdAt,
    startedAt: t.startedAt, commit: t.commit, dirty: t.dirty, docker: t.docker, stack, composeProjects, dockerVolumes,
  };
  const text = JSON.stringify(entry);
  if (text === t.recorded) return;
  writeEntry('pending', t.task.project, entry);
  t.recorded = text;
}

/** A trial that a dead board, or a cleaning that failed, left to undo. The project may be gone since. */
function restored(projectId, { repoPath, worktreeRoot, worktreePath, createdAt, stack, composeProjects, dockerVolumes, ...rest }) {
  const machineView = Object.assign(Object.create(localMachine()), { repoPath, worktreeRoot });
  const task = trialTask(projectId, machineView, { worktreePath, createdAt, stack, composeProjects, dockerVolumes, recipe: { services: {} } });
  return newTrial(task, { ...rest, recorded: 'before', services: verdicts(stack?.services) });
}

/** Per service: it answered (`seconds`), it did not (null), or it was never asked (undefined). */
const verdicts = (services) => Object.entries(services ?? {}).map(([name, svc]) => ({
  name, label: svc.label ?? name, ok: svc.seconds === undefined ? null : svc.seconds !== null, seconds: svc.seconds ?? null,
  ...(svc.seconds === undefined && svc.waiting ? { waiting: svc.waiting } : {}),
}));

/**
 * Stops and deletes everything a trial made; throws saying what is left. A stop
 * command that fails keeps the folder, which it may need, for one more try;
 * failing `again` it is passed over, or no trial could ever run after it.
 */
async function undo(t, { again = false } = {}) {
  const { task } = t;
  const machine = task.machineView;
  const wt = task.worktreePath;
  const log = (line) => store.addLog(task, 'worktree', line);
  // Read now: once stopped, the stack no longer says which compose projects it had.
  const compose = composeNames(task);
  if (task.stack) {
    try {
      await stopStack(task);
    } catch (e) {
      const why = e.message.replace(/\. Press «Stop stack».*$/s, '');
      if (!again) throw new Error(`${why}. The trial's folder is still there: ${wt}`);
      log(`⚠️ ${why}; going on without it`);
    }
  }
  // On Windows this moves it aside and it is deleted in the background, as a task's is.
  const left = [];
  try {
    await removeWorktree(machine, wt, { onLine: log });
    await machine.fs.rm(taskTmpDir(machine, wt), { retries: 3 });
  } catch (e) {
    // Its containers go all the same: they may be what holds the folder.
    left.push(e.message);
  }
  try {
    const docker = await removeTaskDocker(task, machine, wt, { projects: [task.env.COMPOSE_PROJECT_NAME, ...compose, ...(task.composeProjects?.local ?? [])], log });
    left.push(...docker.map((line) => `docker: ${line}`));
  } catch (e) {
    // No docker to ask: that matters only to a recipe that uses it.
    if (t.docker) left.push(`docker: ${e.message}`);
  }
  if (left.length) throw new Error(left.join('; '));
  t.recorded = null;
  writeEntry('pending', task.project, null);
}

/** Undoes a trial and closes it. Never throws. */
async function finish(t, opts) {
  t.state = 'cleaning';
  t.services = t.services ?? serviceRows(t);
  if (t.recorded) {
    try { await undo(t, opts); } catch (e) {
      t.cleanupError = e.message;
      store.addLog(t.task, 'worktree', `⚠️ ${e.message}`);
    }
  }
  t.endedAt = new Date().toISOString();
  t.state = 'done';
}

/** Every service of the recipe, whether it got to start or not. */
function serviceRows({ task }) {
  const known = verdicts(task.stack?.services);
  return Object.entries(task.recipe.services).map(([name, spec]) => known.find((s) => s.name === name)
    ?? { name, label: spec.label ?? name, ok: null, seconds: null });
}

async function run(t, stack) {
  const { task, ctl } = t;
  const machine = task.machineView;
  const wt = task.worktreePath;
  let limit;
  try {
    const before = readFile().pending[task.project];
    if (before) {
      const old = restored(task.project, before);
      try { await undo(old, { again: true }); } catch (e) { throw new Error(`an earlier trial could not be cleaned up: ${e.message}`); }
    }
    if (await machine.fs.exists(wt)) throw new Error(`${wt} already exists and no trial made it: move it or delete it by hand, then try again`);
    ctl.signal.throwIfAborted();

    record(t);
    await machine.fs.mkdir(machine.worktreeRoot);
    await machine.exec('git', ['worktree', 'prune'], { cwd: machine.repoPath });
    // No hook of the repository runs, and no branch is made.
    const add = await machine.exec('git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', wt, t.sha], { cwd: machine.repoPath });
    if (!add.ok) throw new Error(`git worktree add failed: ${add.stderr.trim()}`);
    ctl.signal.throwIfAborted();

    const settled = new Promise((resolve) => { t.settled = resolve; });
    // Cutting an install or a build on Windows ends its shell only, and the wait for it goes
    // on while anything it started lives: what stands in the trial's folder goes too.
    ctl.signal.addEventListener('abort', async () => {
      if (t.step === 'starting') return;   // `stack.js` holds those, and ends them itself
      for (let i = 0; i < 40 && task.stack?.status === 'starting'; i++) {
        await machine.daemon.endInside(wt);
        await sleep(250);
      }
      t.settled();
    }, { once: true });
    startStack(task);
    const minutes = (stack.installCommand ? stack.installTimeoutMinutes ?? 10 : 0)
      + (stack.buildCommand ? stack.buildTimeoutMinutes ?? 90 : 0) + (task.recipe.healthTimeoutMinutes ?? 5);
    limit = setTimeout(() => ctl.abort(Object.assign(new Error(`the trial was cut: it took longer than its ${minutes} min`), { trialCode: 'trial_too_long', info: { n: minutes } })), minutes * 60_000 + trialHooks.slackMs);
    await settled;
    ctl.signal.throwIfAborted();

    t.services = serviceRows(t);
    t.ok = task.stack.status === 'running';
    t.withheld = t.ok ? [] : task.stack.withheld ?? [];
    if (!t.ok) Object.assign(t, { error: task.stack.error, errorCode: task.stack.errorCode ?? null, errorInfo: task.stack.errorInfo ?? null });
    else writeEntry('tried', task.project, { hash: recipeHash(stack), at: new Date().toISOString(), seconds: Object.fromEntries(t.services.map((s) => [s.name, s.seconds])) });
  } catch (e) {
    if (!t.cancelled) Object.assign(t, { ok: false, error: e.message, errorCode: e.trialCode ?? (e.info ? e.code : null) ?? null, errorInfo: e.info ?? null });
  } finally {
    clearTimeout(limit);
    await finish(t);
  }
}

const view = (t) => {
  const clean = (text) => text && redact(t.hide(text));
  const lines = (keep, n) => t.task.log.filter(keep).slice(-n).map((l) => clean(l.line));
  return {
    state: t.state, ok: t.ok, cancelled: t.cancelled, error: clean(t.error), errorCode: t.errorCode, errorInfo: t.errorInfo, cleanupError: clean(t.cleanupError),
    startedAt: t.startedAt, endedAt: t.endedAt, dirty: t.dirty, commit: t.commit, withheld: t.withheld ?? [],
    services: (t.services ?? serviceRows(t)).map((s) => ({ ...s, log: lines((l) => l.phase === `service:${s.name}`, SERVICE_LINES) })),
    log: lines((l) => !l.phase.startsWith('service:'), LOG_LINES),
  };
};

/**
 * Starts trying `stack` on a project and answers its trial at once.
 * @throws {Error} `trial_running`, `trial_no_commit`, `docker_missing` or `docker_stopped` (409), or a recipe that cannot run (400).
 */
export async function startTrial(projectId, stack) {
  if (!projectOf(projectId)) throw Object.assign(new Error(`no project is registered as "${projectId}"`), { status: 404 });
  const problem = stack && typeof stack === 'object' && !Array.isArray(stack) ? stackProblem(stack) : 'expected a recipe object';
  if (problem) throw Object.assign(new Error(problem), { status: 400 });
  const last = trials.get(projectId);
  if (last && last.state !== 'done') throw refuse('trial_running', 'a trial of this project is already running');

  const range = config.stack?.portRange;
  const recipe = structuredClone({ ...(range ? { portRange: range } : {}), ...stack, requireHealthy: true });
  const docker = usesDocker(stack);
  if (docker) recipe.healthTimeoutMinutes ??= BUILD_MINUTES;
  const machine = machineFor('local', projectId);
  const t = newTrial(trialTask(projectId, machine, { recipe }), { docker });
  const { promise, resolve } = Promise.withResolvers();
  t.done = promise;
  trials.set(projectId, t);   // before the first wait: two at once must not both pass
  try {
    // The checkout itself, not a folder inside some other repository.
    const head = await isProjectWorktree(machine, machine.repoPath)
      && await machine.exec('git', ['log', '-1', '--no-show-signature', '--format=%H %h'], { cwd: machine.repoPath });
    if (!head?.ok) throw refuse('trial_no_commit', `${machine.repoPath} has no commit to try: a trial runs on the last commit`);
    [t.sha, t.commit] = head.stdout.trim().split(' ');
    const status = await machine.exec('git', [RO, 'status', '--porcelain', '--untracked-files=all'], { cwd: machine.repoPath });
    if (status.ok) t.dirty = status.stdout.split('\n').filter(Boolean).length;
    if (docker) await requireDocker(machine);
  } catch (e) {
    if (last) trials.set(projectId, last); else trials.delete(projectId);
    t.state = 'done';
    resolve();
    throw e;
  }
  // What the one before still has to undo is this one's now (`run`): it must not write it down again.
  if (last) last.recorded = null;
  void run(t, stack).then(resolve);
  return view(t);
}

/** The project's last trial since the board started, or null. */
export function trialOf(projectId) {
  const t = trials.get(projectId);
  return t ? view(t) : null;
}

/** Waits for the project's trial to end, everything undone, and answers it. */
export async function trialEnd(projectId) {
  await trials.get(projectId)?.done;
  return trialOf(projectId);
}

/** Cuts a running trial and answers it once everything is undone. One already being undone is only waited for. */
export async function cancelTrial(projectId) {
  const t = trials.get(projectId);
  if (!t) return null;
  if (!['cleaning', 'done'].includes(t.state)) {
    t.cancelled = true;
    t.state = 'cleaning';
    t.ctl.abort(new Error('the trial was cancelled'));
  }
  await t.done;
  return view(t);
}

/** At boot: undoes what the trials of a board that died left behind. Never throws. */
export async function recoverTrials() {
  await Promise.all(Object.entries(readFile().pending).map(([projectId, entry]) => {
    const t = restored(projectId, entry);
    Object.assign(t, { ok: false, error: 'the board stopped during the trial', errorCode: 'trial_board_stopped' });
    trials.set(projectId, t);
    t.done = finish(t);
    return t.done;
  }));
}
