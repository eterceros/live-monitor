// The world of the `move-*.test.mjs` files: moving a task between two machines,
// against real git (a bare origin, clone A as the board's own machine and clone B
// served by an in-process runner). The Claude handoff, the readiness check and the
// machines' home directories go through `moveHooks`, so nothing here starts a
// session or touches the user's real `~/.claude/projects`.
//
// Importing it registers the `before` and `after` hooks. Each test file is a
// process of its own, so each one gets its own repos and runner.
import './isolate.mjs';
import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempDir } from './teardown.mjs';

const dataDir = tempDir('hfsmon-move-data-');
process.env.HFSMON_DATA_DIR = dataDir;
process.env.HFSMON_NO_AUTOSTART = '1';

export const git = (args, cwd) => execFileSync(
  'git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' },
);
export const write = (dir, name, data) => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), data);
};
export const commitIn = (wt, name, text, message) => {
  write(wt, name, text);
  git(['add', '--', name], wt);
  git(['commit', '-m', message], wt);
  return git(['rev-parse', 'HEAD'], wt).trim();
};
export const head = (wt) => git(['rev-parse', 'HEAD'], wt).trim();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const ROOT = tempDir('hfsmon-move-');
const TOKEN = 'secreto-de-prueba';
export const HOME = { local: path.join(ROOT, 'home-local'), box: path.join(ROOT, 'home-box') };

export let move;
export let store;
export let config;
export let machines;
export let createWorktree;
export let isProjectWorktree;
export let worktreePathFor;
export let pipeline;
let runner;
let savedMachines;
export const w = {};
export const handoffCalls = [];
/** While `failTarget` is on, the target machine refuses the build step. */
export const faults = { failTarget: false };
export let realReadiness;

before(async () => {
  ({ config } = await import('../src/config.js'));
  ({ store } = await import('../src/store.js'));
  ({ machines } = await import('../src/machine.js'));
  ({ createWorktree, isProjectWorktree, worktreePathFor } = await import('../src/worktree.js'));
  move = await import('../src/move.js');
  pipeline = await import('../src/pipeline.js');
  const { createRunner } = await import('../src/runner/app.js');

  const configure = (repo) => {
    git(['config', 'user.email', 'test@example.com'], repo);
    git(['config', 'user.name', 'Test'], repo);
    git(['config', 'commit.gpgsign', 'false'], repo);
    git(['config', 'core.autocrlf', 'false'], repo);
  };
  const origin = path.join(ROOT, 'origin.git');
  mkdirSync(origin);
  git(['init', '--bare', '-b', 'main', '.'], origin);
  const seed = path.join(ROOT, 'seed');
  git(['clone', origin, seed], ROOT);
  configure(seed);
  write(seed, 'README.md', '# seed\n');
  write(seed, 'src/lib.rs', 'pub fn a() {}\n');
  write(seed, 'other.txt', 'ajeno\n');
  git(['add', '.'], seed);
  git(['commit', '-m', 'seed'], seed);
  git(['push', '-u', 'origin', 'main'], seed);
  for (const name of ['a', 'b']) {
    const repo = path.join(ROOT, name);
    git(['clone', origin, repo], ROOT);
    configure(repo);
    w[name] = { repo, wtRoot: path.join(ROOT, `${name}-wt`) };
  }

  runner = createRunner({
    token: TOKEN, repoPath: w.b.repo, worktreeRoot: w.b.wtRoot,
    attachmentsDir: path.join(ROOT, 'attachments'), claudeCommand: process.execPath,
  });
  const addr = await runner.listen(0, '127.0.0.1');
  savedMachines = config.machines;
  config.machines = {
    local: { kind: 'local', repoPath: w.a.repo, worktreeRoot: w.a.wtRoot },
    box: { kind: 'runner', url: `http://127.0.0.1:${addr.port}`, token: TOKEN, repoPath: w.b.repo, worktreeRoot: w.b.wtRoot },
  };

  move.moveHooks.homeOf = async (m) => HOME[m.name];
  // These origins are local paths, which the real check refuses as "not the project's repo".
  realReadiness = move.moveHooks.checkoutReadiness;
  move.moveHooks.checkoutReadiness = async (m) => (await m.fs.exists(m.path.join(m.repoPath, '.git'))
    ? { ready: true }
    : { ready: false, code: 'incomplete', reason: `${m.repoPath} is not a complete git checkout` });
  move.moveHooks.assertMachineReady = async (m) => {
    if (faults.failTarget && m.name === 'box') throw new Error('box caída a propósito');
  };
  move.moveHooks.runClaude = async (options) => {
    handoffCalls.push({ machine: options.machine.name, cwd: options.cwd, resume: options.resume, permissionMode: options.permissionMode, maxTurns: options.maxTurns, tools: options.tools });
    const denied = await options.canUseTool?.('Bash', {}, {});
    assert.equal(denied?.behavior, 'deny', 'el turno de handoff no usa herramientas');
    return { ok: true, sessionId: options.resume, resultText: `handoff escrito en ${options.machine.name}`, toolCounts: {} };
  };
});

after(async () => {
  config.machines = savedMachines;
  if (savedMachines === undefined) delete config.machines;
  store.flush();
  await runner?.close();
});

let n = 7000;
export const nextNumber = () => { n += 1; return n; };

/** A task on `local` with its worktree, one commit on the branch and a chat session there. */
export async function taskOnLocal(slug, { sessionId = `sess-${slug}`, state = 'started' } = {}) {
  n += 1;
  const task = store.addTask({ number: n, title: `t${n}`, labels: [], url: `https://x/${n}`, closed: false }, 'hfs');
  task.machine = 'local';
  task.state = state;
  task.branch = `feat/${n}-${slug}`;
  task.worktreePath = await createWorktree(machines().local, task.branch);
  commitIn(task.worktreePath, 'src/lib.rs', `pub fn a() { ${n} }\n`, 'trabajo de la rama');
  const chat = task.chats[0];
  if (sessionId) {
    chat.sessionId = sessionId;
    fakeTranscript('local', task.worktreePath, sessionId);
  }
  return task;
}

/** A transcript where the CLI of that machine would have written it. */
export function fakeTranscript(machineName, cwd, sessionId) {
  const m = machines()[machineName];
  const [file] = move.sessionTranscriptCandidates({ home: HOME[machineName], cwd, sessionId, join: (...p) => m.path.join(...p) });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{"type":"user"}\n');
}

/** Starts a move and waits until it is over, one way or the other. */
export async function moveAndWait(task, options) {
  const from = task.machine;
  const logged = task.log.length;
  const moving = await move.moveTask(task.issue, options);
  assert.ok(moving, 'moveTask vuelve con la mudanza en marcha');
  return settle(task, logged, from, options.to);
}

/** The `op` spans a move left on the task, in order: one per step it entered. */
export const opSpans = (task) => (task.timings ?? []).filter((s) => s.kind === 'op' && s.name.startsWith('move:'));

export async function settle(task, logged, from, to) {
  const limit = Date.now() + 90_000;
  while (Date.now() < limit) {
    if (task.moving?.error) return task.moving;
    if (!task.moving && task.log.slice(logged).some((l) => l.line === `moved from ${from} to ${to}`)) return null;
    await sleep(50);
  }
  throw new Error(`la mudanza no terminó: ${task.log.slice(-5).map((l) => l.line).join(' | ')}`);
}
