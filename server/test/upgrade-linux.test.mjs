// The board's own upgrade on Linux (`selfUpdate().mode` `follow`), board side:
// what it refuses before a job exists, the checks it repeats before closing a
// single session, the handover to `upgrade-local.mjs`, and the watch that
// adopts the script's result. Real git (a bare origin and the board's clone);
// the platform, the unit, systemd, /proc and the spawn of the transient unit go
// through `upgradeHooks`. Nothing here reaches systemd, npm or a live board.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync, writeFileSync, readFileSync, rmSync,
} from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempDir } from './teardown.mjs';

const ROOT = tempDir('hfsmon-upgrade-linux-');
const dataDir = path.join(ROOT, 'data');
mkdirSync(dataDir, { recursive: true });
process.env.HFSMON_DATA_DIR = dataDir;
process.env.HFSMON_NO_AUTOSTART = '1';
delete process.env.HFSMON_UPGRADE_FORCE;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (args, cwd) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const write = (dir, name, text) => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), text);
};
const lockOf = (sdk) => `${JSON.stringify({ packages: { 'node_modules/@anthropic-ai/claude-agent-sdk': { version: sdk } } }, null, 2)}\n`;

let upgrade;
let config;
let savedMachines;
let CURRENT;
let LATEST;
let CLI_LATEST;
const repos = {};
const env = {
  platform: 'linux', unit: 'hfsmon-test-nope.service', systemd: true,
  use: () => ({ modules: [], sessions: [] }),
  spawn: null, alive: new Set(),
};
const spawns = [];
const exits = [];

function pushToOrigin(files, message) {
  for (const [name, text] of Object.entries(files)) write(repos.seed, name, text);
  git(['add', '.'], repos.seed);
  git(['commit', '-m', message], repos.seed);
  git(['push', 'origin', 'main'], repos.seed);
}

before(async () => {
  ({ config } = await import('../src/config.js'));
  upgrade = await import('../src/upgrade.js');
  const claude = await import('../src/claude.js');
  const { machines } = await import('../src/machine.js');
  CURRENT = claude.sdkVersion();
  const patch = Number(/^0\.3\.(\d+)$/.exec(CURRENT)[1]);
  LATEST = `0.3.${patch + 1}`;
  CLI_LATEST = `2.1.${patch + 1}`;

  repos.origin = path.join(ROOT, 'origin.git');
  repos.seed = path.join(ROOT, 'seed');
  repos.board = path.join(ROOT, 'board');
  mkdirSync(repos.origin);
  git(['init', '--bare', '-b', 'main', '.'], repos.origin);
  git(['clone', repos.origin, repos.seed], ROOT);
  for (const r of [repos.seed]) {
    git(['config', 'user.email', 't@example.com'], r);
    git(['config', 'user.name', 'T'], r);
  }
  pushToOrigin({
    'README.md': '# board\n',
    'server/package.json': '{}\n',
    'server/package-lock.json': lockOf(CURRENT),
    'server/upgrade-local.mjs': '// the script\n',
  }, 'seed');
  git(['clone', repos.origin, repos.board], ROOT);
  git(['config', 'user.email', 't@example.com'], repos.board);
  git(['config', 'user.name', 'T'], repos.board);

  // Only this machine: no runner takes part.
  savedMachines = config.machines;
  config.machines = { local: { kind: 'local', repoPath: path.join(ROOT, 'hfs'), worktreeRoot: path.join(ROOT, 'hfs-wt') } };
  machines().local.info = async () => ({ platform: 'linux', claude: claude.expectedClaudeVersion(), home: ROOT });

  Object.assign(upgrade.upgradeHooks, {
    root: repos.board,
    platform: () => env.platform,
    ownUnit: () => env.unit,
    systemdUsable: async () => env.systemd,
    checkoutUse: () => env.use(),
    port: () => 4999,
    sdkVersion: () => CURRENT,
    laptopVersions: async () => ({ sdk: CURRENT, cli: '2.1.1', laptopCli: null }),
    resolveTool: async () => true,
    isAlive: (pid) => env.alive.has(pid),
    spawnScript: async () => { throw new Error('the Windows handover must not run on Linux'); },
    spawnLocalUpgrade: async (opts) => {
      spawns.push(opts);
      if (env.spawn) return env.spawn(opts);
      env.alive.add(7777);
      return 7777;
    },
    exit: (code) => { exits.push(code); },
    fetchRegistry: async (url) => {
      const p = url.replace('https://registry.npmjs.org/', '');
      if (p === '@anthropic-ai/claude-agent-sdk/latest') return { status: 200, body: { version: LATEST } };
      let m = /^@anthropic-ai\/claude-agent-sdk\/(0\.3\.(\d+))$/.exec(p);
      if (m) return { status: 200, body: { version: m[1], claudeCodeVersion: `2.1.${m[2]}` } };
      // Only the Linux native package: a board asking for the Windows one would read "not published".
      m = /^@anthropic-ai\/claude-agent-sdk-linux-[a-z0-9]+\/0\.3\.\d+$/.exec(p);
      if (m) return { status: 200, body: {} };
      if (/^@anthropic-ai\/claude-code\/2\.1\.\d+$/.test(p)) return { status: 200, body: {} };
      return { status: 404, body: null };
    },
  });
  Object.assign(upgrade.upgradeHooks.timing, { laptopWatchMs: 50, staleGraceMs: 300, missingLooks: 3, exitDelayMs: 10 });
});

after(async () => {
  config.machines = savedMachines;
  const { store } = await import('../src/store.js');
  store.flush();
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 });
});

/** No job, and every knob back to a board that can follow origin/main. */
async function reset() {
  await upgrade.upgradeRun();
  rmSync(upgrade.jobFile(), { force: true });
  rmSync(upgrade.lockFile(), { force: true });
  await upgrade.resumeOnBoot();
  Object.assign(env, {
    platform: 'linux', unit: 'hfsmon-test-nope.service', systemd: true, use: () => ({ modules: [], sessions: [] }), spawn: null,
  });
  env.alive.clear();
  spawns.length = 0;
  exits.length = 0;
  git(['checkout', '-q', '--', '.'], repos.board);
}

/** The refusal of a request, as `{ codes, blockers }`; fails the test if a job was made. */
async function refusal(body = { target: LATEST }) {
  try {
    const job = await upgrade.requestUpgrade(body);
    assert.fail(`expected a refusal, got job ${job.id} in ${job.state}`);
  } catch (e) {
    if (e.code === 'ERR_ASSERTION') throw e;
    assert.equal(e.status, 409, e.message);
    return { codes: (e.blockers ?? []).map((b) => b.code), blockers: e.blockers ?? [], message: e.message };
  }
  return null;
}

// The tests that build a transient unit's command line from real paths run on
// Linux only. systemd takes a path as is only when it is made of
// `A-Za-z0-9_@.:+/-` (`SYSTEMD_SAFE_RE` in upgrade.js), and every Windows path
// (a backslash, `C:\Program Files\nodejs\node.exe`) fails that on purpose,
// so on Windows these tests could only ever report «unsafe_path». The rest of
// the file runs everywhere.
const ONLY_LINUX = process.platform !== 'linux' && 'needs Linux paths: a Windows path never passes the systemd path check';

test('selfUpdate: Windows, Linux with a unit, Linux without one, anything else', async () => {
  await reset();
  env.platform = 'win32';
  assert.deepEqual(upgrade.selfUpdate(), { mode: 'windows', unit: null, reason: null });
  env.platform = 'linux';
  assert.deepEqual(upgrade.selfUpdate(), { mode: 'follow', unit: 'hfsmon-test-nope.service', reason: null });
  env.unit = null;
  assert.equal(upgrade.selfUpdate().reason, 'no_unit');
  env.unit = 'x;rm -rf ~.service';
  assert.equal(upgrade.selfUpdate().mode, 'none', 'a unit name that would need quoting is no unit');
  env.platform = 'darwin';
  assert.deepEqual(upgrade.selfUpdate(), { mode: 'none', unit: null, reason: 'unsupported_platform', platform: 'darwin' });
  assert.equal(upgrade.currentUpgradeState().selfUpdate.mode, 'none', 'the state carries it for the dialog');
});

test('no unit, or no Linux: refused before any job exists', async () => {
  await reset();
  env.unit = null;
  let r = await refusal();
  assert.deepEqual(r.codes, ['no_unit']);
  assert.equal(upgrade.getUpgradeJob(), null);
  env.platform = 'darwin';
  r = await refusal();
  assert.ok(r.codes.includes('unsupported_platform'), r.codes.join(', '));
  assert.equal(upgrade.getUpgradeJob(), null);
});

test('origin/main that does not pin the target yet: «update the Windows board first»', { skip: ONLY_LINUX }, async () => {
  await reset();
  const r = await refusal();
  assert.deepEqual(r.codes, ['bump_on_msi']);
  assert.match(r.blockers[0].text, new RegExp(`origin/main pins SDK ${CURRENT.replace(/\./g, '\\.')}, not ${LATEST.replace(/\./g, '\\.')}`));
  assert.equal(spawns.length, 0);
});

test('once origin/main pins it: dirty tracked files, local commits, no systemd and a busy checkout all refuse', { skip: ONLY_LINUX }, async () => {
  await reset();
  pushToOrigin({ 'server/package-lock.json': lockOf(LATEST) }, 'bump');
  git(['pull', '-q', '--ff-only'], repos.board);
  const state = await upgrade.checkUpgrade({ fresh: true });
  assert.equal(state.git.originSdk, LATEST);

  write(repos.board, 'README.md', 'edited\n');
  let r = await refusal();
  assert.deepEqual(r.codes, ['dirty_files']);
  assert.deepEqual(r.blockers[0].files, ['README.md'], 'the whole tracked tree counts, not only the files upgrade.ps1 commits');
  git(['checkout', '-q', '--', '.'], repos.board);

  write(repos.board, 'NOTES.md', 'local\n');
  git(['add', 'NOTES.md'], repos.board);
  git(['commit', '-q', '-m', 'local'], repos.board);
  r = await refusal();
  assert.deepEqual(r.codes, ['unpushed_commits']);
  git(['reset', '-q', '--hard', 'origin/main'], repos.board);

  env.systemd = false;
  r = await refusal();
  assert.deepEqual(r.codes, ['no_systemd']);
  env.systemd = true;

  env.use = () => ({ modules: [], sessions: [{ pid: 42, what: 'node runner.js', sessions: 2 }] });
  r = await refusal();
  assert.deepEqual(r.codes, ['checkout_in_use']);
  assert.match(r.blockers[0].text, /pid 42 \(node runner\.js\) shares this checkout and has 2 claude session\(s\) open/);
  assert.equal(upgrade.getUpgradeJob(), null);
  assert.equal(spawns.length, 0);
});

test('happy path: the job hands over to the transient unit and does not exit; the watch adopts the result', { skip: ONLY_LINUX }, async () => {
  await reset();
  const job = await upgrade.requestUpgrade({ target: LATEST });
  assert.equal(job.mode, 'follow');
  await upgrade.upgradeRun();
  const j = upgrade.getUpgradeJob();
  assert.equal(j.state, 'laptop');
  assert.equal(j.scriptPid, 7777);
  assert.equal(j.boardPid, process.pid);
  assert.deepEqual(j.steps.map((s) => `${s.name}:${s.state}`), ['laptop_launch:ok']);
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0], { root: repos.board, jobId: j.id, unit: 'hfsmon-test-nope.service', port: 4999, dataDir });
  await sleep(60);
  assert.deepEqual(exits, [], 'the board waits for the script to stop its unit');
  const onDisk = JSON.parse(readFileSync(upgrade.jobFile(), 'utf8'));
  assert.equal(onDisk.state, 'laptop');
  assert.equal(onDisk.scriptPid, 7777);

  // The script writes its result while this board is still alive (it failed before stopping it).
  writeFileSync(upgrade.jobFile(), JSON.stringify({ ...onDisk, state: 'failed', failedStep: 'laptop_guard', error: 'x', endedAt: new Date().toISOString() }));
  env.alive.delete(7777);
  await sleep(200);
  assert.equal(upgrade.getUpgradeJob().state, 'failed', 'adopted');
  upgrade.acknowledgeUpgrade(j.id);
  assert.equal(JSON.parse(readFileSync(upgrade.jobFile(), 'utf8')).acknowledged, true, 'and this board may write again');
});

test('the checks run again before any session closes: a checkout that got busy meanwhile fails the launch only', { skip: ONLY_LINUX }, async () => {
  await reset();
  let looks = 0;
  env.use = () => {
    looks += 1;
    return looks === 1 ? { modules: [], sessions: [] } : { modules: [{ pid: 9, what: 'claude' }], sessions: [] };
  };
  await upgrade.requestUpgrade({ target: LATEST });
  await upgrade.upgradeRun();
  const j = upgrade.getUpgradeJob();
  assert.equal(j.state, 'failed');
  assert.equal(j.failedStep, 'laptop_launch');
  assert.match(j.error, /^nothing was closed: this checkout is in use: pid 9 runs from node_modules/);
  assert.equal(j.boardPid, null, 'never reached `laptop`');
  assert.equal(spawns.length, 0);
  assert.deepEqual(exits, []);
  assert.equal(upgrade.upgradeHoldsNewWork(), false);
});

test('a unit gone while the job waited fails the launch before the job reaches `laptop`', { skip: ONLY_LINUX }, async () => {
  await reset();
  const { store } = await import('../src/store.js');
  const task = store.addTask({ number: 9001, title: 't', labels: [], url: 'https://x/9001', closed: false }, 'hfs');
  task.chats[0].busy = true;
  try {
    const job = await upgrade.requestUpgrade({ target: LATEST });
    assert.equal(job.state, 'waiting', 'a chat mid-turn holds it');
    env.unit = null;
    await upgrade.upgradeNow();
    await upgrade.upgradeRun();
    const j = upgrade.getUpgradeJob();
    assert.equal(j.failedStep, 'laptop_launch');
    assert.match(j.error, /^nothing was closed: this board does not run under a systemd user unit/);
    assert.equal(spawns.length, 0);
    assert.equal(j.boardPid, null, 'it never reached `laptop`: the closing comes after the checks');
  } finally {
    delete store.tasks[store.keyFor(9001, 'hfs')];
  }
});

test('systemd-run failing: laptop_launch fails and the board stays up', { skip: ONLY_LINUX }, async () => {
  await reset();
  env.spawn = () => { throw new Error('systemd-run could not start hfsmon-upgrade-x (exit 1): Failed to connect to bus'); };
  await upgrade.requestUpgrade({ target: LATEST });
  await upgrade.upgradeRun();
  const j = upgrade.getUpgradeJob();
  assert.equal(j.state, 'failed');
  assert.equal(j.failedStep, 'laptop_launch');
  assert.match(j.error, /Failed to connect to bus/);
  assert.equal(j.scriptPid, null);
  await sleep(30);
  assert.deepEqual(exits, []);
});

test('a script that dies without a result: the live board marks the job failed and writes again', { skip: ONLY_LINUX }, async () => {
  await reset();
  await upgrade.requestUpgrade({ target: LATEST });
  await upgrade.upgradeRun();
  assert.equal(upgrade.getUpgradeJob().state, 'laptop');
  env.alive.delete(7777);
  const until = Date.now() + 5000;
  while (upgrade.getUpgradeJob().state === 'laptop' && Date.now() < until) await sleep(50);
  const j = upgrade.getUpgradeJob();
  assert.equal(j.state, 'failed');
  assert.match(j.error, /terminó sin dejar resultado/);
  assert.equal(JSON.parse(readFileSync(upgrade.jobFile(), 'utf8')).state, 'failed', 'written: the board is not frozen any more');
});

test('the real spawner: a transient unit with an ExecStopPost that starts the board again (through a recorder, never systemd)', { skip: ONLY_LINUX }, async () => {
  const { systemdHooks } = await import('../src/systemd.js');
  const saved = systemdHooks.run;
  const sent = [];
  systemdHooks.run = async (file, args) => {
    sent.push([file, ...args].join(' '));
    // What the script does first: its PID.
    mkdirSync(path.join(dataDir, 'upgrade'), { recursive: true });
    writeFileSync(path.join(dataDir, 'upgrade', 'u-real.pid'), '4321');
    return { ok: true, code: 0, stdout: '', stderr: '' };
  };
  try {
    const pid = await upgrade.spawnLocalUpgrade({ root: repos.board, jobId: 'u-real', unit: 'hfsmon-test-nope.service', port: 4999, dataDir });
    assert.equal(pid, 4321);
  } finally {
    systemdHooks.run = saved;
  }
  assert.equal(sent.length, 1);
  const cmd = sent[0];
  assert.match(cmd, /systemd-run --user --collect --quiet --unit=hfsmon-upgrade-u-real /);
  const script = path.join(repos.board, 'server', 'upgrade-local.mjs');
  assert.ok(cmd.includes(`--property=ExecStopPost='${process.execPath} ${script} --ensure-started --unit hfsmon-test-nope.service --root ${repos.board}'`), cmd);
  assert.ok(cmd.includes(`'${script}' '--job' 'u-real' '--unit' 'hfsmon-test-nope.service' '--port' '4999'`), cmd);
});

test('under test the real manager is refused, whatever started the process', async () => {
  const { runningUnderTest, systemdUsable, systemdHooks } = await import('../src/systemd.js');
  assert.equal(runningUnderTest(), true);
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    // As `node --test file`: the flag or the file name still says so.
    assert.equal(runningUnderTest(), true, 'the test file\'s own path says so');
  } finally {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
  }
  assert.equal(typeof systemdHooks.run, 'function');
  if (process.platform === 'linux') await assert.rejects(systemdUsable(), /refusing to query systemd under node --test/);
});

test('the unit of the cgroup counts only when its MainPID is this process', async () => {
  const { verifiedOwnUnit } = await import('../src/systemd.js');
  const U = 'hfsmon-test-nope.service';
  assert.equal(await verifiedOwnUnit({ unit: U, pid: 10, mainPid: async () => 10 }), U);
  assert.equal(await verifiedOwnUnit({ unit: U, pid: 10, mainPid: async () => 11 }), null, 'a board started by hand inside the runner\'s cgroup');
  assert.equal(await verifiedOwnUnit({ unit: U, pid: 10, mainPid: async () => { throw new Error('no bus'); } }), null);
  assert.equal(await verifiedOwnUnit({ unit: null, pid: 10, mainPid: async () => 10 }), null);
  await reset();
  env.unit = await verifiedOwnUnit({ unit: U, pid: 10, mainPid: async () => 11 });
  assert.equal(upgrade.selfUpdate().reason, 'no_unit');
  const r = await refusal();
  assert.deepEqual(r.codes, ['no_unit']);
});

test('Windows keeps its own flow: the whole-tree and origin checks do not apply', async () => {
  await reset();
  env.platform = 'win32';
  write(repos.board, 'README.md', 'edited, but not a file upgrade.ps1 commits\n');
  const state = await upgrade.checkUpgrade({ fresh: true });
  assert.deepEqual(state.git.dirty, []);
  assert.equal(state.git.originSdk, null, 'con nada por traer no se lee el lock');
  git(['checkout', '-q', '--', '.'], repos.board);
});
