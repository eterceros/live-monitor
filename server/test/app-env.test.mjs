// What of the board's environment reaches a project's own commands, for real:
// the commands write down the variables they got. No value here is a real one.
import './isolate.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempDir } from './teardown.mjs';

const DIR = tempDir('hfsmon-appenv-');
process.env.HFSMON_NO_AUTOSTART = '1';
process.env.HFSMON_STACKS_DIR = path.join(DIR, 'stacks');
const { appEnv, withheldEnv } = await import('../src/appenv.js');
const { store } = await import('../src/store.js');
const { config } = await import('../src/config.js');
const { ensureStackRunning, publicStack, stackConfig, stackHooks, stackProblem, stopStack, withoutOwn } = await import('../src/stack.js');
const { appState } = await import('../../web/src/appBand.js');
const { machineStackFile } = await import('../src/repo-stack.js');
const { keyOf } = await import('../src/keys.js');
const { prepareDependencies } = await import('../src/pipeline.js');
const { machineFor } = await import('../src/machine.js');
const { run } = await import('../src/exec.js');
const { listProjects, saveProjects } = await import('../src/projects.js');
const { createRunner } = await import('../src/runner/app.js');
const { RunnerMachine } = await import('../src/runner-client.js');

stackHooks.pollMs = 200;
const win = process.platform === 'win32';
const FROM = 29500 + (process.pid % 8) * 10;
const portRange = { from: FROM, to: FROM + 9 };

// Set for the whole file: every command below runs under a board that has them.
const FAKE = { ACME_BILLING_KEY: 'fake-one', ACME_ALLOWED: 'fake-two', UNGUESSABLE_THING: 'fake-three', ACME_ONLY_IN_DOCS: 'fake-four' };
Object.assign(process.env, FAKE);

const SEE = `require('fs').appendFileSync(require('path').join(__dirname, 'seen.log'), JSON.stringify({ at: process.argv[2], key: process.env.ACME_BILLING_KEY, allowed: process.env.ACME_ALLOWED, odd: process.env.UNGUESSABLE_THING, own: process.env.OWN, tmp: process.env.TMPDIR, path: Boolean(process.env.PATH) }) + '\\n');
if (process.argv[3]) require('http').createServer((q, r) => r.end('ok')).listen(process.argv[3], '127.0.0.1');`;

let n = 9100;
const tasks = [];
function app(label, files, project = 'hfs') {
  const wt = path.join(DIR, label);
  mkdirSync(wt);
  execFileSync('git', ['init', '-q'], { cwd: wt });
  for (const [name, text] of Object.entries({ 'see.cjs': SEE, ...files })) {
    mkdirSync(path.dirname(path.join(wt, name)), { recursive: true });
    writeFileSync(path.join(wt, name), typeof text === 'string' ? text : JSON.stringify(text));
  }
  n += 1;
  const task = store.addTask({ number: n, title: label, labels: [], url: 'x', closed: false }, project);
  Object.assign(task, { worktreePath: wt, state: 'pr_draft' });
  tasks.push(task);
  return task;
}
const recipe = (over = {}) => ({
  portRange, healthTimeoutMinutes: 1, requireHealthy: true, installCommand: 'node see.cjs install', buildCommand: 'node see.cjs build',
  services: { web: { command: 'node see.cjs start {port}', stopCommand: 'node see.cjs stop', env: { OWN: 'mine' } } }, ...over,
});
const seen = (task) => readFileSync(path.join(task.worktreePath, 'seen.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const logOf = (task) => task.log.map((l) => l.line).join('\n');
const before = config.stack;
async function startAndStop(task, stack, midway = () => {}) {
  config.stack = stack;
  try {
    await ensureStackRunning(keyOf(task), { timeoutMs: 120_000 });
    await midway();
    await stopStack(keyOf(task));
  } finally { config.stack = before; }
}
after(async () => {
  for (const t of tasks) if (t.stack) await stopStack(keyOf(t)).catch(() => {});
  for (const k of Object.keys(FAKE)) delete process.env[k];
});

test('install, build, start and stop get none of the board keys, only what the recipe says', async () => {
  const t = app('plain');
  await startAndStop(t, recipe());
  const got = seen(t);
  assert.deepEqual(got.map((x) => x.at), ['install', 'build', 'start', 'stop']);
  for (const x of got) assert.deepEqual([x.key, x.allowed, x.odd, x.path], [undefined, undefined, undefined, true], x.at);
  assert.deepEqual(got.map((x) => x.own), [undefined, undefined, 'mine', 'mine']);
});

test('a variable the owner names reaches the four of them, and no other does', async () => {
  const t = app('allowed');
  await startAndStop(t, recipe({ passEnv: ['ACME_ALLOWED'] }), () => {
    t.stack = JSON.parse(JSON.stringify(t.stack));   // as after a restart
    assert.ok(!JSON.stringify(t.stack).includes('fake-'), 'no value is written down');
  });
  assert.deepEqual(seen(t).map((x) => [x.at, x.allowed, x.key, x.odd]), ['install', 'build', 'start', 'stop'].map((at) => [at, 'fake-two', undefined, undefined]));
});

test('a variable the files mention and the app does not get is named, never its value', async () => {
  const t = app('mentions', { 'src/api.js': 'fetch(url, { key: process.env.ACME_BILLING_KEY })', 'README.md': 'ACME_ONLY_IN_DOCS', 'fail.cjs': 'process.exit(3)' });
  config.stack = recipe({ installCommand: 'node fail.cjs' });
  try { await assert.rejects(ensureStackRunning(t.issue, { timeoutMs: 60_000 }), /install failed/); } finally { config.stack = before; }
  assert.deepEqual(publicStack(t.stack).withheld.filter((x) => /^ACME/.test(x)), ['ACME_ALLOWED', 'ACME_BILLING_KEY']);
  assert.match(logOf(t), /does not get: .*ACME_BILLING_KEY.*passEnv/);
  assert.ok(!logOf(t).includes('fake-'));
  await stopStack(t.issue);
  await startAndStop(t, recipe({ passEnv: ['ACME_BILLING_KEY'] }), () => assert.ok(!t.stack.withheld?.includes('ACME_BILLING_KEY')));
});

test('a stack started by an earlier board stops with the environment it was started with', async () => {
  const t = app('earlier');
  await startAndStop(t, recipe(), () => { delete t.stack.services.web.stop.passEnv; });
  assert.equal(seen(t).at(-1).key, 'fake-one');
});

test('the repository cannot let a variable through for itself; the owner own recipe can', () => {
  const repo = path.join(DIR, 'theirs');
  mkdirSync(path.join(repo, '.board'), { recursive: true });
  const text = JSON.stringify(recipe({ passEnv: ['ACME_BILLING_KEY'] }));
  writeFileSync(path.join(repo, '.board', 'stack.json'), text);
  saveProjects([...listProjects(), { id: 'theirs', name: 'theirs', repoPath: repo, worktreeRoot: `${repo}-wt`, github: { owner: 'o', repo: 'theirs' }, assignee: 'someone' }]);
  assert.equal(stackConfig('theirs').passEnv, undefined);
  const file = machineStackFile('theirs');
  assert.ok(file.startsWith(DIR), 'never the real folder');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  assert.deepEqual(stackConfig('theirs').passEnv, ['ACME_BILLING_KEY']);
  for (const bad of ['A', ['A=1'], [1], {}]) assert.match(stackProblem(recipe({ passEnv: bad })), /passEnv/);
});

test('system and tool variables pass; logins inside them, and names nobody listed, do not', () => {
  const pass = { PATH: 'p', SystemRoot: 's', 'ProgramFiles(x86)': 'x', JAVA_HOME: 'j', NVM_HOME: 'n', PNPM_HOME: 'n', npm_config_registry: 'https://r.example.com/', HTTPS_PROXY: 'http://me:pw@proxy:1', NODE_EXTRA_CA_CERTS: 'c', NODE_OPTIONS: 'o', CARGO_HOME: 'c', LC_ALL: 'C', XAUTHORITY: 'x', PYTHON: 'p', ASPNETCORE_ENVIRONMENT: 'Development', MISE_DATA_DIR: 'm', SDKMAN_DIR: 's', MAVEN_OPTS: '-Xmx2g -Duser.home=C:/Users/author' };
  const kept = { OPENAI_API_KEY: '1', GH_TOKEN: '1', npm_config__authToken: '1', 'npm_config_//r.example.com/:_authToken': '1', NVM_AUTH_HEADER: '1', CARGO_REGISTRY_TOKEN: '1', PIP_INDEX_URL: 'https://me:pw@pip.example.com/', HFSMON_DATA_DIR: 'd', CLAUDE_PID: '1', DATABASE_URL: 'x', SSH_AUTH_SOCK: 's', NODE_TLS_REJECT_UNAUTHORIZED: '0', MISE_GITHUB_TOKEN: '1', GRADLE_OPTS: '-Xmx2g -DrepoPassword=x', GOFLAGS: '-ldflags=-X=main.apiKey=x' };
  assert.deepEqual(appEnv([], {}, { ...pass, ...kept }), pass);
  assert.deepEqual(withheldEnv(['GH_TOKEN'], { ...pass, ...kept }), Object.keys(kept).filter((k) => k !== 'GH_TOKEN').sort());
  // What the recipe says wins, whatever its case on Windows; `undefined` takes it out.
  assert.deepEqual(appEnv([], { Path: 'mine', JAVA_HOME: undefined }, { PATH: 'p', JAVA_HOME: 'j' }), win ? { Path: 'mine' } : { PATH: 'p', Path: 'mine' });
});

test('an install of a task gets none of the board keys, only what the owner names, and says what it missed when it fails', async () => {
  const pkg = (postinstall) => ({ 'package.json': { name: 'dep-app', version: '1.0.0', private: true, scripts: { postinstall } } });
  const repo = path.join(DIR, 'installs');
  mkdirSync(repo);
  const register = (overrides) => saveProjects([...listProjects().filter((p) => p.id !== 'installs'), { id: 'installs', name: 'installs', repoPath: repo, worktreeRoot: `${repo}-wt`, github: { owner: 'o', repo: 'installs' }, assignee: 'someone', overrides }]);
  const install = async (label, overrides, files = pkg('node see.cjs install')) => {
    register(overrides);
    const t = app(label, files, 'installs');
    return { t, r: await prepareDependencies(t, machineFor('local', 'installs')) };
  };
  // Detected by the board, declared in the project, and let through in its settings or in its recipe.
  for (const [label, overrides, allowed] of [
    ['auto', { e2e: null }, undefined],
    ['declared', { e2e: { installCommand: 'npm install --offline' } }, undefined],
    ['settings', { e2e: null, passEnv: ['ACME_ALLOWED'] }, 'fake-two'],
    ['by-recipe', { e2e: null, stack: recipe({ passEnv: ['ACME_ALLOWED'] }) }, 'fake-two'],
  ]) {
    const { t, r } = await install(`install-${label}`, overrides);
    assert.equal(r.ok, true, r.tail);
    const [got] = seen(t);
    assert.deepEqual([got.key, got.allowed, got.odd], [undefined, allowed, undefined], label);
  }
  const { t, r } = await install('install-fails', { e2e: null }, { ...pkg('node need.cjs'), 'need.cjs': 'if (!process.env.ACME_BILLING_KEY) process.exit(4)' });
  assert.equal(r.ok, false);
  assert.match(logOf(t), /did not get these variables of this computer: .*ACME_BILLING_KEY/);
  assert.ok(!logOf(t).includes('fake-'));
});

test('withoutOwn lets a name through whatever its case on Windows', () => {
  assert.equal(Object.hasOwn(withoutOwn(['acme_allowed']), 'ACME_ALLOWED'), !win);
  assert.equal(Object.hasOwn(withoutOwn(['ACME_ALLOWED']), 'ACME_ALLOWED'), false);
});

test('what npm says of the board is no news, a login in a tool option is, and what the repository asks for is told', async () => {
  const more = { npm_package_name: 'board', INIT_CWD: 'x', GRADLE_OPTS: '-DrepoPassword=fake-five' };
  const had = Object.fromEntries(Object.keys(more).map((k) => [k, process.env[k]]));
  Object.assign(process.env, more);
  const file = path.join(DIR, 'theirs', '.board', 'stack.json');
  const t = app('news', { 'a.js': 'npm_package_name INIT_CWD' }, 'theirs');
  rmSync(machineStackFile('theirs'), { force: true });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(recipe({ passEnv: ['ACME_BILLING_KEY'] })));
  try {
    await startAndStop(t, before);
    assert.match(logOf(t), /repository's recipe .* is ignored: ACME_BILLING_KEY/);
    assert.match(logOf(t), /login seems to be in it: GRADLE_OPTS/);
    assert.doesNotMatch(logOf(t), /npm_package_name|INIT_CWD|fake-/);
    assert.equal(seen(t)[2].key, undefined);
  } finally { for (const [k, v] of Object.entries(had)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

test('the card says it while the app fails to start, and that an old runner gives everything', () => {
  const band = (stack) => appState({ hasWorktree: true, stack: { withheld: ['A_KEY'], services: {}, ...stack } });
  assert.deepEqual([band({ status: 'error' }).withheld, band({ status: 'running' }).withheld, band({ status: 'error', lost: true }).withheld], [['A_KEY'], [], []]);
  assert.equal(band({ status: 'running', wholeEnv: 'box' }).wholeEnv, 'box');
});

test('the board own programs keep their environment', async () => {
  const r = await run(process.execPath, ['-e', 'console.log(process.env.ACME_BILLING_KEY)'], { env: { X: '1' } });
  assert.equal(r.stdout.trim(), 'fake-one');
});

test('a runner holds its own variables back too, and says which', async (t) => {
  const root = path.join(DIR, 'runner');
  mkdirSync(root);
  const runner = createRunner({ token: 'tok', repoPath: root, worktreeRoot: `${root}-wt`, attachmentsDir: path.join(root, 'att'), monitorDir: root });
  const { port } = await runner.listen(0, '127.0.0.1');
  t.after(() => runner.close());
  const machine = new RunnerMachine('box', { url: `http://127.0.0.1:${port}`, token: 'tok' });
  const print = `node -p "[process.env.ACME_BILLING_KEY, process.env.ACME_ALLOWED, process.env.OWN].join()"`;
  assert.equal((await machine.shell(print, { cwd: root, passEnv: ['ACME_ALLOWED'], env: { OWN: 'mine' } })).stdout.trim(), ',fake-two,mine');
  assert.equal((await machine.shell(print, { cwd: root })).stdout.trim(), 'fake-one,fake-two,', 'any other command is as before');
  const names = await machine.withheldEnv(['ACME_ALLOWED']);
  assert.deepEqual([names.includes('ACME_BILLING_KEY'), names.includes('ACME_ALLOWED')], [true, false]);
  const handle = machine.daemon.spawn(process.execPath, { cwd: root, args: ['-p', '"got " + process.env.ACME_BILLING_KEY'], passEnv: [] });
  assert.equal(await new Promise((resolve) => { handle.on('line', resolve); }), 'got undefined');
});

test('an ordinary node app installs with npm, builds and starts', async () => {
  const t = app('npm-app', {
    'package.json': { name: 'shop', version: '1.0.0', private: true, scripts: { build: 'greet build', dev: 'node server.js' }, dependencies: { greet: 'file:./greet' } },
    'greet/package.json': { name: 'greet', version: '1.0.0', bin: { greet: 'cli.js' }, main: 'index.js' },
    'greet/index.js': "module.exports = 'hello';",
    'greet/cli.js': "#!/usr/bin/env node\nrequire('fs').writeFileSync('built.txt', process.argv[2]);",
    'server.js': "require('http').createServer((q, r) => r.end(require('greet') + String(process.env.ACME_BILLING_KEY))).listen(process.env.PORT, '127.0.0.1');",
  });
  await startAndStop(t, { portRange, healthTimeoutMinutes: 1, requireHealthy: true, installCommand: 'npm install --no-audit --no-fund --offline', buildCommand: 'npm run build', services: { web: { command: 'npm run dev', portEnv: 'PORT' } } }, async () => {
    assert.equal(await (await fetch(t.stack.services.web.url)).text(), 'helloundefined');
    assert.equal(readFileSync(path.join(t.worktreePath, 'built.txt'), 'utf8'), 'build');
  });
});
