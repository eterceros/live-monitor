import os from 'node:os';
import { createHash } from 'node:crypto';

/**
 * What a task's processes get in their environment so that what they create can
 * be found again when its worktree is deleted: a temp folder of their own and a
 * docker label. Both derive from the worktree path alone, so deleting needs no
 * record of what was handed out.
 *
 * `COMPOSE_PROJECT_NAME` is deliberately not set: it would override the names
 * projects and running stacks already use, and with them their volumes.
 */

export const DOCKER_LABEL = 'com.hfs-monitor.worktree';

/** Compose's default project name for a folder. */
export const composeName = (folder) => String(folder ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[_-]+/, '');

export function worktreeId(machine, worktree) {
  let norm = machine.path.resolve(worktree).replaceAll('\\', '/').replace(/\/+$/, '');
  if (machine.platform === 'win32') norm = norm.toLowerCase();
  return createHash('sha256').update(norm).digest('hex').slice(0, 12);
}

/**
 * Short on purpose: Windows paths stop at 260 characters and a Unix socket path
 * at about 108, and tools nest deep under their temp folder.
 */
export function taskTmpDir(machine, worktree) {
  const id = worktreeId(machine, worktree);
  if (machine.platform !== 'win32') return `/tmp/lm-${id}`;
  return machine.path.join(os.tmpdir(), 'lm', id);
}

/** A linked worktree under the root, other than the project chat's, which is never deleted. */
export function isTaskWorktree(machine, dir) {
  if (!machine?.worktreeRoot || !dir) return false;
  return machine.samePath(machine.path.dirname(dir), machine.worktreeRoot) && machine.path.basename(dir) !== '_proyecto';
}

export function taskEnv(machine, worktree) {
  const tmp = taskTmpDir(machine, worktree);
  return { TMPDIR: tmp, TMP: tmp, TEMP: tmp, BOARD_TASK_LABEL: `${DOCKER_LABEL}=${worktreeId(machine, worktree)}` };
}
