#!/usr/bin/env node
// The Linux side of «Actualizar» for the board itself: what upgrade.ps1 is on
// Windows, for a board that runs under a systemd user unit.
//
// The board starts this script in a transient unit (`systemd-run --user`), so
// stopping the board's own unit leaves it running. It follows origin/main and
// commits nothing: the Windows board makes the commit that pins the new SDK,
// and this one only takes it.
//
//   laptop_stop       systemctl --user stop <unit>, port free
//   laptop_guard      main, tracked tree clean, origin/main pins the target,
//                     a fast-forward, nobody else in node_modules
//   laptop_pull       git merge --ff-only origin/main
//   laptop_install    npm ci where a lockfile changed
//   laptop_verify     the SDK and its bundled claude are the target's
//   laptop_cli        skipped: the claude on the PATH is not the board's
//   laptop_build      npm run build in web/ when web/ changed
//   laptop_rollback   on a failure after the pull: git reset --keep, npm ci, build
//   laptop_start      systemctl --user start <unit>, /api/upgrade answers
//   runner_restart_sibling
//                     when HEAD moved: restart the runner unit that shares the
//                     checkout, if it hosts nothing (or --force-runner); busy,
//                     it is left pending in the job's `runnerRestart`
//
// A job with `kind: 'code'` takes whatever origin/main holds, with no target SDK
// to demand of it. Two other ways in:
//   --headless        the board unit is stopped: no stop/start, no handover, and
//                     the job is this script's own, `upgrade-headless.json`
//   --restart         «Reiniciar tablero» bringing the latest code: the board
//                     asks for it without a job; this script makes its own
//                     (`upgrade-restart.json`), stops and starts the board and
//                     leaves the runner to the board that comes up
//   --restart-runner  only the runner step (a pending or forced one): no job
//                     file, one JSON line on stdout
//
// The job file is shared with the board, as with upgrade.ps1: the script owns
// it from the moment the board is stopped until it writes `done` or `failed`;
// the lock (`<root>/.hfs-monitor.upgrading`) says the script is alive. The
// board that starts afterwards watches both and adopts the result.
//
// Builtins only (and modules that are builtins only too): this file runs
// while `server/node_modules` is being replaced.
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fetchRetry } from './src/gitfetch.js';
import { checkoutUse, checkoutUseProblems } from './src/procscan.js';
import { cutSummary, DEFAULT_RUNNER_UNITS, hostedReport, restartSibling } from './src/siblingrunner.js';

const JOB_ID_RE = /^u-[0-9a-z]+$/;
const UNIT_RE = /^[A-Za-z0-9@_.:-]+\.service$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const SDK_LOCK_KEY = 'node_modules/@anthropic-ai/claude-agent-sdk';
const MAX_LOG_TAIL = 40;

const { values: opts } = parseArgs({
  options: {
    job: { type: 'string' },
    unit: { type: 'string' },
    port: { type: 'string' },
    root: { type: 'string' },
    data: { type: 'string' },
    // The safety net systemd runs when this script's unit stops (ExecStopPost).
    'ensure-started': { type: 'boolean', default: false },
    // With it, for a board that was stopped on purpose: repair only.
    'no-start': { type: 'boolean', default: false },
    headless: { type: 'boolean', default: false },
    restart: { type: 'boolean', default: false },
    // Headless only, where no board wrote a job: its kind and, for 'sdk', the target.
    kind: { type: 'string', default: 'code' },
    sdk: { type: 'string' },
    cli: { type: 'string' },
    'restart-runner': { type: 'boolean', default: false },
    'force-runner': { type: 'boolean', default: false },
    'runner-unit': { type: 'string' },
    // Waits, in milliseconds; the tests shorten them.
    'board-save-ms': { type: 'string', default: '15000' },
    'port-free-ms': { type: 'string', default: '30000' },
    'guard-wait-ms': { type: 'string', default: '60000' },
    'start-wait-ms': { type: 'string', default: '180000' },
    'npm-timeout-ms': { type: 'string', default: '1200000' },
  },
});

function fatal(message) {
  process.stderr.write(`upgrade-local: ${message}\n`);
  process.exit(2);
}

/**
 * What an update that touched the checkout leaves until it ends well or is
 * fully rolled back. A script killed half way (the OOM killer, a reboot) leaves
 * it behind: half-installed modules or an old `web/dist` under new code.
 */
const markerFile = (root) => path.join(root, '.hfs-monitor.update-incomplete');
function readMarker(root) {
  try {
    const v = JSON.parse(readFileSync(markerFile(root), 'utf8'));
    return SHA_RE.test(String(v?.headBefore)) && Array.isArray(v.dirs)
      ? { ...v, dirs: v.dirs.filter((d) => d === 'server' || d === 'web') }
      : null;
  } catch {
    return null;
  }
}

/**
 * `--ensure-started --unit U --root R`: what the transient unit runs as its
 * ExecStopPost, however the script ended, so the board is never left stopped.
 * A no-op on a board already active (`systemctl start`), and nothing at all
 * while another live process holds the checkout's lock: that one is mid-update
 * and starts the board itself. With an unfinished update marked, the checkout
 * is put back (`repair`) before the board starts.
 */
const ENSURE = opts['ensure-started'];
let repairing = null;
if (ENSURE) {
  if (!UNIT_RE.test(String(opts.unit))) fatal(`invalid --unit: ${opts.unit}`);
  if (!opts.root || !path.isAbsolute(opts.root)) fatal(`invalid --root: ${opts.root}`);
  let holder = NaN;
  try { holder = Number(JSON.parse(readFileSync(path.join(opts.root, '.hfs-monitor.upgrading'), 'utf8')).pid); } catch { /* no lock */ }
  let alive = false;
  if (Number.isInteger(holder) && holder > 0 && holder !== process.pid) {
    try { process.kill(holder, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
  }
  if (alive) {
    process.stderr.write(`upgrade-local: pid ${holder} holds the lock; leaving ${opts.unit} to it\n`);
    process.exit(0);
  }
  repairing = readMarker(opts.root);
  if (!repairing) {
    if (opts['no-start']) process.exit(0);
    const r = spawnSync('systemctl', ['--user', 'start', opts.unit], { stdio: 'inherit', timeout: 120_000 });
    process.exit(r.status ?? 1);
  }
  // The rest of the run speaks of the job that was cut.
  Object.assign(opts, {
    job: repairing.jobId, data: repairing.dataDir, port: String(repairing.port ?? ''),
    headless: Boolean(repairing.headless || opts['no-start']), restart: Boolean(repairing.restart),
  });
  if (!repairing.port) delete opts.port;
}

if (opts['runner-unit'] !== undefined && !UNIT_RE.test(opts['runner-unit'])) fatal(`invalid --runner-unit: ${opts['runner-unit']}`);
const RUNNER_UNITS = opts['runner-unit'] ? [opts['runner-unit']] : DEFAULT_RUNNER_UNITS;
// `systemd-run --user` finds the manager through this.
process.env.XDG_RUNTIME_DIR ??= `/run/user/${process.getuid?.() ?? 0}`;

/** The PID of another live process holding the checkout's lock, or 0. */
function lockHolder(root) {
  let pid = 0;
  try { pid = Number(JSON.parse(readFileSync(path.join(root, '.hfs-monitor.upgrading'), 'utf8').replace(/^\uFEFF/, '')).pid); } catch { return 0; }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return 0;
  try { process.kill(pid, 0); return pid; } catch (e) { return e.code === 'EPERM' ? pid : 0; }
}

if (opts['restart-runner']) {
  if (!UNIT_RE.test(String(opts.unit))) fatal(`invalid --unit: ${opts.unit}`);
  if (!opts.root || !path.isAbsolute(opts.root)) fatal(`invalid --root: ${opts.root}`);
  const lock = path.join(opts.root, '.hfs-monitor.upgrading');
  let result;
  try {
    // `wx`: a live holder is never overwritten; a dead one's file is cleared first.
    if (!lockHolder(opts.root)) rmSync(lock, { force: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: 'wx' });
    try {
      result = await restartSibling({
        root: opts.root, boardUnit: opts.unit, units: RUNNER_UNITS, force: opts['force-runner'],
        hosted: (r, o) => hostedReport(r, { ...o, dataDir: opts.data ?? path.join(opts.root, 'server', 'data') }),
        dataDir: opts.data ?? path.join(opts.root, 'server', 'data'),
        run: (file, args) => sh(file, args, { cwd: opts.root, timeoutMs: 60_000, quiet: true }),
      });
    } finally {
      rmSync(lock, { force: true });
    }
  } catch (e) {
    result = e.code === 'EEXIST'
      ? { status: 'locked', unit: null, cut: null }
      : { status: 'error', unit: null, cut: null, error: e.message };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit({ scheduled: 0, absent: 0, locked: 3, busy: 4 }[result.status] ?? 1);
}

const HEADLESS = opts.headless;
const RESTART = opts.restart;
if (HEADLESS && RESTART && !ENSURE) fatal('--headless and --restart exclude each other');
const JOB_ID = opts.job;
const UNIT = opts.unit;
const PORT = Number(opts.port);
const ROOT = opts.root;
const DATA_DIR = opts.data;
if (!JOB_ID_RE.test(String(JOB_ID))) fatal(`invalid --job: ${JOB_ID}`);
if (!UNIT_RE.test(String(UNIT))) fatal(`invalid --unit: ${UNIT}`);
if (!(HEADLESS && opts.port === undefined) && (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535)) fatal(`invalid --port: ${opts.port}`);
if (HEADLESS && !['code', 'sdk'].includes(opts.kind)) fatal(`invalid --kind: ${opts.kind}`);
if (!ROOT || !path.isAbsolute(ROOT)) fatal(`invalid --root: ${ROOT}`);
if (!DATA_DIR || !path.isAbsolute(DATA_DIR)) fatal(`invalid --data: ${DATA_DIR}`);
const ms = (name) => {
  const n = Number(opts[name]);
  if (!Number.isFinite(n) || n < 0) fatal(`invalid --${name}: ${opts[name]}`);
  return n;
};
const BOARD_SAVE_MS = ms('board-save-ms');
const PORT_FREE_MS = ms('port-free-ms');
const GUARD_WAIT_MS = ms('guard-wait-ms');
const START_WAIT_MS = ms('start-wait-ms');
const NPM_TIMEOUT_MS = ms('npm-timeout-ms');

const jobFile = path.join(DATA_DIR, HEADLESS ? 'upgrade-headless.json' : RESTART ? 'upgrade-restart.json' : 'upgrade.json');
const logDir = path.join(DATA_DIR, 'upgrade');
const logFile = path.join(logDir, `${JOB_ID}.log`);
const pidFile = path.join(logDir, `${JOB_ID}.pid`);
const lockFile = path.join(ROOT, '.hfs-monitor.upgrading');
const serverDir = path.join(ROOT, 'server');
const webDir = path.join(ROOT, 'web');
const nativeDir = path.join(serverDir, 'node_modules', '@anthropic-ai', `claude-agent-sdk-linux-${process.arch}`);
const sdkBin = path.join(nativeDir, 'claude');
/** An earlier update cut half way: this one reinstalls and rebuilds what it left. */
const stale = ENSURE ? null : readMarker(ROOT);

// git must never wait for a password nobody will type.
process.env.GIT_TERMINAL_PROMPT = '0';

const sleep = (n) => new Promise((r) => { setTimeout(r, n); });
const nowIso = () => new Date().toISOString();
const short = (sha) => (sha ? String(sha).slice(0, 7) : '?');

// ---- log and job ------------------------------------------------------------

function log(text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const stamped = `${nowIso()} ${line.trimEnd()}`;
    try { appendFileSync(logFile, `${stamped}\n`, 'utf8'); } catch { /* the job still says what happened */ }
    process.stdout.write(`${stamped}\n`);
  }
}

function logTail() {
  try {
    return readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).slice(-MAX_LOG_TAIL);
  } catch {
    return [];
  }
}

function readJob() {
  if (!existsSync(jobFile)) return null;
  const text = readFileSync(jobFile, 'utf8').replace(/^﻿/, '');
  if (!text.trim()) return null;
  const parsed = JSON.parse(text);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

/** Temp file, fsync, rename: the board never parses half a file. */
function writeJob(value) {
  const tmp = `${jobFile}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, JSON.stringify(value, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, jobFile);
}

const state = {
  job: null,
  writable: false,
  steps: new Map(),
  current: null,
  failedStep: null,
  error: null,
  final: 'laptop',
  endedAt: null,
  laptop: { commit: null, pushed: null, pushError: null, rolledBack: false },
  headBefore: null,
  touched: false,
  rolledBack: false,
  installed: [],
  built: false,
  /** The SDK the result must have installed: the target's, or what origin/main pins (code job). */
  wantSdk: null,
  runnerRestart: null,
};

const isCode = () => state.job.kind === 'code';

/** Re-reads the job and writes back only what this script owns; steps merge by name. */
function saveJob() {
  let job = null;
  try { job = readJob(); } catch (e) { log(`upgrade.json unreadable, rewriting it: ${e.message}`); }
  if (!job) job = state.job;
  const merged = [];
  for (const s of Array.isArray(job.steps) ? job.steps : []) {
    if (!s || state.steps.has(String(s.name))) continue;
    // This script running is what proves the handover worked.
    if (s.name === 'laptop_launch' && s.state === 'running') s.state = 'ok';
    merged.push(s);
  }
  merged.push(...state.steps.values());
  Object.assign(job, {
    state: state.final,
    step: state.current,
    steps: merged,
    failedStep: state.failedStep,
    error: state.error,
    laptop: { ...(job.laptop ?? {}), ...state.laptop },
    scriptPid: process.pid,
    logTail: logTail(),
  });
  if (state.endedAt) job.endedAt = state.endedAt;
  if (state.runnerRestart) job.runnerRestart = state.runnerRestart;
  writeJob(job);
}

function setStep(name, stepState, detail = '') {
  const prev = state.steps.get(name);
  const entry = { name, state: stepState, detail, at: prev?.at ?? nowIso() };
  if (stepState !== 'running') entry.endedAt = nowIso();
  state.steps.set(name, entry);
  state.current = name;
  log(`[${name}] ${stepState}${detail ? `: ${detail}` : ''}`);
  // A failed write must never skip a rollback or the start that follows.
  if (state.writable) {
    try { saveJob(); } catch (e) { log(`upgrade.json write failed: ${e.message}`); }
  }
}

/** Written before each change to the checkout; see `markerFile`. */
function writeMarker(step) {
  const tmp = `${markerFile(ROOT)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({
    jobId: JOB_ID, dataDir: DATA_DIR, port: HEADLESS ? null : PORT, headless: HEADLESS, restart: RESTART, step,
    headBefore: state.headBefore, origin: state.origin ?? null,
    dirs: [...new Set([...(stale?.dirs ?? []), ...state.installed])],
  }));
  renameSync(tmp, markerFile(ROOT));
}
const clearMarker = () => rmSync(markerFile(ROOT), { force: true });

/** The first failure names the job's failedStep; later ones only add to error. */
function failStep(name, message) {
  if (!state.failedStep) {
    state.failedStep = name;
    state.error = message;
  } else if (!String(state.error).includes(message)) {
    state.error = `${state.error}; ${name}: ${message}`;
  }
  setStep(name, 'failed', message);
}

class StepFailed extends Error {}
const fail = (name, message) => { failStep(name, message); throw new StepFailed(message); };

// ---- commands ---------------------------------------------------------------

/**
 * Runs a command with a time limit, its output into the log unless `quiet`.
 * Never rejects: `{ code, stdout, stderr }`, `code` -1 when it could not run
 * and -2 when it timed out (its process group is killed).
 */
function sh(file, args, { cwd = ROOT, timeoutMs = 600_000, quiet = false } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(file, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      resolve({ code: -1, stdout, stderr: e.message });
      return;
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: `${stderr}${e.message}` }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!quiet) log([stdout, stderr].join('\n').split(/\r?\n/).slice(-30).join('\n'));
      resolve({ code: timedOut ? -2 : (code ?? -1), stdout, stderr });
    });
  });
}

const lastLine = (r) => String(r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-2).join(' | ');
const git = (args, o = {}) => sh('git', args, { quiet: true, ...o });
const systemctl = (args, o = {}) => sh('systemctl', ['--user', ...args], { timeoutMs: 120_000, ...o });

async function unitActive() {
  const r = await systemctl(['is-active', UNIT], { quiet: true, timeoutMs: 20_000 });
  return r.stdout.trim() === 'active';
}

function portInUse() {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: PORT });
    const done = (v) => { socket.destroy(); resolve(v); };
    socket.setTimeout(2000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function boardAnswers() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/upgrade`, { signal: AbortSignal.timeout(5000) });
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}

async function waitFor(check, totalMs, everyMs = 1000) {
  const deadline = Date.now() + totalMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(everyMs);
  }
}

function pinnedSdk(lockText) {
  try {
    const v = JSON.parse(lockText)?.packages?.[SDK_LOCK_KEY]?.version;
    return VERSION_RE.test(String(v)) ? v : null;
  } catch {
    return null;
  }
}

function installedSdk() {
  try {
    return JSON.parse(readFileSync(path.join(serverDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

/** null when the SDK's bundled claude exists and reports `wantCli` (any version when empty). */
async function sdkBinaryProblem(wantCli) {
  if (!existsSync(sdkBin)) return `claude is missing from ${path.basename(nativeDir)}`;
  const r = await sh(sdkBin, ['--version'], { quiet: true, timeoutMs: 20_000 });
  const v = r.code === 0 ? r.stdout.trim().split(/\s+/)[0] : null;
  if (!v || !VERSION_RE.test(v)) return 'claude --version gave no version';
  if (wantCli && v !== wantCli) return `claude is ${v}, expected ${wantCli}`;
  return null;
}

// ---- steps ------------------------------------------------------------------

/** Read-only: the job must be this one, handed over and waiting for us. */
function openJob() {
  let j = null;
  try { j = readJob(); } catch (e) { log(`upgrade.json unreadable: ${e.message}`); }
  if (!j) {
    log('upgrade.json is missing or empty');
    return false;
  }
  if (String(j.id) !== JOB_ID || j.state !== 'laptop') {
    log(`upgrade.json holds job '${j.id}' in state '${j.state}', not '${JOB_ID}' in 'laptop'`);
    return false;
  }
  if (j.mode !== 'follow') {
    log(`job ${JOB_ID} is in mode '${j.mode}', not 'follow'`);
    return false;
  }
  state.job = j;
  return true;
}

/**
 * The board's last write names this PID: wait for it, so ours come after.
 * Without it the handover is not this one — the board failed the launch, or
 * a later job took the file — and nothing is touched, the board included.
 */
async function boardHandedOver() {
  const ours = () => {
    try {
      const j = readJob();
      return j?.id === JOB_ID && j.state === 'laptop' && j.scriptPid === process.pid ? j : null;
    } catch {
      return null;
    }
  };
  await waitFor(() => Boolean(ours()), BOARD_SAVE_MS, 200);
  const j = ours();
  if (!j) {
    log(`upgrade.json does not name job ${JOB_ID} in 'laptop' with scriptPid ${process.pid}: not handed over to this script`);
    return false;
  }
  state.job = j;
  return true;
}

async function stepStop() {
  setStep('laptop_stop', 'running', UNIT);
  const r = await systemctl(['stop', UNIT]);
  // From here the board writes nothing: the file is ours.
  state.writable = true;
  if (r.code !== 0) fail('laptop_stop', `systemctl --user stop ${UNIT} exited ${r.code}: ${lastLine(r)}`);
  if (await unitActive()) fail('laptop_stop', `${UNIT} is still active after systemctl stop`);
  if (!(await waitFor(async () => !(await portInUse()), PORT_FREE_MS))) {
    fail('laptop_stop', `port ${PORT} is still in use after ${Math.round(PORT_FREE_MS / 1000)} s`);
  }
  setStep('laptop_stop', 'ok', `${UNIT} stopped, port ${PORT} free`);
}

async function stepGuard() {
  setStep('laptop_guard', 'running');
  const target = state.job.target ?? {};
  if (!isCode() && (!VERSION_RE.test(String(target.sdk)) || !VERSION_RE.test(String(target.cli)))) {
    fail('laptop_guard', `invalid target in upgrade.json (sdk '${target.sdk}', cli '${target.cli}')`);
  }
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch.stdout.trim() !== 'main') fail('laptop_guard', `the checkout is on '${branch.stdout.trim() || '?'}', not main`);
  const status = await git(['status', '--porcelain', '--untracked-files=no']);
  if (status.code !== 0) fail('laptop_guard', `git status exited ${status.code}`);
  if (status.stdout.trim()) {
    const files = status.stdout.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.slice(3).trim());
    fail('laptop_guard', `tracked files are modified: ${files.join(', ')}`);
  }
  const fetched = await fetchRetry(() => git(['fetch', '--quiet', 'origin', 'main'], { timeoutMs: 120_000 }));
  if (fetched.code !== 0) fail('laptop_guard', `git fetch origin main exited ${fetched.code}: ${lastLine(fetched)}`);
  const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  const origin = (await git(['rev-parse', '--verify', 'origin/main'])).stdout.trim();
  if (!SHA_RE.test(head) || !SHA_RE.test(origin)) fail('laptop_guard', 'could not read HEAD or origin/main');
  if ((await git(['merge-base', '--is-ancestor', head, origin])).code !== 0) {
    fail('laptop_guard', `HEAD ${short(head)} is not an ancestor of origin/main ${short(origin)}: no fast-forward`);
  }
  const pinned = pinnedSdk((await git(['show', `${origin}:server/package-lock.json`])).stdout);
  if (isCode() ? !pinned : pinned !== target.sdk) {
    fail('laptop_guard', `origin/main pins SDK ${pinned ?? '(unreadable)'}, not ${target.sdk}: update the Windows board first`);
  }
  let problems = [];
  const free = await waitFor(() => {
    problems = checkoutUseProblems(checkoutUse(ROOT));
    return problems.length === 0;
  }, GUARD_WAIT_MS, 2000);
  if (!free) fail('laptop_guard', `still in use after ${Math.round(GUARD_WAIT_MS / 1000)} s: ${problems.join('; ')}`);
  state.headBefore = head;
  state.origin = origin;
  state.wantSdk = pinned;
  setStep('laptop_guard', 'ok', `${short(head)} → ${short(origin)}, SDK ${pinned}, nobody else in the checkout`);
}

async function stepPull() {
  setStep('laptop_pull', 'running', `origin/main ${short(state.origin)}`);
  if (state.headBefore === state.origin) {
    setStep('laptop_pull', 'skipped', `already at ${short(state.origin)}`);
    return;
  }
  // From here a failure rolls back.
  state.touched = true;
  writeMarker('laptop_pull');
  const r = await git(['merge', '--ff-only', state.origin], { quiet: false });
  if (r.code !== 0) fail('laptop_pull', `git merge --ff-only exited ${r.code}: ${lastLine(r)}`);
  setStep('laptop_pull', 'ok', `${short(state.headBefore)} → ${short(state.origin)}`);
}

async function changed(paths) {
  if (state.headBefore === state.origin) return false;
  const r = await git(['diff', '--name-only', state.headBefore, state.origin, '--', ...paths]);
  return r.code !== 0 || Boolean(r.stdout.trim());
}

async function npmCi(dir) {
  return sh('npm', ['ci'], { cwd: dir, timeoutMs: NPM_TIMEOUT_MS });
}

/**
 * Looked at again right before each `npm ci`: the runner sharing the checkout
 * may have opened a session since the guard. Forward, that fails the step;
 * in a rollback it is only logged — leaving the board on a half-replaced
 * install would be worse than a session that sees its files change.
 */
function checkoutBusy() {
  const problems = checkoutUseProblems(checkoutUse(ROOT));
  return problems.length ? problems.join('; ') : null;
}

async function stepInstall() {
  setStep('laptop_install', 'running', `@anthropic-ai/claude-agent-sdk@${state.wantSdk}`);
  const dirs = [];
  // Also when the SDK on disk is not the target, whatever the lockfile did:
  // an install left behind by an earlier, cut attempt.
  if (await changed(['server/package-lock.json']) || !existsSync(path.join(serverDir, 'node_modules'))
    || installedSdk() !== state.wantSdk) dirs.push('server');
  if (await changed(['web/package-lock.json'])) dirs.push('web');
  for (const d of stale?.dirs ?? []) if (!dirs.includes(d)) dirs.push(d);
  if (!dirs.length) {
    setStep('laptop_install', 'skipped', 'no lockfile changed');
    return;
  }
  state.touched = true;
  for (const dir of dirs) {
    const busy = checkoutBusy();
    if (busy) fail('laptop_install', `before npm ci in ${dir}/: ${busy}`);
    state.installed.push(dir);
    writeMarker('laptop_install');
    const r = await npmCi(path.join(ROOT, dir));
    if (r.code === -2) fail('laptop_install', `npm ci in ${dir}/ timed out after ${Math.round(NPM_TIMEOUT_MS / 1000)} s`);
    if (r.code !== 0) fail('laptop_install', `npm ci in ${dir}/ exited ${r.code}: ${lastLine(r)}`);
  }
  const detail = `npm ci in ${dirs.map((d) => `${d}/`).join(', ')}`;
  // Another process started from server/ (the runner, on dev-worker1) keeps
  // the modules it loaded. Not this script's to restart: say so.
  const siblings = dirs.includes('server') ? checkoutUse(ROOT).siblings : [];
  if (siblings.length) {
    const who = siblings.map((p) => `pid ${p.pid} (${p.what})`).join(', ');
    setStep('laptop_install', 'warn', `${detail}; ${who} also runs from server/ and still has the previous modules loaded: if it is the runner of this checkout, its restart is handled once the board is back`);
    return;
  }
  setStep('laptop_install', 'ok', detail);
}

async function stepVerify() {
  const sdk = state.wantSdk;
  // A code job asks for no particular CLI: the one that comes with the pinned SDK.
  const cli = isCode() ? '' : state.job.target.cli;
  const label = cli ? `SDK ${sdk}, claude ${cli}` : `SDK ${sdk}`;
  setStep('laptop_verify', 'running', label);
  const have = installedSdk();
  if (have !== sdk) fail('laptop_verify', `the installed SDK is ${have ?? '(none)'}, expected ${sdk}`);
  const problem = await sdkBinaryProblem(cli);
  if (problem) fail('laptop_verify', problem);
  setStep('laptop_verify', 'ok', label);
}

async function stepBuild() {
  setStep('laptop_build', 'running', 'web/');
  const needed = Boolean(stale) || await changed(['web/']) || !existsSync(path.join(webDir, 'dist', 'index.html'));
  if (!needed) {
    setStep('laptop_build', 'skipped', 'web/ did not change');
    return;
  }
  state.touched = true;
  if (!existsSync(path.join(webDir, 'node_modules')) && !state.installed.includes('web')) {
    const busy = checkoutBusy();
    if (busy) fail('laptop_build', `before npm ci in web/: ${busy}`);
    state.installed.push('web');
    const ci = await npmCi(webDir);
    if (ci.code !== 0) fail('laptop_build', `npm ci in web/ exited ${ci.code}: ${lastLine(ci)}`);
  }
  state.built = true;
  writeMarker('laptop_build');
  const r = await sh('npm', ['run', 'build'], { cwd: webDir, timeoutMs: NPM_TIMEOUT_MS });
  if (r.code !== 0) fail('laptop_build', `npm run build exited ${r.code}: ${lastLine(r)}`);
  setStep('laptop_build', 'ok', 'web/dist rebuilt');
}

async function rollback() {
  // The code goes back: there is no newer one for a runner to move to. A
  // restart keeps its record: the board that comes up reads it to say that the
  // new code did not arrive.
  if (!RESTART) rmSync(path.join(DATA_DIR, 'restart-runner.json'), { force: true });
  if (!state.touched || state.rolledBack) return;
  state.rolledBack = true;
  setStep('laptop_rollback', 'running', `back to ${short(state.headBefore)}`);
  const problems = [];
  if (state.headBefore) {
    const r = await git(['reset', '--keep', state.headBefore], { quiet: false });
    if (r.code !== 0) problems.push(`git reset --keep exited ${r.code}: ${lastLine(r)}`);
  }
  for (const dir of state.installed) {
    const busy = checkoutBusy();
    if (busy) log(`rolling back npm ci in ${dir}/ although ${busy}`);
    const r = await npmCi(path.join(ROOT, dir));
    if (r.code !== 0) problems.push(`npm ci in ${dir}/ exited ${r.code}`);
  }
  // Back means the SDK the starting commit pins, not merely some SDK.
  const pinnedBefore = state.headBefore
    ? pinnedSdk((await git(['show', `${state.headBefore}:server/package-lock.json`])).stdout)
    : null;
  const have = installedSdk();
  if (!pinnedBefore) problems.push(`could not read the SDK ${short(state.headBefore)} pins`);
  else if (have !== pinnedBefore) problems.push(`the installed SDK is ${have ?? '(none)'}, ${short(state.headBefore)} pins ${pinnedBefore}`);
  if (state.built) {
    const r = await sh('npm', ['run', 'build'], { cwd: webDir, timeoutMs: NPM_TIMEOUT_MS });
    if (r.code !== 0) problems.push(`npm run build exited ${r.code}`);
  }
  const binary = await sdkBinaryProblem('');
  if (binary) problems.push(binary);
  state.laptop.rolledBack = true;
  if (problems.length) {
    state.error = `${state.error ?? ''}; rollback: ${problems.join('; ')}`.replace(/^; /, '');
    setStep('laptop_rollback', 'failed', problems.join('; '));
  } else {
    // An old `web/dist` left by an earlier cut update is not undone by this one.
    if (!stale || state.built) clearMarker();
    setStep('laptop_rollback', 'ok', `${short(state.headBefore)}, SDK ${installedSdk() ?? '?'}`);
  }
}

/** start (restart when it is somehow up) and wait for /api/upgrade. */
async function startBoard() {
  const r = await systemctl([(await unitActive()) ? 'restart' : 'start', UNIT]);
  if (r.code !== 0) log(`systemctl --user start ${UNIT} exited ${r.code}: ${lastLine(r)}`);
  return waitFor(boardAnswers, START_WAIT_MS, 1000);
}

async function stepStart() {
  setStep('laptop_start', 'running', `${UNIT}, port ${PORT}`);
  if (await startBoard()) {
    setStep('laptop_start', 'ok', `the board answers on port ${PORT}`);
    return;
  }
  let msg = `the board did not answer on port ${PORT} within ${Math.round(START_WAIT_MS / 1000)} s`;
  if (state.touched && !state.rolledBack) {
    await systemctl(['stop', UNIT]);
    await rollback();
    msg += (await startBoard()) ? '; it answered after the rollback' : ', not even after the rollback';
  }
  fail('laptop_start', msg);
}

/**
 * Last, with the board already back: the runner sharing the checkout still runs
 * the old code. Only when HEAD moved (or the job says the runner is stale).
 * Never fails the job: the board is updated either way.
 */
const pendingRunnerFile = path.join(DATA_DIR, 'restart-runner.json');

const runnerStale = () => state.job.runnerStale === true
  || Boolean(state.headBefore && state.origin && state.headBefore !== state.origin);

/**
 * Before the board starts: it reads this at boot, waits for this job to end and
 * then owns the runner restart that did not happen here.
 */
function handRunnerToBoard() {
  if (!runnerStale()) return;
  try {
    writeFileSync(pendingRunnerFile, JSON.stringify({ target: state.origin ?? state.headBefore }));
  } catch (e) { log(`could not record the pending runner restart: ${e.message}`); }
}

async function stepRunner() {
  if (!runnerStale()) return;
  if (lockHolder(ROOT)) return;
  let r;
  try {
    r = await restartSibling({
      root: ROOT, boardUnit: UNIT, units: RUNNER_UNITS, force: opts['force-runner'],
      hosted: (hostedBy, o) => hostedReport(hostedBy, { ...o, dataDir: DATA_DIR }),
      dataDir: DATA_DIR,
      run: (file, args) => sh(file, args, { timeoutMs: 60_000, quiet: true }),
    });
  } catch (e) {
    r = { status: 'error', unit: null, cut: null, error: e.message };
  }
  if (r.status === 'absent') {
    rmSync(pendingRunnerFile, { force: true });
    return;
  }
  // The record (`restart-runner.json`, written before the board came back)
  // stays until the board sees the runner on the new code: a restart that is
  // only scheduled can still find it busy and not happen. Meanwhile the board
  // gives the scheduled one some time before it acts.
  if (r.status === 'scheduled') {
    try {
      writeFileSync(pendingRunnerFile, JSON.stringify({ target: state.origin ?? state.headBefore, holdUntil: Date.now() + 30_000 }));
    } catch (e) { log(`could not record the scheduled runner restart: ${e.message}`); }
  }
  state.runnerRestart = { status: r.status === 'busy' ? 'pending' : r.status, unit: r.unit, cut: r.cut, at: nowIso() };
  if (r.status === 'scheduled') setStep('runner_restart_sibling', 'ok', `${r.unit} restarts in a few seconds`);
  else if (r.status === 'busy') setStep('runner_restart_sibling', 'warn', `${r.unit} left running the previous code; a restart would cut ${cutSummary(r.cut)}`);
  else setStep('runner_restart_sibling', 'warn', `could not restart ${r.unit ?? 'the runner'}: ${r.error}`);
}

/** Whoever started a headless run polls its job file: a refusal is written there too. */
function headlessRefused(error) {
  writeJob({ id: JOB_ID, state: 'failed', headless: true, failedStep: 'laptop_guard', error, steps: [], endedAt: nowIso() });
}

/** `--headless`: nothing to take over from a board; the job is made here. */
async function headlessJob() {
  if (await unitActive()) {
    log(`${UNIT} is active: --headless is for a stopped board`);
    headlessRefused(`${UNIT} is active: the headless update is for a stopped board`);
    return false;
  }
  state.job = {
    id: JOB_ID, state: 'laptop', mode: 'follow', kind: opts.kind, headless: true,
    target: { sdk: opts.sdk ?? null, cli: opts.cli ?? null }, startedAt: nowIso(), steps: [],
  };
  writeJob(state.job);
  state.writable = true;
  return true;
}

/**
 * The script of an update died with the checkout half changed: back to the
 * commit it started from, reinstalled and rebuilt, and only then the board.
 * The job says so; the update is offered again.
 */
async function repair() {
  let j = null;
  try { j = readJob(); } catch { /* unreadable: the log says what happened */ }
  const own = j?.id === JOB_ID;
  state.job = own ? j : { id: JOB_ID, kind: 'code', target: {}, steps: [] };
  state.writable = own;
  // A HEAD that is neither end of the cut update was moved by hand since: it
  // stays, and only the install and the build are redone on it.
  const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  state.headBefore = [repairing.headBefore, repairing.origin].includes(head) ? repairing.headBefore : head;
  state.origin = repairing.origin;
  state.installed = [...repairing.dirs];
  state.built = true;
  state.touched = true;
  if (!HEADLESS) await systemctl(['stop', UNIT]);
  failStep(repairing.step ?? 'laptop_install', 'the updater was killed in the middle of the update');
  await rollback();
  if (!HEADLESS && !opts['no-start'] && !(await startBoard())) failStep('laptop_start', `the board did not answer on port ${PORT}`);
  state.final = 'failed';
  state.endedAt = nowIso();
  state.current = null;
  if (own) saveJob();
}

// ---- main -------------------------------------------------------------------

let lockWritten = false;
let exitCode = 1;
let stopTried = false;
try {
  mkdirSync(logDir, { recursive: true });
  writeFileSync(pidFile, String(process.pid));
  log(`upgrade-local.mjs pid ${process.pid}, job ${JOB_ID}, unit ${UNIT}, root ${ROOT}, port ${PORT}`);
  // `wx`: two scripts started at once never both take it. A dead or unreadable
  // holder's file is removed and taken again.
  const mine = JSON.stringify({ pid: process.pid, startedAt: nowIso() });
  try {
    writeFileSync(lockFile, mine, { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let otherPid = lockHolder(ROOT);
    if (!otherPid) {
      rmSync(lockFile, { force: true });
      try {
        writeFileSync(lockFile, mine, { flag: 'wx' });
      } catch (again) {
        if (again.code !== 'EEXIST') throw again;
        otherPid = lockHolder(ROOT) || 'unknown';
      }
    }
    if (otherPid) {
      log(`another upgrade holds the lock (pid ${otherPid}); leaving everything to it`);
      exitCode = 3;
      if (HEADLESS) headlessRefused(`another update holds the checkout lock (pid ${otherPid})`);
      throw new StepFailed('locked');
    }
  }
  lockWritten = true;
  if (repairing) {
    await repair();
    throw new StepFailed('repaired');
  }
  if (RESTART) {
    // The board closed its sessions and asked for this; the job is made here.
    state.job = { id: JOB_ID, state: 'laptop', mode: 'follow', kind: 'code', target: {}, startedAt: nowIso(), steps: [] };
    writeJob(state.job);
  } else if (HEADLESS) {
    if (!(await headlessJob())) {
      exitCode = 1;
      throw new StepFailed('board active');
    }
  } else {
    if (!openJob()) {
      // Not ours to report on: the board was never stopped, so nothing to bring back.
      exitCode = 1;
      throw new StepFailed('not ours');
    }
    if (!(await boardHandedOver())) {
      exitCode = 1;
      throw new StepFailed('not handed over');
    }
  }
  stopTried = true;
  if (!HEADLESS) await stepStop();
  await stepGuard();
  await stepPull();
  await stepInstall();
  await stepVerify();
  setStep('laptop_cli', 'skipped', 'the board runs the claude bundled with the SDK; the one on the PATH is left alone');
  await stepBuild();
} catch (e) {
  if (!(e instanceof StepFailed)) {
    log(`unexpected error: ${e.stack ?? e.message}`);
    try { failStep(state.current ?? 'laptop_stop', `unexpected error: ${e.message}`); } catch { /* recorded in the log */ }
  }
}

if (state.job && stopTried) {
  // Whatever broke, the board comes back: on the previous version if this one failed.
  try {
    if (state.failedStep) await rollback();
  } catch (e) { log(`rollback failed: ${e.stack ?? e.message}`); }
  try {
    // Headless: the board was stopped before and stays so.
    if (!state.failedStep && !RESTART) handRunnerToBoard();
    if (!HEADLESS) await stepStart();
    if (!state.failedStep && !RESTART) await stepRunner();
  } catch (e) {
    if (!(e instanceof StepFailed)) {
      log(`start failed: ${e.stack ?? e.message}`);
      if (!state.failedStep) failStep('laptop_start', `unexpected error: ${e.message}`);
    }
  }
  // Order matters: the final job first, then the lock, then exit.
  // A job that did not end well took the checkout back: nothing to restart.
  if (state.failedStep && !RESTART) rmSync(pendingRunnerFile, { force: true });
  state.writable = true;
  state.final = state.failedStep ? 'failed' : 'done';
  if (state.final === 'done') clearMarker();
  state.endedAt = nowIso();
  state.current = null;
  log(`upgrade ${state.final}`);
  try { saveJob(); } catch (e) { log(`could not write upgrade.json: ${e.message}`); }
  if (state.final === 'done') exitCode = 0;
}
if (lockWritten) rmSync(lockFile, { force: true });
rmSync(pidFile, { force: true });
process.exit(exitCode);
