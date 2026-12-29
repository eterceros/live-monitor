// Whether a process a test started, or one started by that one, is still running,
// without asking for its pid: Windows hands a freed pid out again within seconds, so
// "that pid is alive" may be about another test's process. The code of the process
// connects back here, and the system closes that connection when the process ends,
// however it ends. It also works the other way: closing it ends the process, so
// nothing has to be killed by pid at the end of a test. Only `node:*` imports.
import { randomUUID } from 'node:crypto';
import net from 'node:net';

// Taken here, so that a test which mocks the timers does not stop these.
const { setTimeout, clearTimeout } = globalThis;
const LIMIT_MS = 30_000;

/**
 * `code(then)` is the code (CommonJS) for a process that must live until it is killed or
 * `close` is called; `then` runs in it once it is counted here. `up(n)` resolves when `n`
 * have connected, `gone()` when all of those have ended; `running` is how many are left.
 */
export async function lifeline() {
  // Whoever else connects to this port does not know the key, and does not count.
  const key = randomUUID();
  const sockets = new Set();
  const ours = new Set();
  const waiting = new Set();
  let seen = 0;
  const changed = () => { for (const look of [...waiting]) look(); };
  const server = net.createServer((socket) => {
    let text = '';
    sockets.add(socket);
    socket.on('error', () => { /* `close` follows */ });
    socket.on('close', () => { sockets.delete(socket); ours.delete(socket); changed(); });
    socket.on('data', (d) => {
      text += d;
      if (text !== key) return;
      ours.add(socket);
      seen += 1;
      socket.write('.');
      changed();
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();

  const when = (done, what) => new Promise((resolve, reject) => {
    const look = () => {
      if (!done()) return;
      waiting.delete(look);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      waiting.delete(look);
      reject(new Error(`waited too long for ${what()}`));
    }, LIMIT_MS);
    waiting.add(look);
    look();
  });

  return {
    code: (then = '') => `require('node:net').connect(${port}, '127.0.0.1')`
      + `.on('connect', function () { this.write('${key}'); }).on('data', () => { ${then} })`
      + ".on('error', () => {}).on('close', () => process.exit(9));",
    get running() { return ours.size; },
    up: (n = 1) => when(() => seen >= n, () => `${n} process(es) to start, ${seen} did`),
    gone: () => when(() => ours.size === 0, () => `${ours.size} process(es) to end`),
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => { server.close(resolve); });
    },
  };
}
