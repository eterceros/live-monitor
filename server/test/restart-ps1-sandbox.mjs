import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTreeReported } from './teardown.mjs';
import {
  WIN, REPO, BOARD_CONTROL, STOP_FILE, alive, killTree, waitFor, answers, cleanEnv, stopStartedBoard,
} from './ps1-common.mjs';

/**
 * restart.ps1 and stop.ps1 run for real inside a throwaway copy of the repo
 * (start.ps1 too, whatever version is in the tree: only its exit-code contract
 * is relied on). The board is a stub `server\src\index.js` that answers
 * `/api/upgrade`; `npm` is a fake that always succeeds. Every stop.ps1 /
 * restart.ps1 call gets an EMPTY sweep range (1..0): the real one holds the
 * live board's stacks, and nothing here may touch a process it did not start.
 */

export { answers, freePort, gone, running, waitFor, whoami } from './ps1-common.mjs';

export const SANDBOX_ROOT = process.env.HFSMON_RESTART_SANDBOX || path.join(os.tmpdir(), 'hfsmon-restart-sandbox');
export const SKIP = WIN ? false : 'solo Windows';
export const SWEEP = ['-PortFrom', '1', '-PortTo', '0'];

export const FAKE_BOARD = `${BOARD_CONTROL}const http = require('http');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..', '..');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
// Safety net: a board left behind by a failed test ends itself.
setTimeout(() => process.exit(0), 5 * 60 * 1000);
if (cfg.dies) { console.error('boom: fake board refuses to start'); process.exit(1); }
// Alive but silent for a while, then dead: the case restart's own fail-fast catches.
if (cfg.dieAfterMs) { setTimeout(() => { console.error('boom: fake board died late'); process.exit(1); }, cfg.dieAfterMs); return; }
const srv = http.createServer((req, res) => {
  if (__whoami(req, res)) return;
  if (req.url.startsWith('/api/upgrade')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"job":null}');
    return;
  }
  res.writeHead(404);
  res.end();
});
// listenGate: the board stays silent until the test creates the file.
const gate = cfg.listenGate && path.join(root, cfg.listenGate);
(function open() {
  if (gate && !fs.existsSync(gate)) { setTimeout(open, 100); return; }
  srv.listen(cfg.port, '127.0.0.1');
})();
`;

export const readPid = (ctx) => {
  try {
    return Number.parseInt(fs.readFileSync(path.join(ctx.repo, '.hfs-monitor.pid'), 'utf8'), 10) || 0;
  } catch {
    return 0;
  }
};

export function makeSandbox(name, port, config = {}, npmExit = 0) {
  fs.mkdirSync(SANDBOX_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(SANDBOX_ROOT, `${name}-`));
  const repo = path.join(dir, 'repo');
  const tools = path.join(dir, 'tools');
  for (const d of [repo, tools, path.join(repo, 'server', 'src'), path.join(repo, 'server', 'node_modules'),
    path.join(repo, 'web', 'node_modules')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  for (const f of ['start.ps1', 'stop.ps1', 'restart.ps1']) fs.copyFileSync(path.join(REPO, f), path.join(repo, f));
  fs.writeFileSync(path.join(repo, 'config.json'), JSON.stringify({ port, ...config }));
  fs.writeFileSync(path.join(repo, 'server', 'src', 'index.js'), FAKE_BOARD);
  fs.writeFileSync(path.join(tools, 'npm.cmd'), `@echo off\r\nexit /b ${npmExit}\r\n`);

  const env = cleanEnv();
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path';
  env[pathKey] = [tools, env[pathKey] ?? ''].join(';');
  return { dir, repo, port, env, children: [] };
}

export async function cleanup(ctx) {
  for (const c of ctx.children) {
    try { c.kill(); } catch { /* already gone */ }
  }
  await stopStartedBoard(ctx.repo);
  // A handle may linger; the next run uses a new folder.
  await removeTreeReported('restart-ps1', ctx.dir, { tolerate: true, timeoutMs: 3000 });
}

/** A board started by hand, with its pid file written after the spawn. */
export async function startOldBoard(ctx) {
  const child = spawn(process.execPath, [path.join(ctx.repo, 'server', 'src', 'index.js')],
    { cwd: path.join(ctx.repo, 'server'), stdio: 'ignore', windowsHide: true });
  ctx.children.push(child);
  fs.writeFileSync(path.join(ctx.repo, '.hfs-monitor.pid'), String(child.pid));
  assert.ok(await waitFor(() => answers(ctx.port), 60_000), 'the old board answers');
  return child;
}

/** What the detached worker left behind: the front alone cannot tell a dead worker from a slow one. */
export function workerState(ctx) {
  const read = (f) => {
    try { return fs.readFileSync(path.join(ctx.repo, f), 'utf8').trim(); } catch (e) { return `(${e.code})`; }
  };
  const pid = readPid(ctx);
  return `board pid ${pid} alive: ${pid > 0 && alive(pid)}\nresult: ${read('.hfs-monitor.restart.result')}`
    + `\nworker log:\n${read('hfs-monitor.restart.log')}\nboard err log:\n${read('hfs-monitor.err.log')}`;
}

/** Runs a script with PIPED stdio and resolves on `close` (EOF on the pipes), not `exit`. */
export function runPiped(ctx, script, args, timeoutMs = 300_000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ctx.repo, script), ...args],
      { cwd: ctx.repo, env: ctx.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const timer = setTimeout(() => {
      const state = workerState(ctx);   // before anything here is ended
      try { fs.writeFileSync(path.join(ctx.repo, STOP_FILE), ''); } catch { /* no sandbox left */ }
      killTree(child);
      reject(new Error(`${script} did not close its pipes in ${timeoutMs} ms:\n${output}\n${state}`));
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output, ms: Date.now() - t0 }); });
  });
}
