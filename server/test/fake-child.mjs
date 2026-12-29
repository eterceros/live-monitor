import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';

/**
 * Until test `t` ends, a `spawn` in this process whose first argument is `mark` starts
 * nothing and gets the child returned here, whose events the test emits in the order it
 * wants. Any other spawn is the real one.
 */
export function fakeChild(t, mark) {
  const child = Object.assign(new EventEmitter(), {
    pid: 2 ** 31 - 1,   // no system gives this one: nothing real can be ended by it
    exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
    /** The order Node may give: 'exit' first, `text` read after it, 'close' last. */
    endWithTextInThePipe(code, text) {
      child.exitCode = code;
      child.emit('exit', code, null);
      child.stdout.emit('data', Buffer.from(text));
      child.emit('close', code, null);
    },
  });
  const { spawn } = childProcess;
  const fake = t.mock.method(childProcess, 'spawn', (bin, args, opts) => (args?.[0] === mark ? child : spawn(bin, args, opts)));
  syncBuiltinESMExports();   // the product's `import { spawn }` sees it too
  t.after(() => { fake.mock.restore(); syncBuiltinESMExports(); });
  return child;
}
