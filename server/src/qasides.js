import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { snapshot, classifyHolders, treeOf, endCaptured } from './holders.js';
import { machineFor } from './machine.js';
import { writeAtomicSync } from './persistcache.js';
import { removeTaskDocker } from './taskdocker.js';
import { taskTmpDir } from './taskenv.js';
import { isProjectWorktree, removeWorktree } from './worktree.js';

/**
 * What a before/after comparison (`qareplay.js`) leaves when the board dies
 * halfway: its worktree and the second copy of the app. Each comparison is
 * written down while it lasts, and the next start of the board takes away what
 * it can prove to be one's own:
 *
 * - a process, by the pid and start time taken while the board was its parent,
 *   or because it hangs below one of those;
 * - the worktree, by a mark in its git folder that only that comparison wrote.
 *
 * Anything else found there is left, with the worktree, and said in the log;
 * the Leftovers window shows it. Only on this machine: a runner has processes
 * the board cannot tell apart this way, so nothing is written down for one.
 */
const FILE = path.join(DATA_DIR, 'qa-sides.json');
const MARK = 'board-qa-side';

/** Seams for tests. */
export const sideHooks = { snapshot, endCaptured, removeWorktree, machine: machineFor };

const load = () => { try { return JSON.parse(readFileSync(FILE, 'utf8')) ?? {}; } catch { return {}; } };
const change = (fn) => { const all = load(); fn(all); writeAtomicSync(FILE, [JSON.stringify(all)]); };

/** The mark's file: `<dir>/.git` of a linked worktree says where its git folder is. */
async function markOf(machine, dir) {
  const gitDir = /^gitdir: (.+)$/m.exec(await machine.fs.readFile(machine.path.join(dir, '.git')))?.[1].trim();
  if (!gitDir) throw new Error(`${dir} is not a linked worktree`);
  return machine.path.join(machine.path.resolve(dir, gitDir), MARK);
}

/** Writes a comparison down, once its worktree exists. */
export async function rememberSide(key, side, machine) {
  if (machine.kind !== 'local') return;
  const id = randomUUID();
  await machine.fs.writeFile(await markOf(machine, side.worktreePath), id);
  change((all) => { all[key] = { id, project: side.project, dir: side.worktreePath, createdAt: side.createdAt, processes: [] }; });
}

/** Adds the servers just started (`pids`, the board's own children) with everything below them. */
export async function rememberProcesses(key, pids) {
  if (!pids.length || !load()[key]) return;
  const procs = await sideHooks.snapshot();
  const processes = pids.flatMap((pid) => treeOf(procs, pid)).map(({ pid, start }) => ({ pid, start }));
  change((all) => { if (all[key]) all[key].processes = processes; });
}

export function forgetSide(key) {
  if (load()[key]) change((all) => { delete all[key]; });
}

/** Ends the servers this comparison started. Answers what else is inside, which is not its own to end. */
async function endOwn(rec) {
  const procs = await sideHooks.snapshot(rec.dir);
  const known = procs.filter((p) => p.inside && p.start && rec.processes.some((r) => r.pid === p.pid && r.start === p.start));
  const own = [...new Set(known.flatMap((p) => treeOf(procs, p.pid)))];
  if (own.length) await sideHooks.endCaptured(own);
  const { end, spare } = classifyHolders(own.length ? await sideHooks.snapshot(rec.dir) : procs);
  return [...end, ...spare];
}

async function cleanOne(key, rec, log) {
  const machine = sideHooks.machine('local', rec.project);
  if (await machine.fs.exists(rec.dir)) {
    const mark = await markOf(machine, rec.dir).then((file) => machine.fs.readFile(file)).catch(() => null);
    const proven = mark === rec.id && await isProjectWorktree(machine, rec.dir);
    // Off, or absent: its containers stay, and the Leftovers window shows them.
    if (proven) await removeTaskDocker({ createdAt: rec.createdAt, sideOf: {} }, machine, rec.dir, { log }).catch(() => {});
    // Last: deleting the worktree ends whatever is still inside it.
    const others = await endOwn(rec);
    if (!proven) {
      log(`${rec.dir} is not the worktree of that comparison: left as it is`);
      forgetSide(key);
      return;
    }
    if (others.length) {
      log(`${rec.dir} is left: in use by ${others.map((p) => `pid ${p.pid} (${p.what})`).join('; ')}`);
      return;
    }
    await sideHooks.removeWorktree(machine, rec.dir);
  } else await endOwn(rec);
  await machine.fs.rm(taskTmpDir(machine, rec.dir), { retries: 3 }).catch(() => {});
  forgetSide(key);
  log(`${rec.dir}: removed what a comparison left when the board stopped`);
}

let cleaning = Promise.resolve();

/** At the start of the board, before any comparison of this run. Never throws. */
export function cleanLeftSides(log = (line) => console.log(`[qa] ${line}`)) {
  const left = Object.entries(load());
  cleaning = (async () => {
    for (const [key, rec] of left) await cleanOne(key, rec, log).catch((e) => log(`could not clean ${rec?.dir}: ${e.message}`));
  })();
  return cleaning;
}

/** A new comparison waits for it: both use the same folder. */
export const sidesCleaned = () => cleaning;
