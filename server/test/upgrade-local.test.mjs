// upgrade-local.mjs, the Linux side of the board's own upgrade, run for real
// as its own process against a throwaway checkout: a bare origin and a clone
// that plays the board's. `systemctl` and `npm` on PATH are fakes. The fake
// `systemctl --user start` launches a tiny HTTP server that plays the board
// on the port the script health-checks, `stop` kills it, `is-active` looks for
// that very process. Nothing here reaches the real user manager, npm or a live board.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDir } from './teardown.mjs';
import { freePort } from './free-port.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'upgrade-local.mjs');
const WORK = tempDir('hfsmon-upgrade-local-');
const BIN = path.join(WORK, 'bin');
const FAKE = path.join(WORK, 'fake');
const UNIT = 'hfsmon-test-nope.service';
const OLD = { sdk: '0.3.100', cli: '2.1.100' };
const NEW = { sdk: '0.3.101', cli: '2.1.101' };
const LINUX = process.platform === 'linux';

const git = (args, cwd) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const write = (dir, name, text) => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), text);
};
const lockOf = (sdk) => `${JSON.stringify({ packages: { 'node_modules/@anthropic-ai/claude-agent-sdk': { version: sdk } } }, null, 2)}\n`;
const calls = () => (existsSync(path.join(FAKE, 'calls.log')) ? readFileSync(path.join(FAKE, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean) : []);

/** The fakes, as node scripts: no shell quirks, and `process.arch` is the script's own. */
function fakes() {
  mkdirSync(BIN, { recursive: true });
  mkdirSync(FAKE, { recursive: true });
  // Extensionless fakes are CommonJS whatever package.json sits above the temp dir.
  writeFileSync(path.join(BIN, 'package.json'), '{"type":"commonjs"}\n');
  const node = (name, body) => writeFileSync(path.join(BIN, name), `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  // The board: answers /api/upgrade with 200, or 500 while the checkout holds BROKEN.
  writeFileSync(path.join(FAKE, 'board.mjs'), `
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
const [port, root] = process.argv.slice(2);
createServer((req, res) => {
  res.statusCode = existsSync(root + '/BROKEN') ? 500 : 200;
  res.end('{}');
}).listen(Number(port), '127.0.0.1');
`);
  node('systemctl', `
const { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const FAKE = process.env.FAKE_DIR;
const args = process.argv.slice(2).filter((a) => a !== '--user');
appendFileSync(FAKE + '/calls.log', 'systemctl ' + args.join(' ') + '\\n');
const pidFile = FAKE + '/board.pid';
// When a process started, or null once it has ended (a zombie has too): after the name,
// the state is field 3 of its stat and the start field 22.
const startOf = (pid) => {
  try {
    const fields = readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ').pop().split(' ');
    return fields[0] === 'Z' ? null : fields[19];
  } catch { return null; }
};
// The board's pid while that pid is still the process started here, or 0.
const running = () => {
  if (!existsSync(pidFile)) return 0;
  const [pid, start] = readFileSync(pidFile, 'utf8').split(' ');
  return startOf(pid) === start ? Number(pid) : 0;
};
const startBoard = () => {
  const child = spawn(process.execPath, [FAKE + '/board.mjs', process.env.FAKE_PORT, process.env.FAKE_ROOT], { detached: true, stdio: 'ignore' });
  child.unref();
  writeFileSync(pidFile, child.pid + ' ' + startOf(child.pid));
};
const stopBoard = () => {
  const p = running();
  if (!p) return;
  // flaky-ok: just seen to be the process that was started, by its start time
  process.kill(p, 'SIGTERM');
  const until = Date.now() + 5000;
  while (running() && Date.now() < until) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
  rmSync(pidFile, { force: true });
};
switch (args[0]) {
  case 'is-active': { const p = running(); console.log(p ? 'active' : 'inactive'); process.exit(p ? 0 : 3); }
  case 'stop': if (existsSync(FAKE + '/stop-fails')) { console.error('Failed to stop'); process.exit(1); } stopBoard(); break;
  case 'start': if (!running()) startBoard(); break;
  case 'restart': stopBoard(); startBoard(); break;
  // The runner's MainPID, as the test declared it; unknown units have none.
  case 'show': { const f = FAKE + '/main-' + args[args.length - 1]; console.log(existsSync(f) ? readFileSync(f, 'utf8') : '0'); break; }
  default: process.exit(1);
}
`);
  // Only records: nothing is ever scheduled for real.
  node('systemd-run', `
const { appendFileSync } = require('node:fs');
appendFileSync(process.env.FAKE_DIR + '/calls.log', 'systemd-run ' + process.argv.slice(2).join(' ') + '\\n');
`);
  // npm ci: installs the SDK the lockfile in the cwd pins, with a bundled claude
  // that reports the paired CLI. npm run build: writes web/dist.
  node('npm', `
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const FAKE = process.env.FAKE_DIR;
const args = process.argv.slice(2);
appendFileSync(FAKE + '/calls.log', 'npm ' + args.join(' ') + ' @' + path.basename(process.cwd()) + '\\n');
if (args[0] === 'ci') {
  if (existsSync(FAKE + '/npm-ci-fail')) { console.error('npm ERR! fake'); process.exit(1); }
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  let sdk = lock.packages?.['node_modules/@anthropic-ai/claude-agent-sdk']?.version;
  if (!sdk) { mkdirSync('node_modules', { recursive: true }); process.exit(0); }
  // Wrong only for the new version (the rollback's install is right), or always.
  if (existsSync(FAKE + '/npm-wrong-version') && sdk === '0.3.101') sdk = '0.3.1';
  if (existsSync(FAKE + '/npm-always-wrong')) sdk = '0.3.1';
  const base = path.join('node_modules', '@anthropic-ai');
  mkdirSync(path.join(base, 'claude-agent-sdk'), { recursive: true });
  writeFileSync(path.join(base, 'claude-agent-sdk', 'package.json'), JSON.stringify({ version: sdk }));
  const native = path.join(base, 'claude-agent-sdk-linux-' + process.arch);
  mkdirSync(native, { recursive: true });
  writeFileSync(path.join(native, 'claude'), '#!/bin/sh\\necho "2.1.' + sdk.split('.')[2] + ' (Claude Code)"\\n', { mode: 0o755 });
} else if (args[0] === 'run' && args[1] === 'build') {
  if (existsSync(FAKE + '/build-fail')) { console.error('vite exploded'); process.exit(1); }
  mkdirSync('dist', { recursive: true });
  writeFileSync('dist/index.html', 'built');
}
`);
}

let port;
let n = 0;
const repos = {};

/**
 * A fresh origin and board checkout: the board at OLD, installed and built;
 * origin/main one commit ahead pinning NEW (and changing web/, and with
 * `extra` files). The fake board is running, and the job file says `laptop`.
 */
async function scenario({ extra = {}, job = {}, flags = [] } = {}) {
  n += 1;
  rmSync(path.join(FAKE, 'calls.log'), { force: true });
  for (const f of ['npm-ci-fail', 'npm-wrong-version', 'npm-always-wrong', 'build-fail', 'stop-fails']) rmSync(path.join(FAKE, f), { force: true });
  // The previous scenario's board, which serves another checkout.
  execFileSync(path.join(BIN, 'systemctl'), ['--user', 'stop', UNIT], { env: { ...process.env, FAKE_DIR: FAKE } });
  for (const f of flags) writeFileSync(path.join(FAKE, f), '');
  const dir = path.join(WORK, `s${n}`);
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  const board = path.join(dir, 'board');
  const data = path.join(dir, 'data');
  mkdirSync(origin, { recursive: true });
  mkdirSync(data, { recursive: true });
  git(['init', '--bare', '-b', 'main', '.'], origin);
  git(['clone', origin, seed], dir);
  for (const r of [seed]) {
    git(['config', 'user.email', 't@example.com'], r);
    git(['config', 'user.name', 'T'], r);
  }
  write(seed, 'server/package.json', '{}\n');
  write(seed, 'server/package-lock.json', lockOf(OLD.sdk));
  write(seed, 'web/package-lock.json', '{}\n');
  write(seed, 'web/src/main.js', 'v1\n');
  write(seed, '.gitignore', 'node_modules/\ndist/\n');
  git(['add', '.'], seed);
  git(['commit', '-m', 'seed'], seed);
  git(['push', '-u', 'origin', 'main'], seed);
  git(['clone', origin, board], dir);
  git(['config', 'user.email', 't@example.com'], board);
  git(['config', 'user.name', 'T'], board);
  // Installed and built, as a running board would be.
  const env = { ...process.env, PATH: `${BIN}:${process.env.PATH}`, FAKE_DIR: FAKE };
  execFileSync(path.join(BIN, 'npm'), ['ci'], { cwd: path.join(board, 'server'), env });
  execFileSync(path.join(BIN, 'npm'), ['ci'], { cwd: path.join(board, 'web'), env });
  execFileSync(path.join(BIN, 'npm'), ['run', 'build'], { cwd: path.join(board, 'web'), env });
  // origin/main moves on: the bump the Windows board would push.
  write(seed, 'server/package-lock.json', lockOf(NEW.sdk));
  write(seed, 'web/src/main.js', 'v2\n');
  for (const [name, text] of Object.entries(extra)) write(seed, name, text);
  git(['add', '.'], seed);
  git(['commit', '-m', 'bump'], seed);
  git(['push', 'origin', 'main'], seed);
  const before = git(['rev-parse', 'HEAD'], board);
  const id = `u-t${n}`;
  writeFileSync(path.join(data, 'upgrade.json'), JSON.stringify({
    id, state: 'laptop', mode: 'follow', target: NEW, previous: { ...OLD, laptopCli: null },
    step: 'laptop_launch', steps: [{ name: 'laptop_launch', state: 'running', detail: 'local', at: new Date().toISOString() }],
    failedStep: null, error: null, runners: {}, laptop: { commit: null, pushed: null, pushError: null, rolledBack: false },
    scriptPid: null, boardPid: 1, logTail: [], acknowledged: false, ...job,
  }));
  rmSync(path.join(FAKE, 'calls.log'), { force: true });
  const s = { dir, board, data, id, before, env: { ...env, FAKE_PORT: String(port), FAKE_ROOT: board } };
  // The board runs, as it does when the script starts.
  execFileSync(path.join(BIN, 'systemctl'), ['--user', 'start', UNIT], { env: s.env });
  rmSync(path.join(FAKE, 'calls.log'), { force: true });
  return s;
}

/**
 * Runs the script as the board would: once it has written its PID file, the
 * board's last save names that PID (`handOver: false` leaves that out).
 */
function runScript(s, extraArgs = [], { handOver = true } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      SCRIPT, '--job', s.id, '--unit', UNIT, '--port', String(port), '--root', s.board, '--data', s.data,
      '--board-save-ms', handOver ? '10000' : '300', '--port-free-ms', '5000', '--guard-wait-ms', '0', '--start-wait-ms', '15000', ...extraArgs,
    ], { env: s.env, stdio: ['ignore', 'pipe', 'pipe'] });
    if (handOver && s.data) {
      const file = path.join(s.data, 'upgrade.json');
      const pidFile = path.join(s.data, 'upgrade', `${s.id}.pid`);
      const timer = setInterval(() => {
        if (!existsSync(pidFile)) return;
        clearInterval(timer);
        try {
          const j = JSON.parse(readFileSync(file, 'utf8'));
          if (j.id === s.id && j.state === 'laptop') {
            // Renamed into place, as the board saves: the script reads the file at
            // this very moment, and a plain write lets it see the file empty.
            writeFileSync(`${file}.board.tmp`, JSON.stringify({ ...j, scriptPid: child.pid }));
            renameSync(`${file}.board.tmp`, file);
          }
        } catch { /* the script owns it already */ }
      }, 20);
      child.on('close', () => clearInterval(timer));
    }
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

const jobOf = (s) => JSON.parse(readFileSync(path.join(s.data, 'upgrade.json'), 'utf8'));
const stepStates = (job) => job.steps.map((x) => `${x.name}:${x.state}`);

before(async () => {
  if (!LINUX) return;
  fakes();
  port = await freePort();
});

after(() => {
  if (!LINUX) return;
  // The fake board of the last scenario, even one told to refuse a stop.
  rmSync(path.join(FAKE, 'stop-fails'), { force: true });
  try { execFileSync(path.join(BIN, 'systemctl'), ['--user', 'stop', UNIT], { env: { ...process.env, FAKE_DIR: FAKE } }); } catch { /* gone */ }
});

const linuxOnly = { skip: LINUX ? false : 'solo Linux' };

test('happy path: stop, guard, fast-forward, npm ci, verify, build, start; nothing committed', linuxOnly, async () => {
  const s = await scenario();
  const r = await runScript(s);
  assert.equal(r.code, 0, r.out);
  const job = jobOf(s);
  assert.equal(job.state, 'done');
  assert.equal(job.failedStep, null);
  assert.deepEqual(stepStates(job), [
    'laptop_launch:ok', 'laptop_stop:ok', 'laptop_guard:ok', 'laptop_pull:ok', 'laptop_install:ok',
    'laptop_verify:ok', 'laptop_cli:skipped', 'laptop_build:ok', 'laptop_start:ok',
  ]);
  assert.equal(job.scriptPid > 0, true);
  assert.equal(job.step, null);
  assert.ok(job.endedAt);
  assert.deepEqual(job.laptop, { commit: null, pushed: null, pushError: null, rolledBack: false }, 'no commit, no push');
  assert.equal(git(['rev-parse', 'HEAD'], s.board), git(['rev-parse', 'origin/main'], s.board));
  assert.equal(git(['rev-list', '--count', 'origin/main..HEAD'], s.board), '0');
  const c = calls();
  assert.equal(c[0], `systemctl stop ${UNIT}`, 'the board is stopped first');
  assert.ok(c.includes('npm ci @server'), c.join('\n'));
  assert.ok(!c.includes('npm ci @web'), 'the web lockfile did not change');
  assert.ok(c.includes('npm run build @web'));
  assert.ok(c.some((l) => l === `systemctl start ${UNIT}`));
  assert.equal(existsSync(path.join(s.board, '.hfs-monitor.upgrading')), false, 'the lock is gone');
  assert.equal(existsSync(path.join(s.data, 'upgrade', `${s.id}.pid`)), false);
  assert.ok(job.logTail.length > 0);
});

test('a job that is not ours changes nothing, not even the board', linuxOnly, async () => {
  const s = await scenario({ job: { state: 'failed' } });
  const r = await runScript(s);
  assert.equal(r.code, 1);
  assert.deepEqual(calls(), [], 'no systemctl, no npm');
  assert.equal(jobOf(s).state, 'failed');
  assert.equal(git(['rev-parse', 'HEAD'], s.board), s.before);
  assert.equal(existsSync(path.join(s.board, '.hfs-monitor.upgrading')), false);
});

test('a job of the Windows flow is not ours either', linuxOnly, async () => {
  const s = await scenario({ job: { mode: 'windows' } });
  const r = await runScript(s);
  assert.equal(r.code, 1);
  assert.deepEqual(calls(), []);
  assert.equal(jobOf(s).state, 'laptop');
});

test('a live lock held by another script: exit 3, nothing touched', linuxOnly, async () => {
  const s = await scenario();
  writeFileSync(path.join(s.board, '.hfs-monitor.upgrading'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  const r = await runScript(s);
  assert.equal(r.code, 3);
  assert.deepEqual(calls(), []);
  assert.equal(jobOf(s).state, 'laptop');
  assert.ok(existsSync(path.join(s.board, '.hfs-monitor.upgrading')), 'the other script keeps its lock');
});

test('guard: a modified tracked file fails before the pull, and the board comes back as it was', linuxOnly, async () => {
  const s = await scenario();
  write(s.board, 'web/src/main.js', 'local edit\n');
  const r = await runScript(s);
  assert.equal(r.code, 1);
  const job = jobOf(s);
  assert.equal(job.state, 'failed');
  assert.equal(job.failedStep, 'laptop_guard');
  assert.match(job.error, /tracked files are modified: web\/src\/main\.js/);
  assert.deepEqual(stepStates(job), ['laptop_launch:ok', 'laptop_stop:ok', 'laptop_guard:failed', 'laptop_start:ok']);
  assert.equal(git(['rev-parse', 'HEAD'], s.board), s.before, 'no pull');
  assert.ok(!calls().some((l) => l.startsWith('npm')), 'no npm');
  assert.equal(job.laptop.rolledBack, false);
});

test('guard: origin/main that does not pin the target fails, nothing touched', linuxOnly, async () => {
  const s = await scenario({ job: { target: { sdk: '0.3.555', cli: '2.1.555' } } });
  const r = await runScript(s);
  assert.equal(r.code, 1);
  const job = jobOf(s);
  assert.equal(job.failedStep, 'laptop_guard');
  assert.match(job.error, /origin\/main pins SDK 0\.3\.101, not 0\.3\.555/);
  assert.equal(git(['rev-parse', 'HEAD'], s.board), s.before);
});

test('verify: the wrong SDK installed rolls back to the previous commit and install', linuxOnly, async () => {
  const s = await scenario({ flags: ['npm-wrong-version'] });
  const r = await runScript(s);
  assert.equal(r.code, 1);
  const job = jobOf(s);
  assert.equal(job.state, 'failed');
  assert.equal(job.failedStep, 'laptop_verify');
  assert.match(job.error, /the installed SDK is 0\.3\.1, expected 0\.3\.101/);
  assert.equal(job.laptop.rolledBack, true);
  assert.equal(git(['rev-parse', 'HEAD'], s.board), s.before, 'git reset --keep to where it started');
  const states = stepStates(job);
  assert.ok(states.includes('laptop_start:ok'));
  assert.equal(states.includes('laptop_rollback:ok'), true, states.join(', '));
  assert.match(job.steps.find((x) => x.name === 'laptop_rollback').detail, /SDK 0\.3\.100/);
  assert.equal(calls().filter((l) => l === 'npm ci @server').length, 2, 'once forward, once back');
});

test('start: a board that does not answer on the new code is rolled back and started again', linuxOnly, async () => {
  const s = await scenario({ extra: { BROKEN: 'yes\n' } });
  const r = await runScript(s);
  assert.equal(r.code, 1);
  const job = jobOf(s);
  assert.equal(job.failedStep, 'laptop_start');
  assert.match(job.error, /did not answer .*; it answered after the rollback/);
  assert.equal(job.laptop.rolledBack, true);
  assert.equal(git(['rev-parse', 'HEAD'], s.board), s.before);
  assert.equal(existsSync(path.join(s.board, 'BROKEN')), false);
  // Steps keep the place they were first recorded in: start began before the rollback.
  assert.deepEqual(stepStates(job).slice(-2), ['laptop_start:failed', 'laptop_rollback:ok']);
});

test('stop: a unit that will not stop fails the job, and the board is restarted, not left frozen', linuxOnly, async () => {
  const s = await scenario({ flags: ['stop-fails'] });
  const r = await runScript(s);
  assert.equal(r.code, 1);
  const job = jobOf(s);
  assert.equal(job.failedStep, 'laptop_stop');
  assert.equal(git(['rev-parse', 'HEAD'], s.board), s.before);
  assert.ok(calls().includes(`systemctl restart ${UNIT}`), calls().join('\n'));
  assert.equal(stepStates(job).at(-1), 'laptop_start:ok');
});

test('bad arguments are refused before anything is read', linuxOnly, async () => {
  const s = { id: 'u-x;rm', board: WORK, data: WORK, env: process.env };
  const r = await runScript(s);
  assert.equal(r.code, 2);
  assert.match(r.out, /invalid --job/);
});

test('rollback: an install that does not come back to the SDK the old commit pins is not ok', linuxOnly, async () => {
  const s = await scenario({ flags: ['npm-always-wrong'] });
  const r = await runScript(s);
  assert.equal(r.code, 1);
  const job = jobOf(s);
  assert.equal(job.failedStep, 'laptop_verify');
  const rollback = job.steps.find((x) => x.name === 'laptop_rollback');
  assert.equal(rollback.state, 'failed');
  assert.match(rollback.detail, /the installed SDK is 0\.3\.1, \w+ pins 0\.3\.100/);
  assert.match(job.error, /rollback: /);
});

test('a handover the board never confirmed (no scriptPid of ours): nothing touched, the board included', linuxOnly, async () => {
  const s = await scenario();
  const r = await runScript(s, [], { handOver: false });
  assert.equal(r.code, 1);
  assert.deepEqual(calls(), [], 'no stop, no npm');
  assert.equal(jobOf(s).state, 'laptop', 'the file is the board\'s to settle');
  assert.equal(existsSync(path.join(s.board, '.hfs-monitor.upgrading')), false);
});

test('install: an SDK on disk that is not the target is installed even with the lockfile already there', linuxOnly, async () => {
  const s = await scenario();
  // The checkout already at origin/main (an earlier attempt pulled), the install still the old one.
  git(['fetch', '-q', 'origin'], s.board);
  git(['merge', '-q', '--ff-only', 'origin/main'], s.board);
  const r = await runScript(s);
  assert.equal(r.code, 0, r.out);
  const job = jobOf(s);
  assert.equal(job.steps.find((x) => x.name === 'laptop_pull').state, 'skipped');
  assert.equal(job.steps.find((x) => x.name === 'laptop_install').state, 'ok');
  assert.ok(calls().includes('npm ci @server'));
});

/** Resolves when `child` prints for the first time. */
const spoke = (child) => new Promise((resolve, reject) => {
  child.stdout.once('data', resolve);
  child.once('exit', () => reject(new Error('it ended before it said anything')));
});

test('install: another process started from server/ is warned about, not restarted', linuxOnly, async () => {
  const s = await scenario();
  // Plays the runner: started from server/, idle (no claude below it).
  const runner = spawn(process.execPath, ['-e', "console.log('up'); setInterval(() => {}, 1000)"], { cwd: path.join(s.board, 'server'), stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await spoke(runner);
    const r = await runScript(s);
    assert.equal(r.code, 0, r.out);
    const install = jobOf(s).steps.find((x) => x.name === 'laptop_install');
    assert.equal(install.state, 'warn');
    assert.match(install.detail, new RegExp(`pid ${runner.pid} .*the runner of this checkout, its restart is handled once the board is back`));
    assert.equal(jobOf(s).state, 'done');
  } finally {
    runner.kill();
  }
});

test('--ensure-started starts a stopped board, and leaves it to a live lock holder', linuxOnly, async () => {
  const s = await scenario();
  execFileSync(path.join(BIN, 'systemctl'), ['--user', 'stop', UNIT], { env: s.env });
  const ensure = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, '--ensure-started', '--unit', UNIT, '--root', s.board], { env: s.env, stdio: 'ignore' });
    child.on('close', resolve);
  });
  writeFileSync(path.join(s.board, '.hfs-monitor.upgrading'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  rmSync(path.join(FAKE, 'calls.log'), { force: true });
  assert.equal(await ensure(), 0);
  assert.deepEqual(calls(), [], 'a live holder starts the board itself');
  rmSync(path.join(s.board, '.hfs-monitor.upgrading'));
  assert.equal(await ensure(), 0);
  assert.deepEqual(calls(), [`systemctl start ${UNIT}`]);
  rmSync(path.join(FAKE, 'calls.log'), { force: true });
  assert.equal(await ensure(), 0, 'again, with the board up: a no-op start');
  assert.deepEqual(calls(), [`systemctl start ${UNIT}`]);
});

// ---- code jobs, the sibling runner, headless ---------------------------------

const RUNNER_UNIT = 'hfsmon-test-runner-nope.service';
const scheduled = () => calls().filter((l) => l.startsWith('systemd-run '));

/**
 * Plays the runner: started from the checkout's server/, its MainPID declared to
 * the fake systemctl, with one child process when `busy`.
 */
async function withRunner(s, { busy = false }, fn) {
  const code = `${busy
    ? "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: require('node:os').tmpdir(), stdio: 'ignore' });"
    : ''} console.log('up'); setInterval(() => {}, 1000)`;
  const runner = spawn(process.execPath, ['-e', code], { cwd: path.join(s.board, 'server'), stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  writeFileSync(path.join(FAKE, `main-${RUNNER_UNIT}`), String(runner.pid));
  try {
    await spoke(runner);
    await fn(runner);
  } finally {
    // flaky-ok: a group of ours, whose processes only end here
    try { process.kill(-runner.pid, 'SIGKILL'); } catch { /* gone */ }
    rmSync(path.join(FAKE, `main-${RUNNER_UNIT}`), { force: true });
  }
}
const RUNNER_ARGS = ['--runner-unit', RUNNER_UNIT];

test('code job: origin/main is taken with no target SDK, and an unchanged lockfile installs nothing', linuxOnly, async () => {
  const s = await scenario({ job: { kind: 'code', target: {} } });
  // The same SDK on both sides: undo the scenario's bump on the board's side.
  git(['fetch', '-q', 'origin'], s.board);
  git(['merge', '-q', '--ff-only', 'origin/main'], s.board);
  execFileSync(path.join(BIN, 'npm'), ['ci'], { cwd: path.join(s.board, 'server'), env: s.env });
  write(path.join(s.dir, 'seed'), 'web/src/main.js', 'v3\n');
  git(['commit', '-am', 'code only'], path.join(s.dir, 'seed'));
  git(['push', '-q', 'origin', 'main'], path.join(s.dir, 'seed'));
  rmSync(path.join(FAKE, 'calls.log'), { force: true });
  const r = await runScript(s);
  assert.equal(r.code, 0, r.out);
  const job = jobOf(s);
  assert.equal(job.state, 'done');
  assert.equal(git(['rev-parse', 'HEAD'], s.board), git(['rev-parse', 'origin/main'], s.board));
  assert.ok(!calls().some((l) => l.startsWith('npm ci')), calls().join('\n'));
  assert.ok(calls().includes('npm run build @web'));
  assert.ok(!stepStates(job).some((x) => x.startsWith('runner_')), 'no runner here');
});

test('code job: a bumped lockfile is installed, and a failed build rolls back to the previous HEAD', linuxOnly, async () => {
  const s = await scenario({ job: { kind: 'code', target: {} } });
  writeFileSync(path.join(FAKE, 'build-fail'), '');
  const r = await runScript(s, RUNNER_ARGS);
  assert.equal(r.code, 1);
  const job = jobOf(s);
  assert.equal(job.failedStep, 'laptop_build');
  assert.equal(git(['rev-parse', 'HEAD'], s.board), s.before);
  assert.equal(calls().filter((l) => l === 'npm ci @server').length, 2);
  assert.deepEqual(scheduled(), [], 'a rolled back job restarts no runner');
});

test('runner: idle and HEAD moved, its restart is scheduled after the board is back', linuxOnly, async () => {
  const s = await scenario();
  await withRunner(s, {}, async () => {
    const r = await runScript(s, RUNNER_ARGS);
    assert.equal(r.code, 0, r.out);
    const job = jobOf(s);
    assert.equal(stepStates(job).at(-1), 'runner_restart_sibling:ok');
    assert.equal(job.runnerRestart.status, 'scheduled');
    assert.equal(scheduled().length, 1);
    assert.match(scheduled()[0], new RegExp(`--timer-property=AccuracySec=1s --on-active=3s .*restart-if-idle\\.mjs --unit ${RUNNER_UNIT} --data ${s.data}$`));
    // Scheduled is not restarted: the record stays for the board to check.
    const pending = JSON.parse(readFileSync(path.join(s.data, 'restart-runner.json'), 'utf8'));
    assert.equal(pending.target, git(['rev-parse', 'HEAD'], s.board));
    assert.ok(pending.holdUntil > Date.now());
    assert.ok(calls().indexOf(`systemctl start ${UNIT}`) < calls().indexOf(scheduled()[0]));
  });
});

test('runner: busy, it is left pending with what would be cut; --force-runner restarts it', linuxOnly, async () => {
  const s = await scenario();
  await withRunner(s, { busy: true }, async () => {
    const r = await runScript(s, RUNNER_ARGS);
    assert.equal(r.code, 0, r.out);
    const job = jobOf(s);
    assert.equal(job.state, 'done');
    assert.equal(job.runnerRestart.status, 'pending');
    // Left for the board's own list and «Force now».
    assert.equal(JSON.parse(readFileSync(path.join(s.data, 'restart-runner.json'), 'utf8')).target, git(['rev-parse', 'HEAD'], s.board));
    assert.equal(job.runnerRestart.cut.length, 1);
    assert.equal(stepStates(job).at(-1), 'runner_restart_sibling:warn');
    assert.deepEqual(scheduled(), []);

    const only = async (extra) => {
      const child = spawn(process.execPath, [SCRIPT, '--restart-runner', '--unit', UNIT, '--root', s.board, ...RUNNER_ARGS, ...extra], { env: s.env, stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      const code = await new Promise((res) => child.on('close', res));
      return { code, ...JSON.parse(out) };
    };
    const busy = await only([]);
    assert.equal(busy.code, 4);
    assert.equal(busy.status, 'busy');
    assert.deepEqual(scheduled(), []);
    writeFileSync(path.join(s.board, '.hfs-monitor.upgrading'), JSON.stringify({ pid: process.pid }));
    assert.equal((await only(['--force-runner'])).status, 'locked');
    assert.deepEqual(scheduled(), [], 'never under a held lock');
    rmSync(path.join(s.board, '.hfs-monitor.upgrading'));
    const forced = await only(['--force-runner']);
    assert.equal(forced.code, 0);
    assert.equal(forced.status, 'scheduled');
    assert.equal(forced.cut.length, 1);
    assert.equal(scheduled().length, 1);
    assert.equal(existsSync(path.join(s.board, '.hfs-monitor.upgrading')), false);
  });
});

test('headless: a stopped board is updated without stop or start, in its own job file', linuxOnly, async () => {
  const s = await scenario();
  const before = readFileSync(path.join(s.data, 'upgrade.json'), 'utf8');
  const args = ['--headless', '--kind', 'code', ...RUNNER_ARGS];
  const refused = await runScript(s, args, { handOver: false });
  assert.equal(refused.code, 1, 'refused while the board is active');
  assert.equal(git(['rev-parse', 'HEAD'], s.board), s.before);
  execFileSync(path.join(BIN, 'systemctl'), ['--user', 'stop', UNIT], { env: s.env });
  rmSync(path.join(FAKE, 'calls.log'), { force: true });
  const r = await runScript(s, args, { handOver: false });
  assert.equal(r.code, 0, r.out);
  const job = JSON.parse(readFileSync(path.join(s.data, 'upgrade-headless.json'), 'utf8'));
  assert.equal(job.state, 'done');
  assert.ok(!calls().some((l) => /^systemctl (start|stop|restart) /.test(l)), calls().join('\n'));
  assert.equal(git(['rev-parse', 'HEAD'], s.board), git(['rev-parse', 'origin/main'], s.board));
  assert.equal(readFileSync(path.join(s.data, 'upgrade.json'), 'utf8'), before);
});

test('headless: a refusal is written to its job file, so whoever polls it stops', linuxOnly, async () => {
  const s = await scenario();
  writeFileSync(path.join(s.board, '.hfs-monitor.upgrading'), JSON.stringify({ pid: process.pid }));
  const child = spawn(process.execPath, [SCRIPT, '--headless', '--kind', 'code', '--job', 'u-held', '--unit', UNIT, '--root', s.board, '--data', s.data], { env: s.env, stdio: 'ignore' });
  assert.equal(await new Promise((res) => child.on('close', res)), 3);
  const job = JSON.parse(readFileSync(path.join(s.data, 'upgrade-headless.json'), 'utf8'));
  assert.equal(job.state, 'failed');
  assert.match(job.error, /lock/);
  rmSync(path.join(s.board, '.hfs-monitor.upgrading'));
});

const marker = (s) => path.join(s.board, '.hfs-monitor.update-incomplete');
const ensure = (s, extra = []) => new Promise((resolve) => {
  const child = spawn(process.execPath, [SCRIPT, '--ensure-started', '--unit', UNIT, '--root', s.board, ...extra], { env: s.env, stdio: 'ignore' });
  child.on('close', resolve);
});

/** The checkout as a script killed in the middle of `step` leaves it. */
function cutAt(s, step, extra = {}) {
  git(['fetch', '-q', 'origin'], s.board);
  git(['merge', '-q', '--ff-only', 'origin/main'], s.board);
  rmSync(path.join(s.board, 'server', 'node_modules'), { recursive: true, force: true });
  writeFileSync(path.join(s.board, 'web', 'dist', 'index.html'), 'stale');
  writeFileSync(marker(s), JSON.stringify({
    jobId: s.id, dataDir: s.data, port, headless: false, restart: false, step,
    headBefore: s.before, origin: git(['rev-parse', 'HEAD'], s.board), dirs: ['server'], ...extra,
  }));
  execFileSync(path.join(BIN, 'systemctl'), ['--user', 'stop', UNIT], { env: s.env });
  rmSync(path.join(FAKE, 'calls.log'), { force: true });
}

test('killed during npm ci: ExecStopPost goes back, reinstalls and rebuilds before the board starts', linuxOnly, async () => {
  const s = await scenario();
  cutAt(s, 'laptop_install');
  assert.equal(await ensure(s), 1);
  assert.equal(git(['rev-parse', 'HEAD'], s.board), s.before);
  assert.equal(readFileSync(path.join(s.board, 'web', 'dist', 'index.html'), 'utf8'), 'built');
  const log = calls();
  assert.ok(log.indexOf('npm run build @web') < log.indexOf(`systemctl start ${UNIT}`), log.join('\n'));
  assert.ok(log.includes('npm ci @server'));
  const job = jobOf(s);
  assert.equal(job.state, 'failed');
  assert.equal(job.failedStep, 'laptop_install');
  assert.match(job.error, /killed/);
  assert.equal(existsSync(marker(s)), false);
  assert.equal(existsSync(path.join(s.board, '.hfs-monitor.upgrading')), false);
});

test('killed and the reinstall fails too: the mark stays, and the next update reinstalls and rebuilds', linuxOnly, async () => {
  const s = await scenario();
  cutAt(s, 'laptop_install');
  writeFileSync(path.join(FAKE, 'npm-ci-fail'), '');
  assert.equal(await ensure(s), 1);
  assert.ok(existsSync(marker(s)));
  assert.match(jobOf(s).error, /rollback: /);
  rmSync(path.join(FAKE, 'npm-ci-fail'));
  writeFileSync(path.join(s.data, 'upgrade.json'), JSON.stringify({
    id: s.id, state: 'laptop', mode: 'follow', kind: 'code', target: {}, steps: [], scriptPid: null,
  }));
  rmSync(path.join(FAKE, 'calls.log'), { force: true });
  const r = await runScript(s);
  assert.equal(r.code, 0, r.out);
  assert.ok(calls().includes('npm ci @server') && calls().includes('npm run build @web'), calls().join('\n'));
  assert.equal(existsSync(marker(s)), false);
});

test('a HEAD moved by hand after a cut update is not reset', linuxOnly, async () => {
  const s = await scenario();
  cutAt(s, 'laptop_build', { origin: s.before, headBefore: s.before });
  const head = git(['rev-parse', 'HEAD'], s.board);
  assert.equal(await ensure(s), 1);
  assert.equal(git(['rev-parse', 'HEAD'], s.board), head);
});

test('restart mode that fails keeps restart-runner.json, so the board can say so', linuxOnly, async () => {
  const s = await scenario();
  writeFileSync(path.join(s.data, 'restart-runner.json'), JSON.stringify({ target: 'a'.repeat(40) }));
  writeFileSync(path.join(FAKE, 'build-fail'), '');
  const child = spawn(process.execPath, [SCRIPT, '--restart', '--job', s.id, '--unit', UNIT, '--port', String(port), '--root', s.board, '--data', s.data,
    '--guard-wait-ms', '0', '--start-wait-ms', '8000'], { env: s.env, stdio: 'ignore' });
  assert.equal(await new Promise((r) => child.on('close', r)), 1);
  assert.ok(existsSync(path.join(s.data, 'restart-runner.json')));
  assert.ok(JSON.parse(readFileSync(path.join(s.data, 'upgrade-restart.json'), 'utf8')).error);
});
