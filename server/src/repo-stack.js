/**
 * A project's stack recipe kept in a file: the raw text, from the machine asked
 * about. Two places:
 *
 * - `machine`: `~/.config/live-monitor/stacks/<owner>/<repo>.json`, the person's
 *   own, outside every repository. For projects whose repository should not
 *   carry board files.
 * - `repo`: `.board/stack.json` in the project's **main checkout**. Never from a
 *   task's worktree, for the reason in `project-context.js`: the agent resolving
 *   a task must not rewrite the commands the board runs.
 *
 * On this machine a file is read on every call, so an edit applies at once. A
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
import os from 'node:os';
import path from 'node:path';
import { ensureHome, machineViewFor, machines } from './machine.js';
import { projectOf } from './projects.js';

const SEGMENTS = ['.board', 'stack.json'];
const HOME_SEGMENTS = ['.config', 'live-monitor', 'stacks'];
/** Where a recipe may live, in the order they win. */
export const SOURCES = ['machine', 'repo'];
const STALE_MS = 30_000;

/** `change` `{ project }`: a runner's recipe appeared, changed or went away. */
export const repoStackEvents = new EventEmitter();

/** `<machine>\0<project>\0<source>` -> `{ file, text, at }`, for runners only. */
const cache = new Map();
const refreshing = new Set();

/**
 * The machine file's name under the stacks folder, without extension: the
 * GitHub `owner/repo` in lower case, so two boards that gave the project
 * different ids share it; the id when the project names no repository.
 */
function stackName(project) {
  const repo = String(project?.repo ?? '').toLowerCase();
  const parts = repo.split('/');
  const safe = parts.length === 2 && parts.every((x) => /^[\w.-]+$/.test(x) && x !== '.' && x !== '..');
  return safe ? parts : [String(project?.id ?? '').toLowerCase()];
}

/** Where the person's own recipe of a project goes on this machine, for messages. */
export function machineStackHint(projectId) {
  return `~/${[...HOME_SEGMENTS, ...stackName(projectOf(projectId))].join('/')}.json`;
}

function where(projectId, name, source) {
  const { machine } = machineViewFor({ project: projectId }, name);
  if (!machine) return null;
  const local = machine.kind === 'local';
  if (source === 'machine') {
    const parts = stackName(projectOf(projectId));
    parts[parts.length - 1] += '.json';
    if (local) {
      const dir = process.env.HFSMON_STACKS_DIR || path.join(os.homedir(), ...HOME_SEGMENTS);
      return { machine, file: path.join(dir, ...parts) };
    }
    return machine.home ? { machine, file: machine.path.join(machine.home, ...HOME_SEGMENTS, ...parts) } : null;
  }
  // Here the registry says where the checkout is, as for the project descriptor.
  const repoPath = local ? projectOf(projectId)?.repoPath : machine.repoPath;
  return repoPath ? { machine, file: machine.path.join(repoPath, ...SEGMENTS) } : null;
}

/** Where that file is on this machine. */
export const machineStackFile = (projectId) => where(projectId, 'local', 'machine')?.file ?? null;

/**
 * Reads the recipes again from the machine. A no-op for this machine.
 *
 * @throws {Error} when the runner cannot be asked; the cached copy stays.
 */
export async function loadRepoStack(projectId, name = 'local') {
  const base = machines()[name];
  if (!base || base.kind === 'local') return;
  // Both paths may hang from the runner's home, unknown until it answers.
  await ensureHome(name);
  for (const source of SOURCES) await load(projectId, name, source);
}

async function load(projectId, name, source) {
  const at = where(projectId, name, source);
  if (!at) return;
  const { machine, file } = at;
  const text = (await machine.fs.exists(file)) ? await machine.fs.readFile(file) : null;
  const key = `${name}\0${projectId}\0${source}`;
  const before = cache.get(key);
  cache.set(key, { file, text, at: Date.now() });
  if ((before?.text ?? null) !== text) repoStackEvents.emit('change', { project: projectId });
}

function refresh(projectId, name, source) {
  const key = `${name}\0${projectId}\0${source}`;
  if (refreshing.has(key)) return;
  refreshing.add(key);
  ensureHome(name)
    .then(() => load(projectId, name, source))
    // Unreachable: keep what there is and do not ask again right away.
    .catch(() => cache.set(key, { ...(cache.get(key) ?? { file: null, text: null }), at: Date.now() }))
    .finally(() => refreshing.delete(key));
}

/**
 * Whether what {@link repoStackText} answers for this machine comes from a
 * real read: always on this machine; on a runner, only when every source was
 * read from it at least once (its file, or its absence). A runner never heard
 * from answers `null` too, and that `null` means «don't know», not «none».
 *
 * @param {string} projectId a registered project.
 * @param {string} [name] the machine that is read.
 */
export function repoStackKnown(projectId, name = 'local') {
  if (machines()[name]?.kind !== 'runner') return true;
  return SOURCES.every((source) => {
    const at = where(projectId, name, source);
    // No home yet: the machine's own file has no path, so it was never read.
    if (!at) return source !== 'machine';
    return cache.get(`${name}\0${projectId}\0${source}`)?.file === at.file;
  });
}

/**
 * A recipe as last known: `{ file, text }`, or `null` when there is none (or a
 * runner has not been heard from yet).
 *
 * @param {string} projectId a registered project.
 * @param {string} [name] the machine that is read.
 * @param {'machine'|'repo'} [source]
 */
export function repoStackText(projectId, name = 'local', source = 'repo') {
  const at = where(projectId, name, source);
  if (machines()[name]?.kind === 'runner') {
    const cached = cache.get(`${name}\0${projectId}\0${source}`);
    if (!cached || Date.now() - cached.at > STALE_MS) refresh(projectId, name, source);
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
