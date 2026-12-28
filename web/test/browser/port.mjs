// The port of the browser tests' dev server. Each worktree starts looking at its
// own place in the range, so two runs that start together do not pick the same
// one between the check and the server's start. The range stays outside the
// boards' ports, their stacks and their e2e runs.
import { createHash } from 'node:crypto';
import net from 'node:net';

export const FIRST = 18400;
export const COUNT = 500;

const isFree = (port) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
});

/** @param {string} dir the worktree's web folder */
export async function freePort(dir) {
  const start = createHash('sha256').update(dir).digest().readUInt32BE(0) % COUNT;
  for (let i = 0; i < COUNT; i += 1) {
    const port = FIRST + ((start + i) % COUNT);
    if (await isFree(port)) return port;
  }
  throw new Error(`no free port between ${FIRST} and ${FIRST + COUNT - 1}`);
}
