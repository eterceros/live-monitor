import { store } from './store.js';
import { machineViewFor } from './machine.js';
import { stopStack, pendingStops } from './stack.js';
import { removeTaskDocker } from './taskdocker.js';
import { taskTmpDir } from './taskenv.js';
import { keyOf } from './keys.js';

/**
 * What a deleted worktree still owes its machine: its temp folder and docker
 * resources. Kept on the task (`task.owedCleanup`) until done, so a machine
 * that was off, or a docker that was not running, is tried again. Stack stops
 * that failed are retried by the same sweep.
 */

const SWEEP_MS = 5 * 60 * 1000;
const MAX_WAIT_MS = 6 * 60 * 60 * 1000;
/** A task never seen using docker stops being asked after this. */
const GIVE_UP_MS = 14 * 24 * 60 * 60 * 1000;

/** Test seam. */
export const cleanupHooks = { machine: machineViewFor };

const wait = (attempts) => Math.min(SWEEP_MS * 2 ** Math.max(0, attempts - 1), MAX_WAIT_MS);

function claimed(machine, name, wt) {
  return store.all().some((t) => {
    const held = [(t.machine ?? 'local') === name ? t.worktreePath : null, t.places?.[name]?.worktreePath];
    return held.some((p) => p && machine.samePath(p, wt));
  });
}

async function settle(task, entry) {
  const { machine, error } = cleanupHooks.machine(task, entry.machine);
  if (!machine) return error;
  // The worktree was made again: what is there now is in use.
  if (await machine.fs.exists(entry.worktree)) return null;
  const log = (l) => store.addLog(task, 'worktree', l);
  const failures = [];
  try {
    await machine.fs.rm(taskTmpDir(machine, entry.worktree), { retries: 3 });
  } catch (e) {
    failures.push(`temp folder: ${e.message}`);
  }
  try {
    const left = await removeTaskDocker(task, machine, entry.worktree, { projects: entry.projects, log });
    // A volume of its own that could not be removed is shown on the card.
    if (task.dockerVolumes?.[entry.machine]?.length) entry.docker = true;
    failures.push(...left);
  } catch (e) {
    // No docker installed, and nothing says this task ever used it.
    if (!(e.exit === -1 && !entry.docker)) failures.push(`docker: ${e.message}`);
  }
  return failures.length ? failures.join('; ') : null;
}

/** Tries what the task is owed; `force` ignores the back-off. Never throws. */
export async function runCleanup(task, { force = false, now = Date.now() } = {}) {
  if (!task.owedCleanup?.length || task.cleaning) return;
  Object.defineProperty(task, 'cleaning', { value: true, configurable: true });
  try {
    for (const entry of [...task.owedCleanup]) {
      if (!force && now < (entry.next ?? 0)) continue;
      let error;
      try {
        const { machine } = cleanupHooks.machine(task, entry.machine);
        error = machine && claimed(machine, entry.machine, entry.worktree) ? null : await settle(task, entry);
      } catch (e) {
        error = e.message;
      }
      if (error && !entry.docker && now - entry.at > GIVE_UP_MS) error = null;
      if (!error) {
        task.owedCleanup = task.owedCleanup.filter((e) => e !== entry);
        continue;
      }
      if (entry.docker && entry.error !== error) store.addLog(task, 'worktree', `⚠️ cleanup on ${entry.machine} is pending and will be retried: ${error}`);
      entry.error = error;
      entry.attempts = (entry.attempts ?? 0) + 1;
      entry.next = now + wait(entry.attempts);
    }
    const shown = task.owedCleanup.filter((e) => e.docker && e.error);
    if (!task.owedCleanup.length) delete task.owedCleanup;
    if (shown.length) task.cleanupError = shown.map((e) => `${e.machine}: ${e.error}`).join('; ');
    else delete task.cleanupError;
    store.touch(task);
  } finally {
    delete task.cleaning;
  }
}

/** Called once a worktree is gone. `usedDocker` makes a failure visible on the card. */
export async function cleanupDeletedWorktree(task, machineName, worktree, { usedDocker = false } = {}) {
  const projects = task.composeProjects?.[machineName] ?? [];
  const volumes = task.dockerVolumes?.[machineName]?.length ?? 0;
  task.owedCleanup = [
    ...(task.owedCleanup ?? []).filter((e) => !(e.machine === machineName && e.worktree === worktree)),
    { machine: machineName, worktree, projects, docker: usedDocker || projects.length > 0 || volumes > 0, at: Date.now() },
  ];
  await runCleanup(task, { force: true });
}

export const usesDocker = (stack) => pendingStops(stack).some((s) => /\bdocker\b/.test(s.command));

/** Another task's live stack holds one of these ports: its stop command would hit that one. */
function portsReused(task) {
  const ports = new Set(Object.values(task.stack.services ?? {}).map((s) => s.port));
  return store.all().some((t) => t !== task && t.stack && !t.stack.stopFailed
    && (t.machine ?? 'local') === (task.machine ?? 'local')
    && Object.values(t.stack.services ?? {}).some((s) => ports.has(s.port)));
}

export async function sweep({ now = Date.now() } = {}) {
  for (const task of store.all()) {
    const stack = task.stack;
    if (stack?.stopFailed && pendingStops(stack).length && now >= (stack.stopRetryAt ?? 0) && !portsReused(task)) {
      const attempts = (stack.stopAttempts ?? 0) + 1;
      await stopStack(keyOf(task)).catch(() => {
        if (task.stack) Object.assign(task.stack, { stopAttempts: attempts, stopRetryAt: now + wait(attempts) });
      });
    }
    await runCleanup(task, { now });
  }
}

let timer = null;
export function startCleanupSweep() {
  if (timer) return;
  timer = setInterval(() => { sweep().catch((e) => console.error(`[cleanup] ${e.message}`)); }, SWEEP_MS);
  timer.unref?.();
}
