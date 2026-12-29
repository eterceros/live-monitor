import './isolate.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { removeTreeReported } from './teardown.mjs';
import { WIN, REPO, freePort, gone, killTree, waitFor, answers, cleanEnv } from './ps1-common.mjs';

/**
 * stop.ps1 in a throwaway copy of the repo, against stub processes this test starts
 * on free ports. Nothing here can reach the live board: the sandbox's config.json
 * names a closed decoy port (never 7420), the sweep range is a single port that this
 * test's own process holds, and the environment has no HFSMON_* variable.
 */

export { REPO, freePort, gone, running, waitFor } from './ps1-common.mjs';

export const SKIP = WIN ? false : 'solo Windows';

// A «board»: records every request, answers /api/flush with the status in behavior.json.
export const FAKE_BOARD = `
const http = require('http'); const fs = require('fs'); const path = require('path');
const root = path.resolve(__dirname, '..', '..');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'behavior.json'), 'utf8'));
setTimeout(() => process.exit(0), 3 * 60 * 1000);
http.createServer((req, res) => {
  fs.appendFileSync(path.join(root, 'requests.log'), req.method + ' ' + req.url + '\\n');
  if (req.method === 'POST' && req.url === '/api/flush') {
    res.writeHead(cfg.flushStatus, { 'content-type': 'application/json' });
    res.end(cfg.flushStatus === 200 ? '{"ok":true}' : '{"ok":false,"error":"could not save: disk full"}');
    return;
  }
  res.writeHead(404); res.end();
}).listen(cfg.port, '127.0.0.1');
`;

export const LISTENER = `
require('net').createServer().listen(Number(process.argv[2]), '127.0.0.1');
setTimeout(() => process.exit(0), 3 * 60 * 1000);
`;

export function makeSandbox(name, { config = {}, local = null, flushStatus = 200, repoName = 'repo' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hfsmon-stopsafe-${name}-`));
  const repo = path.join(dir, repoName);
  fs.mkdirSync(path.join(repo, 'server', 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'helper'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'stop.ps1'), path.join(repo, 'stop.ps1'));
  fs.writeFileSync(path.join(repo, 'config.json'), JSON.stringify(config));
  if (local) fs.writeFileSync(path.join(repo, 'config.local.json'), JSON.stringify(local));
  fs.writeFileSync(path.join(repo, 'server', 'src', 'index.js'), FAKE_BOARD);
  fs.writeFileSync(path.join(repo, 'helper', 'listen.js'), LISTENER);
  const env = cleanEnv();
  void flushStatus;
  return { dir, repo, env, children: [] };
}

export async function startBoard(ctx, port, flushStatus) {
  fs.writeFileSync(path.join(ctx.repo, 'behavior.json'), JSON.stringify({ port, flushStatus }));
  const child = spawn(process.execPath, [path.join(ctx.repo, 'server', 'src', 'index.js')],
    { cwd: path.join(ctx.repo, 'server'), stdio: 'ignore', windowsHide: true });
  ctx.children.push(child);
  fs.writeFileSync(path.join(ctx.repo, '.hfs-monitor.pid'), String(child.pid));   // after the spawn: «started before the file»
  assert.ok(await waitFor(async () => {
    try { return (await fetch(`http://127.0.0.1:${port}/x`, { signal: AbortSignal.timeout(1500) })).status === 404; } catch { return false; }
  }, 60_000), 'the stub board answers');
  fs.rmSync(path.join(ctx.repo, 'requests.log'), { force: true });   // forget our own probe
  return child;
}

export function startListener(ctx, script, cwd, port) {
  const child = spawn(process.execPath, [script, String(port)], { cwd, stdio: 'ignore', windowsHide: true });
  ctx.children.push(child);
  return child;
}

export const requests = (ctx) => {
  try { return fs.readFileSync(path.join(ctx.repo, 'requests.log'), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; }
};

// Below the 3 min the stub listeners live, so a slow stop cannot pass as a stopped stub.
export function runStop(ctx, args, timeoutMs = 150_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ctx.repo, 'stop.ps1'), ...args],
      { cwd: ctx.repo, env: ctx.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const timer = setTimeout(() => { killTree(child); reject(new Error(`stop.ps1 did not finish:\n${output}`)); }, timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

export async function cleanup(ctx, ...extra) {
  const children = [...ctx.children, ...extra];
  for (const c of children) { try { c.kill(); } catch { /* gone */ } }
  await waitFor(() => children.every(gone), 3000);
  await removeTreeReported('stop-ps1-safety', ctx.dir, { tolerate: true, timeoutMs: 3000 });
}

export const NO_SWEEP = ['-PortFrom', '1', '-PortTo', '0'];

export const reachable = (port) => new Promise((res) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); });

/** Starts `node <script> <port>` (cwd as given), sweeps exactly that port, says whether it was closed. */
export async function sweepOne(ctx, script, cwd, { nodeArgs = [] } = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [...nodeArgs, script, String(port)], { cwd, stdio: 'ignore', windowsHide: true });
  ctx.children.push(child);
  assert.ok(await waitFor(() => reachable(port), 60_000), `the stub listener is up (${script})`);
  const r = await runStop(ctx, ['-PortFrom', String(port), '-PortTo', String(port)]);
  assert.equal(r.code, 0, r.output);
  const closed = await waitFor(() => gone(child), 4000);
  if (!closed) assert.match(r.output, /NO se toca/, 'a process left alone is listed');
  return closed;
}

export const put = (dir) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'listen.js'), LISTENER); return path.join(dir, 'listen.js'); };
