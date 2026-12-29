import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTreeReported } from './teardown.mjs';
import {
  WIN, REPO, BOARD_CONTROL, STOP_FILE, freePort, killTree, waitFor, answers, cleanEnv, stopStartedBoard,
} from './ps1-common.mjs';

/**
 * upgrade.ps1, start.ps1 and stop.ps1 run for real, but inside a throwaway
 * copy of the repo, with fakes for everything that would touch the machine:
 *
 * - `tools\npm.cmd` runs `fake-npm.mjs`, which rewrites the sandbox's
 *   package.json / package-lock.json like npm would and drops or deletes the
 *   SDK's native `claude.exe` as `tools\scenario.json` says for each install.
 * - `claude.exe` (both the SDK's and the PATH one) is a tiny C# program built
 *   once with the .NET Framework csc: `--version` prints the `claude.version`
 *   file next to it, `install <v>` writes that file. With a
 *   `claude.install-hang` file next to it, `install` turns into the one that
 *   was killed on 2026-09-24: it leaves that file's bytes as
 *   `~\.local\share\claude\versions\<v>`, writes its own pid to
 *   `claude.hang-pid` and then never returns. `claude.install-half` is the
 *   same leftover, but the install exits 1 instead of hanging.
 * - The board is the sandbox's `server\src\index.js`, a stub HTTP server that
 *   the real start.ps1 launches and that answers `/api/upgrade`; the board
 *   being upgraded is a plain node process listening on the same port.
 * - `origin` is a bare repo next to the sandbox; a `pre-push` hook that sleeps
 *   makes the push hang.
 *
 * `tools` goes first on PATH, `~\.local\bin` is removed from it and HOME /
 * USERPROFILE point into the sandbox, so neither the real npm nor the real
 * claude can be reached. stop.ps1's port sweep gets an empty range (1..0):
 * its real range holds the live board's stacks.
 */

export { answers, gone, running, waitFor, whoami } from './ps1-common.mjs';

export const SANDBOX_ROOT = process.env.HFSMON_UPGRADE_SANDBOX || path.join(os.tmpdir(), 'hfsmon-upgrade-sandbox');
export const JOB_ID = 'u-test1';
export const SDK = '@anthropic-ai/claude-agent-sdk';
export const BIN_PKG = '@anthropic-ai/claude-agent-sdk-win32-x64';
export const FILES = ['remote/bootstrap.sh', 'server/package-lock.json', 'server/package.json'];
export const CSC = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
export const SKIP = !WIN ? 'solo Windows'
  : !fs.existsSync(CSC) ? `falta ${CSC}, que compila el claude.exe falso` : false;

export const BOOTSTRAP = [
  '#!/usr/bin/env bash',
  '# Sandbox copy of remote/bootstrap.sh — only the default below matters.',
  'set -euo pipefail',
  'CLAUDE_VERSION_WANTED="${CLAUDE_VERSION_WANTED:-2.1.272}"',
  "say()  { printf '✔ %s\\n' \"$*\"; }",
  "warn() { printf '⚠ %s\\n' \"$*\"; }",
  '[ "$have" = "$CLAUDE_VERSION_WANTED" ] || warn "claude is $have — the board refuses remote tasks"',
  '',
].join('\n');

export const FAKE_CLAUDE_CS = `
using System;
using System.IO;
class FakeClaude {
  static int Main(string[] a) {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    string vf = Path.Combine(dir, "claude.version");
    if (a.Length > 0 && a[0] == "--version") {
      if (!File.Exists(vf)) { Console.Error.WriteLine("no version"); return 1; }
      Console.WriteLine(File.ReadAllText(vf).Trim() + " (Claude Code)");
      return 0;
    }
    if (a.Length > 1 && a[0] == "install") {
      File.AppendAllText(Path.Combine(dir, "claude.calls"), string.Join(" ", a) + "\\n");
      string hang = Path.Combine(dir, "claude.install-hang");
      string half = Path.Combine(dir, "claude.install-half");
      string leave = File.Exists(hang) ? hang : (File.Exists(half) ? half : null);
      if (leave != null) {
        string vdir = Path.Combine(Environment.GetEnvironmentVariable("USERPROFILE"), ".local/share/claude/versions");
        Directory.CreateDirectory(vdir);
        File.WriteAllText(Path.Combine(vdir, a[1]), File.ReadAllText(leave));
        if (leave == half) { Console.Error.WriteLine("install died halfway"); return 1; }
        File.WriteAllText(Path.Combine(dir, "claude.hang-pid"), System.Diagnostics.Process.GetCurrentProcess().Id.ToString());
        System.Threading.Thread.Sleep(600000);
        return 0;
      }
      if (File.Exists(Path.Combine(dir, "claude.install-fail"))) { Console.Error.WriteLine("install failed"); return 1; }
      File.WriteAllText(vf, a[1]);
      Console.WriteLine("Claude Code " + a[1] + " installed");
      return 0;
    }
    return 2;
  }
}
`;

export const FAKE_NPM = `
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(path.join(here, 'scenario.json'), 'utf8'));
fs.appendFileSync(path.join(here, 'npm-calls.log'), JSON.stringify(argv) + '\\n');
// scenario.buildExit makes \`npm run build\` fail; with buildFailsOnce only the
// first one, as when the code the rollback goes back to builds fine.
if (argv[0] === 'run') {
  const builds = fs.readFileSync(path.join(here, 'npm-calls.log'), 'utf8').split('["run"').length - 1;
  process.exit(scenario.buildFailsOnce && builds > 1 ? 0 : scenario.buildExit ?? 0);
}
// scenario.ciExit makes npm ci (the install start.ps1 does) fail.
if (argv[0] === 'ci') process.exit(scenario.ciExit ?? 0);
if (argv[0] !== 'install') process.exit(0);

const n = fs.readFileSync(path.join(here, 'npm-calls.log'), 'utf8').split('\\n')
  .filter(Boolean).filter((l) => JSON.parse(l)[0] === 'install').length;
const pick = (list, fallback) => (list?.length ? list[Math.min(n, list.length) - 1] : fallback);
const at = argv.indexOf('--prefix');
const prefix = path.resolve(at >= 0 ? argv[at + 1] : '.');
const specs = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--prefix');

const pkgFile = path.join(prefix, 'package.json');
const lockFile = path.join(prefix, 'package-lock.json');
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
let sdk = null;
for (const s of specs) {
  const m = /^(@anthropic-ai\\/claude-agent-sdk(?:-win32-x64)?)@(\\d+\\.\\d+\\.\\d+)$/.exec(s);
  if (!m) continue;
  sdk = m[2];
  if (m[1] === '${SDK}' && !argv.includes('--no-save')) {
    pkg.dependencies['${SDK}'] = '^' + sdk;
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\\n');
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    lock.packages[''].dependencies['${SDK}'] = '^' + sdk;
    lock.packages['node_modules/${SDK}'].version = sdk;
    fs.writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\\n');
  }
}
const want = sdk ?? pkg.dependencies['${SDK}'].replace(/^\\^/, '');
const binDir = path.join(prefix, 'node_modules', ...'${BIN_PKG}'.split('/'));
if (pick(scenario.binary, true)) {
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(scenario.fakeClaude, path.join(binDir, 'claude.exe'));
  fs.writeFileSync(path.join(binDir, 'claude.version'), scenario.versions?.[n - 1] ?? '2.1.' + want.split('.')[2]);
  console.log('added 1 package (fake npm, install #' + n + ')');
} else {
  fs.rmSync(path.join(binDir, 'claude.exe'), { force: true });
  console.log('added 1 package, native binary skipped (fake npm, install #' + n + ')');
}
process.exit(pick(scenario.exit, 0));
`;

export const FAKE_BOARD = `${BOARD_CONTROL}const http = require('http');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..', '..');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
// Safety net: a board left behind by a failed test ends itself.
setTimeout(() => process.exit(0), 10 * 60 * 1000);
const hosts = path.join(root, 'server', 'data', 'fake-board-hosts.log');
// Proves the environment reached the board.
try { fs.mkdirSync(path.dirname(hosts), { recursive: true }); fs.writeFileSync(path.join(path.dirname(hosts), 'fake-board-env.txt'), String(process.env.FAKEBOARD_PROBE)); } catch {}
// The names scriptEnv strips must be absent; the dump is one name per line.
try { fs.writeFileSync(path.join(path.dirname(hosts), 'fake-board-envnames.txt'), Object.keys(process.env).join('\\n')); } catch {}
http.createServer((req, res) => {
  if (__whoami(req, res)) return;
  try { fs.mkdirSync(path.dirname(hosts), { recursive: true }); fs.appendFileSync(hosts, req.headers.host + ' ' + req.url + '\\n'); } catch {}
  if (req.url.startsWith('/api/upgrade')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"job":null}');
    return;
  }
  res.writeHead(404);
  res.end();
// fakeBoardSilent: the board starts but never answers on its port.
}).listen(cfg.fakeBoardSilent ? 0 : cfg.port, '127.0.0.1');
`;

export const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
export let fakeClaudeExe; // set by prepareSandboxes
export function buildFakeClaude() {
  const hash = createHash('sha1').update(FAKE_CLAUDE_CS).digest('hex').slice(0, 10);
  const dir = path.join(SANDBOX_ROOT, '_bin');
  const exe = path.join(dir, `fake-claude-${hash}.exe`);
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(dir, { recursive: true });
  // The upgrade-ps1-* files start together: each builds under its own name, and the
  // rename makes the shared one appear whole or not at all.
  const own = path.join(dir, `fake-claude-${hash}-${process.pid}.exe`);
  const cs = path.join(dir, `fake-claude-${hash}-${process.pid}.cs`);
  fs.writeFileSync(cs, FAKE_CLAUDE_CS);
  execFileSync(CSC, ['/nologo', '/target:exe', `/out:${own}`, cs], { stdio: 'pipe' });
  try {
    fs.renameSync(own, exe);
  } catch (e) {
    // Another file built it first and is already running it: that one is the same.
    if (!fs.existsSync(exe)) throw e;
  }
  return exe;
}

export function git(cwd, env, ...args) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export async function makeSandbox(name, { binary = [true], versions = null, pushHang = false, boardSilent = false } = {}) {
  fs.mkdirSync(SANDBOX_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(SANDBOX_ROOT, `${name}-`));
  const repo = path.join(dir, 'repo');
  const tools = path.join(dir, 'tools');
  const home = path.join(dir, 'home');
  const remote = path.join(dir, 'remote.git');
  for (const d of [repo, tools, home, path.join(repo, 'server', 'src'), path.join(repo, 'server', 'data'),
    path.join(repo, 'remote'), path.join(repo, 'web', 'node_modules')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const port = await freePort();
  const ctx = { dir, repo, tools, home, remote, port, children: [] };

  for (const f of ['upgrade.ps1', 'start.ps1', 'stop.ps1']) fs.copyFileSync(path.join(REPO, f), path.join(repo, f));
  writeJson(path.join(repo, 'config.json'), boardSilent ? { port, fakeBoardSilent: true } : { port });
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\nserver/data/\n.hfs-monitor.pid\n.hfs-monitor.upgrading\n.hfs-monitor.update-incomplete\n*.log\n');
  writeJson(path.join(repo, 'server', 'package.json'), { name: 'fake-server', version: '1.0.0', dependencies: { [SDK]: '^0.3.272' } });
  writeJson(path.join(repo, 'server', 'package-lock.json'), {
    name: 'fake-server', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: { '': { name: 'fake-server', version: '1.0.0', dependencies: { [SDK]: '^0.3.272' } }, [`node_modules/${SDK}`]: { version: '0.3.272' } },
  });
  fs.writeFileSync(path.join(repo, 'server', 'src', 'index.js'), FAKE_BOARD);
  fs.writeFileSync(path.join(repo, 'remote', 'bootstrap.sh'), BOOTSTRAP);
  const binDir = path.join(repo, 'server', 'node_modules', ...BIN_PKG.split('/'));
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(fakeClaudeExe, path.join(binDir, 'claude.exe'));
  fs.writeFileSync(path.join(binDir, 'claude.version'), '2.1.272');

  fs.writeFileSync(path.join(tools, 'npm.cmd'), '@echo off\r\nnode "%~dp0fake-npm.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n');
  fs.writeFileSync(path.join(tools, 'fake-npm.mjs'), FAKE_NPM);
  writeJson(path.join(tools, 'scenario.json'), { binary, versions, fakeClaude: fakeClaudeExe });
  fs.copyFileSync(fakeClaudeExe, path.join(tools, 'claude.exe'));
  fs.writeFileSync(path.join(tools, 'claude.version'), '2.1.272');

  const env = cleanEnv();
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path';
  const parts = (env[pathKey] ?? '').split(';').filter((p) => p && !/\\\.local\\bin\\?$/i.test(p));
  env[pathKey] = [tools, ...parts].join(';');
  env.USERPROFILE = home;
  env.HOME = home;
  // Per-user data folders of the child processes stay inside the sandbox, never in the repo.
  env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  env.APPDATA = path.join(home, 'AppData', 'Roaming');
  fs.mkdirSync(env.LOCALAPPDATA, { recursive: true });
  fs.mkdirSync(env.APPDATA, { recursive: true });
  ctx.env = env;

  git(repo, env, 'init', '-q', '-b', 'main');
  // The machine's setting (Git for Windows defaults to true) must not decide what these tests
  // compare byte for byte; the one test about CRLF turns it on itself.
  git(repo, env, 'config', 'core.autocrlf', 'false');
  git(repo, env, 'config', 'user.name', 'Sandbox');
  git(repo, env, 'config', 'user.email', 'sandbox@example.invalid');
  git(repo, env, 'config', 'commit.gpgsign', 'false');
  git(repo, env, 'add', '-A');
  git(repo, env, 'commit', '-q', '-m', 'init');
  git(dir, env, 'init', '-q', '--bare', remote);
  git(repo, env, 'remote', 'add', 'origin', remote);
  git(repo, env, 'push', '-q', '-u', 'origin', 'main');
  // Not one `sleep 60`: Git for Windows starts sleep through an intermediate process that
  // exits, so upgrade.ps1's tree kill never reaches it and it held the sandbox folder for a
  // minute. A one second sleep ends by itself right after its shell is killed.
  if (pushHang) fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\ni=0\nwhile [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done\n');
  return ctx;
}

export function spawnNode(ctx, args) {
  const child = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true });
  ctx.children.push(child);
  return child;
}

export async function cleanup(ctx) {
  for (const c of ctx.children) {
    try { c.kill(); } catch { /* already gone */ }
  }
  await stopStartedBoard(ctx.repo);
  // The watcher upgrade.ps1 leaves (start.ps1 -Watch) sleeps 3 s after the script ends,
  // with the sandbox as its folder: wait for it rather than leave the folder behind.
  await removeTreeReported('upgrade-ps1', ctx.dir, { tolerate: true, timeoutMs: 10_000 });
}

export function runPs(ctx, script, args = [], timeoutMs = 480_000) {
  return new Promise((resolve, reject) => {
    // A file, not a pipe. start.ps1 no longer lets the board inherit the caller's
    // handles (runPsPiped and its test prove that), but upgrade.ps1 still runs
    // start.ps1 with files and the old boards some tests spawn hold their own
    // handles; a file also keeps the whole output when the script is killed.
    const outFile = path.join(ctx.dir, `${script}-${Date.now().toString(36)}.out`);
    const fd = fs.openSync(outFile, 'w');
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ctx.repo, script), ...args],
      { cwd: ctx.repo, env: ctx.env, stdio: ['ignore', fd, fd], windowsHide: true });
    fs.closeSync(fd);
    const timer = setTimeout(() => {
      try { fs.writeFileSync(path.join(ctx.repo, STOP_FILE), ''); } catch { /* no sandbox left */ }
      killTree(child);
      reject(new Error(`${script} did not finish in ${timeoutMs} ms`));
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, output: fs.readFileSync(outFile, 'utf8') });
    });
  });
}

/**
 * Runs a script with PIPED stdout/stderr, as `npm run start | cat` or a node
 * `spawn` would. `exit` and `close` are timed separately: `close` (EOF on both
 * pipes) only arrives when nothing the script launched still holds them.
 * On timeout the board is told to end by its stop file BEFORE returning, or the
 * pipes would stay open.
 */
export function runPsPiped(ctx, script, args = [], { env = ctx.env, closeTimeoutMs = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ctx.repo, script), ...args],
      { cwd: ctx.repo, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    let exitCode = null;
    let exitMs = null;
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const timer = setTimeout(() => {
      try { fs.writeFileSync(path.join(ctx.repo, STOP_FILE), ''); } catch { /* no sandbox left */ }
      killTree(child);
      resolve({ closed: false, code: exitCode, exitMs, closeMs: null, output });
    }, closeTimeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => { exitCode = code; exitMs = Date.now() - t0; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ closed: true, code: exitCode ?? code, exitMs, closeMs: Date.now() - t0, output });
    });
  });
}

export const boardPid = (ctx) => Number.parseInt(fs.readFileSync(path.join(ctx.repo, '.hfs-monitor.pid'), 'utf8'), 10);

export function writeJob(ctx, boardPid, over = {}) {
  const at = new Date().toISOString();
  writeJson(path.join(ctx.repo, 'server', 'data', 'upgrade.json'), {
    id: JOB_ID, state: 'laptop',
    target: { sdk: '0.3.273', cli: '2.1.273' },
    previous: { sdk: '0.3.272', cli: '2.1.272', laptopCli: '2.1.272' },
    onlyLaptop: false, force: false, requestedAt: at, startedAt: at, endedAt: null,
    step: 'laptop_launch',
    steps: [
      { name: 'runner_check', state: 'ok', detail: 'runner-1', at },
      { name: 'laptop_launch', state: 'running', detail: '', at },
    ],
    failedStep: null, error: null, runners: {},
    laptop: { commit: null, pushed: null, pushError: null, rolledBack: false },
    scriptPid: null, boardPid, logTail: [], acknowledged: false,
    ...over,
  });
}

export const jobPath = (ctx) => path.join(ctx.repo, 'server', 'data', 'upgrade.json');
export const readJob = (ctx) => JSON.parse(fs.readFileSync(jobPath(ctx), 'utf8').replace(/^\uFEFF/, ''));
export const stepStates = (job) => Object.fromEntries(job.steps.map((s) => [s.name, s.state]));
export const npmInstalls = (ctx) => fs.readFileSync(path.join(ctx.tools, 'npm-calls.log'), 'utf8')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a[0] === 'install');
export const sdkBinVersion = (ctx) => fs.readFileSync(path.join(ctx.repo, 'server', 'node_modules', ...BIN_PKG.split('/'), 'claude.version'), 'utf8').trim();
export const readRepo = (ctx, rel) => fs.readFileSync(path.join(ctx.repo, rel));
export const stepDetail = (job, name) => job.steps.find((s) => s.name === name).detail;
/** Every `install` the PATH claude ran; the file only exists once it ran one. */
export const claudeInstalls = (ctx) => {
  const file = path.join(ctx.tools, 'claude.calls');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
};
export const pathCliVersion = (ctx) => fs.readFileSync(path.join(ctx.tools, 'claude.version'), 'utf8').trim();
/** The board being upgraded: listens on the port and exits on its own, or never (`exitAfterMs` 0). */
export async function startOldBoard(ctx, exitAfterMs) {
  const code = `require('http').createServer((q, s) => s.end('old')).listen(${ctx.port}, '127.0.0.1');`
    + (exitAfterMs ? `setTimeout(() => process.exit(0), ${exitAfterMs});` : '');
  const board = spawnNode(ctx, ['-e', code]);
  assert.ok(await waitFor(() => answers(ctx.port), 60_000), 'the old board listens');
  return board;
}

export async function runUpgrade(ctx, { exitAfterMs = 800, extra = [], job = {}, startWaitSec = 30 } = {}) {
  const board = await startOldBoard(ctx, exitAfterMs);
  fs.writeFileSync(path.join(ctx.repo, '.hfs-monitor.pid'), `${board.pid}\r\n`);
  writeJob(ctx, board.pid, job);
  const res = await runPs(ctx, 'upgrade.ps1', [
    '-BoardPid', String(board.pid), '-JobId', JOB_ID, '-Root', ctx.repo, '-Port', String(ctx.port),
    '-SweepPortFrom', '1', '-SweepPortTo', '0', '-PortFreeSec', '10', '-GuardWaitSec', '2', '-StartWaitSec', String(startWaitSec),
    ...extra,
  ]);
  return { res, board };
}

// Someone else lands a commit on origin/main while the upgrade runs.
export function pushToOrigin(ctx, name, edit) {
  const other = path.join(ctx.dir, name);
  git(ctx.dir, ctx.env, 'clone', '-q', '-b', 'main', ctx.remote, other);
  git(other, ctx.env, 'config', 'user.name', 'Other');
  git(other, ctx.env, 'config', 'user.email', 'other@example.invalid');
  git(other, ctx.env, 'config', 'commit.gpgsign', 'false');
  edit(other);
  git(other, ctx.env, 'add', '-A');
  git(other, ctx.env, 'commit', '-q', '-m', 'other work');
  git(other, ctx.env, 'push', '-q', 'origin', 'main');
}

/** A commit of the board's own: with it there is no fast-forward, only the push-time merge. */
export function commitLocally(ctx) {
  fs.writeFileSync(path.join(ctx.repo, 'local-only.txt'), 'local');
  git(ctx.repo, ctx.env, 'add', 'local-only.txt');
  git(ctx.repo, ctx.env, 'commit', '-q', '-m', 'local work');
}

export const originHead = (ctx) => git(ctx.dir, ctx.env, '--git-dir', ctx.remote, 'rev-parse', 'main');
export const headOf = (ctx) => git(ctx.repo, ctx.env, 'rev-parse', 'HEAD');
export const marker = (ctx) => path.join(ctx.repo, '.hfs-monitor.update-incomplete');

/** `before` of every upgrade-ps1-* file. */
export async function prepareSandboxes() {
  fs.mkdirSync(SANDBOX_ROOT, { recursive: true });
  // Folders an earlier run could not delete (a killed hook still held a handle).
  // One that is still locked, or that another file is deleting right now, must not
  // fail the hook, and with it the whole describe.
  for (const name of fs.readdirSync(SANDBOX_ROOT)) {
    const full = path.join(SANDBOX_ROOT, name);
    const stat = fs.statSync(full, { throwIfNoEntry: false });
    if (name === '_bin' || !stat?.isDirectory()) continue;
    if (Date.now() - stat.mtimeMs > 60 * 60_000) {
      await removeTreeReported('upgrade-ps1 sweep', full, { tolerate: true, timeoutMs: 1000 });
    }
  }
  fakeClaudeExe = buildFakeClaude();
}
