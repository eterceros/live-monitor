/**
 * A project's own stack recipe, committed as `.board/stack.json`: the raw text,
 * from the project's **main checkout** on the machine asked about.
 *
 * Never from a task's worktree, for the reason in `project-context.js`: the
 * agent resolving a task must not rewrite the commands the board runs.
 *
 * On this machine the file is read on every call, so an edit applies at once. A
 * runner's disk can only be read asynchronously, so its text is cached:
 * {@link loadRepoStack} reads it again (before anything starts or stops), and
 * {@link repoStackText} refreshes an old copy in the background and announces a
 * change on {@link repoStackEvents}.
 *
 * Parsing and validation are the caller's (`stack.js`).
 *
 * @module repo-stack
 */

import { EventEmitter } from 'node:events';
import { readFileSync, statSync } from 'node:fs';
import { ensureHome, machineViewFor, machines } from './machine.js';
import { projectOf } from './projects.js';

const SEGMENTS = ['.board', 'stack.json'];
const STALE_MS = 30_000;

/** `change` `{ project }`: a runner's recipe appeared, changed or went away. */
export const repoStackEvents = new EventEmitter();

/** `<machine>\0<project>` -> `{ file, text, at }`, for runners only. */
const cache = new Map();
const refreshing = new Set();

function where(projectId, name) {
  const { machine } = machineViewFor({ project: projectId }, name);
  if (!machine) return null;
  // Here the registry says where the checkout is, as for the project descriptor.
  const repoPath = machine.kind === 'local' ? projectOf(projectId)?.repoPath : machine.repoPath;
  return repoPath ? { machine, file: machine.path.join(repoPath, ...SEGMENTS) } : null;
}

/**
 * Reads the recipe again from the machine. A no-op for this machine.
 *
 * @throws {Error} when the runner cannot be asked; the cached copy stays.
 */
export async function loadRepoStack(projectId, name = 'local') {
  const base = machines()[name];
  if (!base || base.kind === 'local') return;
  // The checkout path may hang from the runner's home, unknown until it answers.
  await ensureHome(name);
  const at = where(projectId, name);
  if (!at) return;
  const { machine, file } = at;
  const text = (await machine.fs.exists(file)) ? await machine.fs.readFile(file) : null;
  const key = `${name}\0${projectId}`;
  const before = cache.get(key);
  cache.set(key, { file, text, at: Date.now() });
  if ((before?.text ?? null) !== text) repoStackEvents.emit('change', { project: projectId });
}

function refresh(projectId, name) {
  const key = `${name}\0${projectId}`;
  if (refreshing.has(key)) return;
  refreshing.add(key);
  loadRepoStack(projectId, name)
    // Unreachable: keep what there is and do not ask again right away.
    .catch(() => cache.set(key, { ...(cache.get(key) ?? { file: null, text: null }), at: Date.now() }))
    .finally(() => refreshing.delete(key));
}

/**
 * The recipe as last known: `{ file, text }`, or `null` when there is none (or a
 * runner has not been heard from yet).
 *
 * @param {string} projectId a registered project.
 * @param {string} [name] the machine whose main checkout is read.
 */
export function repoStackText(projectId, name = 'local') {
  const at = where(projectId, name);
  if (machines()[name]?.kind === 'runner') {
    const cached = cache.get(`${name}\0${projectId}`);
    if (!cached || Date.now() - cached.at > STALE_MS) refresh(projectId, name);
    // A copy read from another path (the config moved the checkout) is not this one.
    return at && cached?.file === at.file && cached.text !== null ? { file: `${at.file} on ${name}`, text: cached.text } : null;
  }
  if (!at) return null;
  try {
    if (!statSync(at.file).isFile()) return null;
    return { file: at.file, text: readFileSync(at.file, 'utf8') };
  } catch (e) {
    // Missing is the usual case; anything else must be said, not ignored.
    return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? null : { file: at.file, text: '' };
  }
}
