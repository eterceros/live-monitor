// One full test suite at a time on this machine, across every worktree: two at
// once make each other three times slower and fail on timing.
//
// The lock is a named pipe (an abstract socket on Linux), not a file: the
// operating system drops it when its process ends, however it ends, so there is
// never a stale lock to clean up. Whoever waits connects to it, is told who holds
// it, and is woken when that connection closes.
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULT_NAME = 'livemon-full-test-suite';

const addressOf = (name) => {
  if (process.platform === 'win32') return `\\\\.\\pipe\\${name}`;
  if (process.platform === 'linux') return `\0${name}`;
  return null; // elsewhere a socket is a file that outlives its process
};

/** Binds the lock. Resolves to a release function, or null when someone holds it. */
function tryTake(address, info) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = net.createServer((s) => {
      sockets.add(s);
      s.on('error', () => {});
      s.on('close', () => sockets.delete(s));
      s.write(`${JSON.stringify(info)}\n`);
    });
    server.once('error', (e) => (e.code === 'EADDRINUSE' ? resolve(null) : reject(e)));
    server.listen(address, () => resolve(() => new Promise((done) => {
      server.close(() => done());
      for (const s of sockets) s.destroy();
    })));
  });
}

/** Connects to the holder, reports it once, and resolves when it is gone. */
function untilReleased(address, onHolder) {
  return new Promise((resolve) => {
    let text = '';
    let told = false;
    const s = net.connect(address);
    s.setEncoding('utf8');
    s.on('data', (d) => {
      text += d;
      if (told || !text.includes('\n')) return;
      told = true;
      try { onHolder(JSON.parse(text.slice(0, text.indexOf('\n')))); } catch { onHolder({}); }
    });
    s.on('error', () => {}); // released between our attempt and this connection
    s.on('close', () => resolve());
  });
}

const describe = (h) => `${h.worktree ?? 'another worktree'} (process ${h.pid ?? '?'}, running since ${
  h.since ? new Date(h.since).toLocaleTimeString('en-GB') : '?'})`;

/**
 * Waits for the machine-wide lock and takes it. Never fails a run: if the lock
 * cannot work here it says so and lets the suite go ahead.
 *
 * @returns {Promise<() => Promise<void>>} releases the lock
 */
export async function takeSuiteLock({ name = DEFAULT_NAME, worktree, log = console.log, remindMs = 60_000 }) {
  const address = addressOf(name);
  if (!address) return async () => {};
  const started = Date.now();
  let holder = null;
  for (;;) {
    let release;
    try {
      release = await tryTake(address, { pid: process.pid, worktree, since: Date.now() });
    } catch (e) {
      log(`[test] No machine-wide lock (${e.code ?? e.message}); running without it.`);
      return async () => {};
    }
    if (release) {
      if (holder) log(`[test] The other suite ended; starting after ${Math.round((Date.now() - started) / 1000)} s of waiting.`);
      return release;
    }
    const remind = setInterval(() => {
      log(`[test] Still waiting for ${describe(holder ?? {})}, ${Math.round((Date.now() - started) / 60_000)} min so far.`);
    }, remindMs);
    await untilReleased(address, (h) => {
      if (h.pid !== holder?.pid) {
        log(`[test] Another full suite is running: waiting for ${describe(h)}. `
          + 'To avoid the wait, run `npm run test:affected` or name the test files.');
      }
      holder = h;
    });
    clearInterval(remind);
    await sleep(50 + Math.random() * 200); // several may be waiting: do not collide
  }
}
