import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { snapshot, classifyHolders, treeOf, endCaptured } from './holders.js';
import { machineFor } from './machine.js';
import { writeAtomicSync } from './persistcache.js';
import { removeTaskDocker } from './taskdocker.js';
import { taskTmpDir } from './taskenv.js';
import { isProjectWorktree, removeWorktree, RO } from './worktree.js';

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
 * the Leftovers window shows it. So is a worktree with changes git does not
 * have, and everything of a board that is still alive: this one may have
 * started on a copy of its data. On a runner the board cannot tell processes
 * apart this way: there the mark only lets the next comparison reuse the folder.
 */
const FILE = path.join(DATA_DIR, 'qa-sides.json');
const MARK = 'board-qa-side';

/** A scan starts PowerShell and takes 6 to 15 s on a busy Windows; nobody waits for these, so they get longer. */
const SCAN = { timeoutMs: 120_000 };

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Seams for tests. */
export const sideHooks = {
  snapshot: (dir) => snapshot(dir, SCAN), endCaptured: (list) => endCaptured(list, SCAN), removeWorktree, machine: machineFor, pidAlive,
};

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
  const id = randomUUID();
  await machine.fs.writeFile(await markOf(machine, side.worktreePath), id);
  change((all) => { all[key] = {
    id, project: side.project, machine: machine.name, dir: side.worktreePath, createdAt: side.createdAt, processes: [],
    // `start` comes with the first scan; until then a live pid counts as the owner.
    owner: { host: os.hostname(), pid: process.pid, start: null },
  }; });
}

/** Adds the servers just started (`pids`, the board's own children) with everything below them. */
export async function rememberProcesses(key, pids) {
  if (!pids.length || !load()[key]) return;
  const procs = await sideHooks.snapshot();
  const processes = pids.flatMap((pid) => treeOf(procs, pid)).map(({ pid, start }) => ({ pid, start }));
  const start = procs.find((p) => p.pid === process.pid)?.start ?? null;
  change((all) => { if (all[key]) Object.assign(all[key], { processes, owner: { ...all[key].owner, start } }); });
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

/** Whether another board, still running, wrote this down. What cannot be told counts as yes. */
async function ownerAlive({ owner }) {
  if (!owner || owner.host !== os.hostname()) return true;
  // This same run, whose comparison is over; or an earlier board that had this pid.
  if (owner.pid === process.pid || !sideHooks.pidAlive(owner.pid)) return false;
  if (!owner.start) return true;
  return (await sideHooks.snapshot()).some((p) => p.pid === owner.pid && p.start === owner.start);
}

/** Work that deleting the worktree would lose: changes, or commits no branch has. */
async function hasWork(machine, dir) {
  const status = await machine.exec('git', [RO, 'status', '--porcelain'], { cwd: dir, timeoutMs: 60_000 });
  const refs = await machine.exec('git', [RO, 'for-each-ref', '--count=1', '--contains', 'HEAD'], { cwd: dir, timeoutMs: 60_000 });
  return !status.ok || Boolean(status.stdout.trim()) || !refs.ok || !refs.stdout.trim();
}

/** Takes away what one comparison left. Answers why its folder stays, or null when it is gone. */
async function cleanOne(key, rec, machine, log) {
  if (await ownerAlive(rec)) return `another board (pid ${rec.owner?.pid} on ${rec.owner?.host}) may be using it`;
  const local = machine.kind === 'local';
  if (await machine.fs.exists(rec.dir)) {
    const mark = await markOf(machine, rec.dir).then((file) => machine.fs.readFile(file)).catch(() => null);
    const proven = mark === rec.id && await isProjectWorktree(machine, rec.dir);
    const changed = 'it has changes that are not in git; if you do not need them, delete it in Leftovers';
    const worked = proven && await hasWork(machine, rec.dir);
    // Off, or absent: its containers stay, and the Leftovers window shows them.
    if (proven && !worked) await removeTaskDocker({ createdAt: rec.createdAt, sideOf: {} }, machine, rec.dir, { log }).catch(() => {});
    // Last: deleting the worktree ends whatever is still inside it.
    const others = local ? await endOwn(rec) : [];
    if (!proven) {
      forgetSide(key);
      return NOT_OURS;
    }
    if (others.length) return `in use by ${others.map((p) => `pid ${p.pid} (${p.what})`).join('; ')}`;
    if (worked || await hasWork(machine, rec.dir)) return changed;
    await sideHooks.removeWorktree(machine, rec.dir);
  } else if (local) await endOwn(rec);
  await machine.fs.rm(taskTmpDir(machine, rec.dir), { retries: 3 }).catch(() => {});
  forgetSide(key);
  log(`${rec.dir}: removed what an earlier comparison left`);
  return null;
}

const NOT_OURS = 'nothing proves that this board made it; if nobody uses it, delete it in Leftovers';

let cleaning = Promise.resolve();

/**
 * At the start of the board, before any comparison of this run. It goes on in
 * the background: the board does not wait for it. Never throws.
 */
export function cleanLeftSides(log = (line) => console.log(`[qa] ${line}`)) {
  const left = Object.entries(load()).filter(([, rec]) => rec?.machine === 'local');
  cleaning = (async () => {
    for (const [key, rec] of left) {
      try {
        const why = await cleanOne(key, rec, sideHooks.machine('local', rec.project), log);
        if (why) log(`${rec.dir} is left as it is: ${why}`);
      } catch (e) {
        // A scan cut at its limit carries its whole script as the message.
        log(`could not clean ${rec.dir}: ${e.killed ? 'looking for its processes took too long' : e.message.split('\n')[0].slice(0, 200)}`);
      }
    }
  })();
  return cleaning;
}

/** Frees the folder a new comparison needs. Throws, touching nothing, when it is not this board's to delete. */
export async function freeFolder(key, machine, dir, log) {
  await cleaning; // both use the same folder
  if (!(await machine.fs.exists(dir))) return;
  const rec = load()[key];
  const why = rec?.machine === machine.name && machine.samePath(rec.dir, dir) ? await cleanOne(key, rec, machine, log) : NOT_OURS;
  if (why) throw new Error(`the comparison needs the folder ${dir}, which is already there: ${why}`);
}
