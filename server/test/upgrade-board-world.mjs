// The world of the `upgrade-board-*.test.mjs` files: upgrading the SDK, the CLI
// and the runner from the board. Real git (a bare origin, the board's clone and
// the box's clone), a runner served in the test's own process, and fake `claude`,
// `systemd-run`, `systemctl` and `npm` on PATH run by a real `sh`. The registry,
// the laptop's tools, the PowerShell handover and `process.exit` go through
// `upgradeHooks`: nothing here reaches npm, spawns upgrade.ps1 or ends the process.
//
// Importing it registers the `before` and `after` hooks. Each test file is a
// process of its own, so each one gets its own repos, runner and ports.
import './isolate.mjs';
import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { tempDir } from './teardown.mjs';

export const ROOT = tempDir('hfsmon-upgrade-');
export const dataDir = path.join(ROOT, 'data');
mkdirSync(dataDir, { recursive: true });
process.env.HFSMON_DATA_DIR = dataDir;
process.env.HFSMON_NO_AUTOSTART = '1';
delete process.env.HFSMON_UPGRADE_FORCE;

export const fwd = (p) => p.replace(/\\/g, '/');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const git = (args, cwd) => execFileSync(
  'git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' },
);
export const write = (dir, name, data) => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), data);
};
export const head = (repo) => git(['rev-parse', 'HEAD'], repo).trim();
export const commitIn = (repo, files, message) => {
  for (const [name, text] of Object.entries(files)) write(repo, name, text);
  git(['add', '--', ...Object.keys(files)], repo);
  git(['commit', '-m', message], repo);
  return head(repo);
};

// --- a POSIX shell with coreutils, and the fakes -----------------------------
const FAKE_BIN = path.join(ROOT, 'bin');
export const FAKE_DIR = fwd(path.join(ROOT, 'fake'));
export const FAKE_HOME = fwd(path.join(ROOT, 'box-home'));
mkdirSync(FAKE_BIN, { recursive: true });
mkdirSync(FAKE_DIR, { recursive: true });
mkdirSync(FAKE_HOME, { recursive: true });
process.env.FAKE_DIR = FAKE_DIR;

const script = (name, body) => writeFileSync(path.join(FAKE_BIN, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
script('claude', [
  'case "$1" in',
  '  install)',
  '    if [ -f "$FAKE_DIR/claude-fail" ]; then echo "install exploded"; exit 3; fi',
  '    if [ -f "$FAKE_DIR/holdinstall" ]; then i=0; while [ ! -f "$FAKE_DIR/release" ] && [ $i -lt 1800 ]; do sleep 0.1; i=$((i+1)); done; fi',
  '    echo "$2" > "$FAKE_DIR/claude-version"; echo "installed $2"; exit 0 ;;',
  '  --version) echo "$(cat "$FAKE_DIR/claude-version") (Claude Code)" ;;',
  'esac',
].join('\n'));
script('systemd-run', [
  'echo "systemd-run $*" >> "$FAKE_DIR/calls.log"',
  'if [ -f "$FAKE_DIR/nobus" ]; then echo "Failed to connect to bus" >&2; exit 1; fi',
  'delay=""',
  'while [ $# -gt 0 ]; do',
  '  case "$1" in',
  '    --on-active=*) delay=1; shift ;;',
  '    --*) shift ;;',
  '    *) break ;;',
  '  esac',
  'done',
  'if [ -n "$delay" ]; then : > "$FAKE_DIR/restart-pending"; ( sleep 1; "$@"; rm -f "$FAKE_DIR/restart-pending" ) > /dev/null 2>&1 & exit 0; fi',
  '"$@" > /dev/null 2>&1 &',
  'exit 0',
].join('\n'));
script('systemctl', [
  'echo "systemctl $*" >> "$FAKE_DIR/calls.log"',
  // The unit that exists on the fake box: `unit-name` (default hfsmon-runner),
  // with or without the .service suffix; any other name is not-found.
  'want="$(cat "$FAKE_DIR/unit-name" 2>/dev/null || echo hfsmon-runner)"',
  'asked=""; skip=""; for a in "$@"; do if [ -n "$skip" ]; then skip=""; continue; fi; case "$a" in -p) skip=1 ;; -*|show|restart) ;; *) asked="${a%.service}" ;; esac; done',
  'case "$*" in',
  '  *restart*) if [ "$asked" = "$want" ]; then : > "$FAKE_DIR/restart-requested"; else echo "Unit $asked.service not found." >&2; exit 5; fi ;;',
  '  *WorkingDirectory*) cat "$FAKE_DIR/workdir" 2>/dev/null ;;',
  '  *MainPID*) if [ "$asked" != "$want" ]; then echo LoadState=not-found; else printf "LoadState=loaded\\nActiveState=active\\nMainPID=%s\\n" "$(cat "$FAKE_DIR/unit-mainpid" 2>/dev/null || cat "$FAKE_DIR/box-pid" 2>/dev/null)"; fi ;;',
  'esac',
  'exit 0',
].join('\n'));
script('npm', 'echo "npm $*" >> "$FAKE_DIR/calls.log"');
// The checkout step asks `gh` about push access: never the real one.
script('gh', 'exit 1');

function findShellDir() {
  if (spawnSync('sh', ['-c', 'timeout 1 true'], { stdio: 'ignore' }).status === 0) return null;
  const exec = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout?.trim();
  if (!exec) return undefined;
  // <Git>/mingw64/libexec/git-core → <Git>/usr/bin
  const dir = path.join(exec, '..', '..', '..', 'usr', 'bin');
  return existsSync(path.join(dir, process.platform === 'win32' ? 'sh.exe' : 'sh')) ? dir : undefined;
}
const shellDir = findShellDir();
export const SHELL_SKIP = shellDir === undefined && 'no hay sh con coreutils en esta máquina';
process.env.PATH = [FAKE_BIN, ...(shellDir ? [shellDir] : []), process.env.PATH].join(path.delimiter);

export const calls = () => (existsSync(path.join(FAKE_DIR, 'calls.log')) ? readFileSync(path.join(FAKE_DIR, 'calls.log'), 'utf8') : '');
export const fakeClaude = (v) => writeFileSync(path.join(FAKE_DIR, 'claude-version'), `${v}\n`);
export const flag = (name, on) => {
  const file = path.join(FAKE_DIR, name);
  if (on) writeFileSync(file, '');
  else rmSync(file, { force: true });
};

// --- modules -------------------------------------------------------------------
export let config;
let store;
export let settings;
export let machines;
let registerRunnerClient;
let RunnerMachine;
let createRunner;
export let pipeline;
export let upgrade;
export let claude;

export let CURRENT;
export let LATEST;
export let WANTED;
export let CLI_LATEST;
export const registryState = { latest: null, notInstallable: false, gate: null };
export const tools = { missing: new Set() };
export const spawnCalls = [];
export const exits = [];
export const pathCliCalls = [];
/** What the fake `claude install` of the laptop answers; a test changes `result`. */
export const pathCli = { result: { ok: true, timedOut: false, detail: '' } };

const TOKEN = 'secreto-de-prueba';
export const repos = {};
export const box = { runningCommit: null, down: false, pid: 1000, legacy: false, unit: undefined };

export const RESTART_MARKER = () => path.join(FAKE_DIR, 'restart-requested');

/**
 * The fake box idle: up, with no restart requested or still delayed by the
 * fake `systemd-run --on-active`. A test that reads the runner starts here, so
 * what an earlier test left in flight cannot land in the middle of it.
 */
export async function settleBox() {
  await waitFor(() => !box.down && !existsSync(RESTART_MARKER()) && !pendingRestarts(), 'el runner falso queda quieto', 180_000);
}
/** A delayed restart the fake systemd-run launched and has not fired yet. */
const pendingRestarts = () => existsSync(path.join(FAKE_DIR, 'restart-pending'));

/** Waits for an outcome, with room for a machine running the whole suite at once. */
export async function waitFor(condition, what, timeoutMs = 60_000) {
  const limit = Date.now() + timeoutMs;
  while (Date.now() < limit) {
    if (await condition()) return;
    await sleep(50);
  }
  assert.fail(`no llegó a pasar: ${what}`);
}
let runner = null;
let runnerPort = 0;
let restartWatch = null;
let appServer;
let appPort;

async function startRunner() {
  runner = createRunner({
    token: TOKEN, repoPath: repos.box, worktreeRoot: path.join(ROOT, 'box-wt'),
    attachmentsDir: path.join(ROOT, 'attachments'), monitorDir: repos.box,
  });
  const addr = await runner.listen(runnerPort, '127.0.0.1');
  runnerPort = addr.port;
}

export function useMachines({ boxUrl } = {}) {
  config.machines = {
    local: { kind: 'local', repoPath: path.join(ROOT, 'hfs'), worktreeRoot: path.join(ROOT, 'hfs-wt') },
    box: {
      kind: 'runner', url: boxUrl ?? `http://127.0.0.1:${runnerPort}`, token: TOKEN,
      repoPath: repos.box, worktreeRoot: path.join(ROOT, 'box-wt'),
    },
  };
  // The laptop's own `claude --version` is not what is being tested.
  machines().local.info = async () => ({ platform: process.platform, claude: WANTED, home: ROOT });
}

let savedMachines;
before(async () => {
  ({ config } = await import('../src/config.js'));
  ({ store } = await import('../src/store.js'));
  ({ settings } = await import('../src/settings.js'));
  ({ machines, registerRunnerClient } = await import('../src/machine.js'));
  ({ RunnerMachine } = await import('../src/runner-client.js'));
  ({ createRunner } = await import('../src/runner/app.js'));
  pipeline = await import('../src/pipeline.js');
  upgrade = await import('../src/upgrade.js');
  claude = await import('../src/claude.js');

  CURRENT = claude.sdkVersion();
  const patch = Number(/^0\.3\.(\d+)$/.exec(CURRENT)[1]);
  LATEST = `0.3.${patch + 1}`;
  CLI_LATEST = `2.1.${patch + 1}`;
  WANTED = claude.expectedClaudeVersion();
  registryState.latest = LATEST;
  fakeClaude(WANTED);

  // origin, the board's checkout and the box's checkout, all at the seed.
  const configure = (repo) => {
    git(['config', 'user.email', 'test@example.com'], repo);
    git(['config', 'user.name', 'Test'], repo);
    git(['config', 'commit.gpgsign', 'false'], repo);
    git(['config', 'core.autocrlf', 'false'], repo);
  };
  repos.origin = path.join(ROOT, 'origin.git');
  mkdirSync(repos.origin);
  git(['init', '--bare', '-b', 'main', '.'], repos.origin);
  const seed = path.join(ROOT, 'seed');
  git(['clone', repos.origin, seed], ROOT);
  configure(seed);
  commitIn(seed, {
    'README.md': '# hfs-monitor\n',
    'server/runner.js': '// runner\n',
    'server/src/machine.js': '// machine v0\n',
    'server/src/exec.js': '// exec v0\n',
    'server/package.json': '{}\n',
    'server/package-lock.json': '{"v":0}\n',
    'remote/bootstrap.sh': 'CLAUDE_VERSION_WANTED="${CLAUDE_VERSION_WANTED:-2.1.1}"\n',
  }, 'seed');
  git(['push', '-u', 'origin', 'main'], seed);
  for (const name of ['board', 'box']) {
    repos[name] = path.join(ROOT, name);
    git(['clone', repos.origin, repos[name]], ROOT);
    configure(repos[name]);
  }
  repos.c0 = head(repos.box);

  await startRunner();
  // A runner client that sees this box as a POSIX box would: `claude` is the
  // fake's version and home is a scratch directory, not this user's.
  // `commit` and `diskCommit` are the box's as U3 defines them — the HEAD the
  // process started with, and the HEAD on disk now — but read here, without
  // the runner's 5 s git timeout: a loaded machine running the whole suite
  // must not turn a slow `git rev-parse` into a restart that never shows up.
  class FakeBox extends RunnerMachine {
    async info() {
      if (box.down) throw new Error(`${this.name}: se está reiniciando`);
      const info = await super.info();
      const out = {
        ...info,
        claude: readFileSync(path.join(FAKE_DIR, 'claude-version'), 'utf8').trim(),
        home: FAKE_HOME,
        pid: box.pid,
        commit: box.runningCommit,
        diskCommit: head(repos.box),
      };
      // A runner from before U3 (2ed2c6c): no commit, no diskCommit, no monitorDir.
      writeFileSync(path.join(FAKE_DIR, 'box-pid'), String(box.pid));
      // Never the unit this test process itself runs under (a suite run from a runner).
      delete out.unit;
      if (box.unit !== undefined) out.unit = box.unit;
      // A local board sharing the box's checkout, when a test says so.
      delete out.board;
      if (box.board) out.board = box.board;
      if (box.legacy) {
        delete out.commit;
        delete out.diskCommit;
        delete out.monitorDir;
      }
      return out;
    }
  }
  box.runningCommit = head(repos.box);
  savedMachines = config.machines;
  registerRunnerClient((name, spec) => new FakeBox(name, spec));
  useMachines();

  // `systemctl --user restart hfsmon-runner`, as the box would do it: the
  // runner is down for a moment and comes back running what is on disk. The
  // HTTP server itself is not closed: the board polls `/info` over keep-alive
  // sockets, and `server.close()` waits for those — on a loaded machine it
  // never finished, and the "restart" never came.
  restartWatch = setInterval(() => {
    const marker = RESTART_MARKER();
    if (box.down || !existsSync(marker)) return;
    rmSync(marker, { force: true });
    // `norestart` swallows one restart, the forward one; the rollback's comes.
    const skip = path.join(FAKE_DIR, 'norestart');
    if (existsSync(skip)) {
      rmSync(skip, { force: true });
      return;
    }
    box.down = true;
    setTimeout(() => {
      try {
        box.runningCommit = head(repos.box);
      } catch { /* git briefly unreachable: the process still comes back */ }
      box.pid += 1;
      box.down = false;
    }, 300);
  }, 100);

  Object.assign(upgrade.upgradeHooks, {
    root: repos.board,
    sdkVersion: () => CURRENT,
    laptopVersions: async () => ({ sdk: CURRENT, cli: WANTED, laptopCli: WANTED }),
    resolveTool: async (name) => !tools.missing.has(name),
    spawnScript: async (opts) => { spawnCalls.push(opts); return 4242; },
    // The Windows handover, whatever machine runs the tests: the Linux one has its own file.
    platform: () => 'win32',
    exit: (code) => { exits.push(code); },
    // The real one runs `claude install` over the person's own CLI.
    installPathCli: async (cli, have) => { pathCliCalls.push({ cli, have }); return pathCli.result; },
    fetchRegistry: async (url) => {
      if (registryState.gate) await registryState.gate;
      const p = url.replace('https://registry.npmjs.org/', '');
      if (p === '@anthropic-ai/claude-agent-sdk/latest') return { status: 200, body: { version: registryState.latest } };
      let m = /^@anthropic-ai\/claude-agent-sdk\/(0\.3\.(\d+))$/.exec(p);
      if (m) return { status: 200, body: { version: m[1], claudeCodeVersion: `2.1.${m[2]}` } };
      m = /^@anthropic-ai\/claude-agent-sdk-win32-x64\/0\.3\.\d+$/.exec(p);
      if (m) return { status: registryState.notInstallable ? 404 : 200, body: {} };
      if (/^@anthropic-ai\/claude-code\/2\.1\.\d+$/.test(p)) return { status: 200, body: {} };
      return { status: 404, body: null };
    },
  });
  // Short polls, long ceilings: the tests wait for outcomes, and a loaded
  // machine only makes them slower, never red.
  Object.assign(upgrade.upgradeHooks.timing, {
    infoTimeoutMs: 30_000, donePollMs: 100, doneTimeoutMs: 180_000, restartPollMs: 150,
    restartTimeoutMs: 180_000, exitDelayMs: 10, laptopWatchMs: 100, staleGraceMs: 1500, missingLooks: 5,
  });

  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  app.use(upgrade.upgradeGuard);
  app.use(upgrade.upgradeRouter());
  app.post('/api/projects/:project/tasks/:issue/retry', (_req, res) => res.json({ ok: true }));
  // The Stop routes, at the paths index.js serves them on.
  for (const route of [
    '/api/projects/:project/tasks/:issue/chat/stop',
    '/api/projects/:project/tasks/:issue/chats/:chatId/plan/stop',
    '/api/projects/:project/tasks/:issue/chats/:chatId/background/:itemId/stop',
    '/api/projects/:project/tasks/:issue/stack/stop',
    '/api/projects/:project/project-chats/:machine/chat/stop',
    '/api/projects/:project/project-chats/:machine/chats/:chatId/plan/stop',
    '/api/projects/:project/project-chats/:machine/chats/:chatId/background/:itemId/stop',
    // Not Stops: they must stay guarded (the guard answers before routing).
    '/api/projects/:project/project-chats/:machine/chats',
    '/api/projects/:project/project-chats/:machine/attachments',
    '/api/projects/:project/project-chats/:machine/model',
    '/api/projects/:project/project-chats/:machine/chats/:chatId/rename',
  ]) app.post(route, (_req, res) => res.json({ ok: true }));
  app.post('/api/settings', (_req, res) => res.json({ ok: true }));
  appServer = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  appPort = appServer.address().port;
});

after(async () => {
  clearInterval(restartWatch);
  if (savedMachines !== undefined) config.machines = savedMachines; else delete config.machines;
  registerRunnerClient((name) => { throw new Error(`machines.${name}: el cliente del runner no está cargado`); });
  await new Promise((r) => appServer.close(r));
  await runner?.close();
  store.flush();
});

export async function call(method, route, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${appPort}${route}`, {
    method, headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** No job at all, as on a board that never upgraded. */
export async function noJob() {
  await upgrade.upgradeRun();
  rmSync(upgrade.jobFile(), { force: true });
  await upgrade.resumeOnBoot();
  assert.equal(upgrade.getUpgradeJob(), null);
}

export let n = 500;
const created = [];
export function newTask(over = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  Object.assign(task, over);
  created.push(task.issue);
  return task;
}
export function dropTasks() {
  for (const issue of created.splice(0)) delete store.tasks[store.keyFor(issue, 'hfs')];
}
/** A chat mid-turn somewhere: a waiting job stays waiting. */
export const holdBoard = () => { newTask().chats[0].busy = true; };

export async function jobWith(state, over = {}) {
  const base = {
    id: `u-${state}${n}`, state, target: { sdk: LATEST, cli: CLI_LATEST }, previous: { sdk: CURRENT, cli: WANTED, laptopCli: WANTED },
    onlyLaptop: false, force: false, requestedAt: new Date().toISOString(), startedAt: null, endedAt: null,
    step: null, steps: [], failedStep: null, error: null, runners: {},
    laptop: { commit: null, pushed: null, pushError: null, rolledBack: false },
    scriptPid: null, boardPid: null, logTail: [], acknowledged: false,
  };
  n += 1;
  const value = { ...base, ...over };
  writeFileSync(upgrade.jobFile(), JSON.stringify(value));
  return upgrade.resumeOnBoot();
}

/**
 * What upgrade.ps1 leaves behind, and the board that comes back picking it up:
 * the runners are that board's work (`finishing`).
 */
export async function scriptDone(over = {}) {
  await upgrade.upgradeRun();
  const job = JSON.parse(readFileSync(upgrade.jobFile(), 'utf8'));
  assert.equal(job.state, 'laptop', job.error);
  writeFileSync(upgrade.jobFile(), JSON.stringify({ ...job, state: 'done', step: null, endedAt: new Date().toISOString(), ...over }));
  await upgrade.resumeOnBoot();
  await upgrade.upgradeRun();
  return upgrade.getUpgradeJob();
}
