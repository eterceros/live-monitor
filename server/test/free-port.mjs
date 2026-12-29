// A free port for a test that starts a server. Test files run at the same time in
// processes of their own: asking the system for port 0, closing it and using the
// number later lets two of them get the same one, or lets the system hand it out
// meanwhile for an outgoing connection.
//
// These ports are outside the range the system hands out by itself (32768-60999 on
// Linux, 49152-65535 on Windows) and outside the board's, and each one is claimed
// with a file that names the process using it. This file must only import `node:*`.
import { randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const FIRST = 30000;
export const COUNT = 2700;
const STALE_MS = 60 * 60 * 1000;

/** Shared by every test process: `tmp-guard.mjs` gives each one its own temp folder. */
export function claimsDir() {
  const own = process.env.HFSMON_TEST_TMP;
  return path.join(own ? path.dirname(own) : tmpdir(), 'hfsmon-test-ports');
}

const mine = new Set();
let watchingExit = false;

function dropMine() {
  for (const file of mine) {
    try {
      // After an hour another process may have taken it over.
      if (readFileSync(file, 'utf8') === String(process.pid)) unlinkSync(file);
    } catch { /* never throw at exit: a claim left behind is stale */ }
  }
  mine.clear();
}

function create(file) {
  try {
    writeFileSync(file, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0); // flaky-ok: only frees the claim; a reused pid keeps it for an hour at most
    return true;
  } catch (e) {
    // Any other code means there is no such process (or no such pid can exist).
    return e.code === 'EPERM';
  }
}

function isStale(file) {
  const pid = Number(readFileSync(file, 'utf8'));
  if (pid === process.pid) return false;
  if (Date.now() - statSync(file).mtimeMs > STALE_MS) return true;
  return pid > 0 && !isRunning(pid); // empty: its owner is writing it right now
}

/** Takes the claim of a process that is gone. One at a time, or the second to look would remove the first one's new claim. */
function takeOver(file) {
  const turn = `${file}.taking`;
  try {
    if (!isStale(file)) return false;
    mkdirSync(turn);
  } catch {
    return false;
  }
  try {
    if (!isStale(file)) return false;
    unlinkSync(file);
    return create(file);
  } catch {
    return false;
  } finally {
    try { rmdirSync(turn); } catch { /* that port is never taken over again, nothing worse */ }
  }
}

const canBind = (port, host) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, host, () => s.close(() => resolve(true)));
});

/**
 * A port nobody uses, claimed for this process until it ends.
 *
 * @param {{ from?: number }} [o] where to start looking; at random by default
 */
export async function freePort({ from = FIRST + randomInt(COUNT) } = {}) {
  const dir = claimsDir();
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < COUNT; i += 1) {
    const port = FIRST + ((from - FIRST + i) % COUNT);
    const file = path.join(dir, String(port));
    if (!create(file) && !takeOver(file)) continue;
    if (!watchingExit) process.once('exit', dropMine);
    watchingExit = true;
    mine.add(file);
    if (await canBind(port, '127.0.0.1') && await canBind(port, '0.0.0.0')) return port;
    try {
      unlinkSync(file);
      mine.delete(file);
    } catch { /* held for a moment: the exit handler tries again */ }
  }
  throw new Error(`no free port between ${FIRST} and ${FIRST + COUNT - 1}: every one is claimed in ${dir} or in use`);
}

/** `count` ports in a row, all claimed like `freePort` does: what a stack's `portRange` needs. */
export async function freePortRange(count, o) {
  let from = await freePort(o);
  let to = from;
  while (to - from + 1 < count) {
    const next = await freePort({ from: to + 1 });
    if (next !== to + 1) from = next; // one in the middle was taken: start again after it
    to = next;
  }
  return { from, to };
}
