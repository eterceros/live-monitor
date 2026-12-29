// The port of the browser tests' dev server. It is one of the claimed ports of the
// server tests (`server/test/free-port.mjs`): it stays claimed until this process
// ends, so nobody takes it between the check and the server's start. Each worktree
// starts looking at its own place in the range, so it tends to keep the same one.
import { createHash } from 'node:crypto';
import { COUNT, FIRST, freePort as claimPort } from '../../../server/test/free-port.mjs';

/** @param {string} dir the worktree's web folder */
export function freePort(dir) { // flaky-ok: it hands out claimed ports
  return claimPort({ from: FIRST + (createHash('sha256').update(dir).digest().readUInt32BE(0) % COUNT) });
}
