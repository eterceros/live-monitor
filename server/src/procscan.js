import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';

/**
 * Who else uses a checkout, read from `/proc` (Linux only; elsewhere every
 * answer is empty). Builtins only: `upgrade-local.mjs` imports this file too,
 * and that script must run while `server/node_modules` is being replaced.
 *
 * Two kinds of use matter before `npm ci` replaces `node_modules`:
 *
 * - `modules`: a process whose executable, or any argument, lies inside
 *   `server/node_modules` or `web/node_modules` — the SDK's bundled `claude`,
 *   a `vite` — would have its files swapped under it.
 * - `sessions`: another long-lived process started from `<root>/server` (on
 *   dev-worker1 the runner shares the checkout with the board) that has a
 *   `claude` below it, or a command below it working inside the checkout
 *   itself (a runner update's `git pull` or `npm ci`): the rule is to update
 *   the shared checkout only while both of them are idle.
 *
 * `siblings` lists those other processes whatever they are doing: after an
 * `npm ci` in `server/` they still run the modules they loaded.
 *
 * `selfPid` and everything below it are left out: they are the caller's own.
 */

const readText = (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
const readLink = (file) => { try { return readlinkSync(file); } catch { return null; } };

/** Every process `/proc` lets this user see: `{ pid, ppid, start, comm, exe, cwd, argv }`. */
export function listProcesses(procRoot = '/proc') {
  let names;
  try { names = readdirSync(procRoot); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const dir = path.join(procRoot, name);
    const stat = readText(path.join(dir, 'stat'));
    if (!stat) continue;
    // `pid (comm) state ppid …`: comm may hold spaces and parentheses.
    const close = stat.lastIndexOf(')');
    const comm = stat.slice(stat.indexOf('(') + 1, close);
    const fields = stat.slice(close + 2).split(' ');
    const ppid = Number(fields[1]);
    const start = Number(fields[19]) || 0;
    const argv = (readText(path.join(dir, 'cmdline')) ?? '').split('\0').filter(Boolean);
    out.push({ pid: Number(name), ppid, start, comm, exe: readLink(path.join(dir, 'exe')), cwd: readLink(path.join(dir, 'cwd')), argv });
  }
  return out;
}

export function descendants(procs, pid) {
  const children = new Map();
  for (const p of procs) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p);
  }
  const found = new Set();
  const stack = [pid];
  while (stack.length) {
    const next = stack.pop();
    for (const child of children.get(next) ?? []) {
      if (found.has(child.pid)) continue;
      found.add(child.pid);
      stack.push(child.pid);
    }
  }
  return found;
}

const isClaude = (p) => p.comm === 'claude' || path.basename(p.exe ?? '') === 'claude';
const describe = (p) => (p.argv.length ? p.argv.join(' ') : p.comm).slice(0, 160);

/** `{ modules, sessions, siblings }` for the checkout at `root`; see the comment at the top. */
export function checkoutUse(root, { selfPid = process.pid, procRoot = '/proc' } = {}) {
  if (procRoot === '/proc' && process.platform !== 'linux') return { modules: [], sessions: [], siblings: [] };
  const procs = listProcesses(procRoot);
  const own = descendants(procs, selfPid);
  own.add(selfPid);
  const others = procs.filter((p) => !own.has(p.pid));
  const moduleDirs = ['server', 'web'].map((d) => `${path.join(root, d, 'node_modules')}${path.sep}`);
  const inModules = (s) => typeof s === 'string' && moduleDirs.some((d) => s.startsWith(d));
  const modules = others
    .filter((p) => inModules(p.exe) || p.argv.some(inModules))
    .map((p) => ({ pid: p.pid, what: describe(p) }));
  const serverDir = path.join(root, 'server');
  const inCheckout = (dir) => typeof dir === 'string' && (dir === root || dir.startsWith(`${root}${path.sep}`));
  const sessions = [];
  const siblings = [];
  for (const p of others) {
    if (p.cwd !== serverDir) continue;
    // A process whose parent also runs from there is that parent's child, counted with it.
    if (others.some((q) => q.pid === p.ppid && q.cwd === serverDir)) continue;
    siblings.push({ pid: p.pid, what: describe(p) });
    const tree = descendants(procs, p.pid);
    const below = procs.filter((q) => tree.has(q.pid));
    const count = below.filter(isClaude).length;
    const commands = below.filter((q) => !isClaude(q) && inCheckout(q.cwd)).length;
    if (count || commands) sessions.push({ pid: p.pid, what: describe(p), sessions: count, commands });
  }
  return { modules, sessions, siblings };
}

/** The same, in words, or an empty list when nothing else uses the checkout. */
export function checkoutUseProblems(use) {
  const problems = [];
  for (const m of use.modules) problems.push(`pid ${m.pid} runs from node_modules (${m.what})`);
  for (const s of use.sessions) {
    if (s.sessions) problems.push(`pid ${s.pid} (${s.what}) shares this checkout and has ${s.sessions} claude session(s) open`);
    if (s.commands) problems.push(`pid ${s.pid} (${s.what}) is running ${s.commands} command(s) inside this checkout (an update of its own?)`);
  }
  return problems;
}
