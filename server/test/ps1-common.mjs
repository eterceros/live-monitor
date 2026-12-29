// What the PowerShell suites (upgrade-ps1-*, restart-ps1-*, stop-ps1-*) share. Their
// files run at the same time: each test has its own sandbox folder and free port.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WIN = process.platform === 'win32';
export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export { freePort } from './free-port.mjs';

/**
 * For diagnostics and for strangers known to be running. Never use it to prove that a
 * process ended, nor compare pids to prove that two processes differ.
 */
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Has this child ended? A pid says nothing once its process ended (Windows hands it
 * out again within seconds); our own child is asked through its handle.
 */
export const gone = (child) => child.exitCode !== null || child.signalCode !== null;

/** Is this child running right now? Until node has seen it end its pid is still its own. */
// flaky-ok: node has not reaped this child, so its pid is still its own
export const running = (child) => !gone(child) && alive(child.pid);

/** Ends a child that is still running, on Windows with everything it started. */
export function killTree(child) {
  if (gone(child)) return;
  if (!WIN) { child.kill('SIGKILL'); return; }
  try {
    // flaky-ok: node has not reaped this child, so its pid is still its own
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch { /* it ended meanwhile */ }
}

export async function waitFor(fn, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > deadline) return false;
    await delay(200);
  }
}

export async function answers(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/upgrade`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

export const STOP_FILE = 'fake-board.stop';
export const STOPPED_FILE = 'fake-board.stopped';

/**
 * Goes at the top of every stub board that start.ps1 launches: the board says who it is
 * on `/whoami` and ends itself when STOP_FILE appears in its sandbox, noting it in STOPPED_FILE.
 */
export const BOARD_CONTROL = `
const __ctlRoot = require('path').resolve(__dirname, '..', '..');
function __checkStop() {
  const fs = require('fs');
  const file = (name) => require('path').join(__ctlRoot, name);
  if (!fs.existsSync(file('${STOP_FILE}'))) return;
  try { fs.appendFileSync(file('${STOPPED_FILE}'), process.pid + '\\n'); } catch {}
  process.exit(0);
}
__checkStop();
setInterval(__checkStop, 200).unref();
const __boot = require('crypto').randomUUID();
function __whoami(req, res) {
  if (req.url !== '/whoami') return false;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ pid: process.pid, boot: __boot }));
  return true;
}
`;

/** `{ pid, boot }` of the stub board on the port (`boot` is new at every start), or null. */
export async function whoami(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/whoami`, { signal: AbortSignal.timeout(2000) });
    return res.status === 200 ? await res.json() : null;
  } catch {
    return null;
  }
}

/**
 * The board is asked to end through its own sandbox folder, never by pid; a board that a
 * detached worker starts later finds the file and ends at once. Says whether the board
 * acknowledged it (true when there is no pid file).
 */
export async function stopStartedBoard(repo, { waitMs = 5000 } = {}) {
  try { fs.writeFileSync(path.join(repo, STOP_FILE), ''); } catch { /* no sandbox left */ }
  if (!fs.existsSync(path.join(repo, '.hfs-monitor.pid'))) return true;
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (fs.existsSync(path.join(repo, STOPPED_FILE))) return true;
    if (Date.now() > deadline) return false;
    await delay(100);
  }
}

/** This process's environment without what npm, git, a Claude session or the board put in it. */
export function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(npm_|GIT_|CLAUDE|ANTHROPIC_|HFSMON_)/i.test(k) || /^INIT_CWD$/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}
