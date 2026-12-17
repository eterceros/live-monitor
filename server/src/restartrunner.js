// The runner's half of a restart that brought new code. The board that comes up
// afterwards reads what was asked (`restart-runner.json`) and, for each runner,
// brings its checkout to that commit and restarts it when it hosts nothing.
// Busy, it stays pending with a list of what a restart would cut, and can be
// forced. A runner sharing the board's own checkout is not pulled: the board's
// restart already did that.
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DATA_DIR, ROOT } from './config.js';
import { machines } from './machine.js';
import { RunnerMachine } from './runner-client.js';
import { readHosting } from './runner/hosting.js';
import { SYSTEMD_ENV, runningUnderTest } from './systemd.js';
import { RUNNER_BOARD_CHECK, idleReasons, locateMonitorDir, runnerUnitName, upgradeRunning } from './upgrade.js';
import { askBoardToUpdate, validBoard } from './siblingboard.js';
import { codeHooks } from './restartcode.js';

const SHA_RE = /^[0-9a-f]{40}$/;
const RUNNER_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
const LOCK_CHECK = 'f=.hfs-monitor.upgrading; [ -f "$f" ] || exit 0; '
  + 'p=$(sed -n \'s/.*"pid":[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$f" | head -n 1); '
  + '[ -n "$p" ] && kill -0 "$p" 2>/dev/null && exit 3; exit 0';

const real = (p) => { try { return realpathSync(p); } catch { return path.resolve(String(p)); } };

/**
 * A board with no runner of its own may still share its checkout with one (the
 * second board on dev-worker1): that runner's `runner.json` says how to ask it.
 */
async function sharedRunner() {
  if (process.platform !== 'linux' || runningUnderTest()) return null;
  try {
    const file = process.env.HFSMON_RUNNER_CONFIG ?? path.join(homedir(), '.hfs-monitor', 'runner.json');
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    const m = new RunnerMachine('runner', {
      url: `http://${cfg.bind}:${cfg.port ?? 7421}`, token: cfg.token, repoPath: cfg.repoPath, worktreeRoot: cfg.worktreeRoot,
    });
    // Unanswered (restarting, say) still counts: what is pending must not be forgotten.
    const info = await m.info().catch(() => null);
    return !info || (info.monitorDir && real(info.monitorDir) === real(ROOT)) ? m : null;
  } catch {
    return null;
  }
}

export const runnerHooks = {
  async runners() {
    const list = Object.values(machines()).filter((m) => m.kind === 'runner').map((m) => ({ m, shared: false }));
    if (list.length) return list;
    const m = await sharedRunner();
    return m ? [{ m, shared: true }] : [];
  },
  locate: locateMonitorDir,
  /** Asks the local board on the runner's checkout to update itself (it is the only updater of that folder). */
  askBoard: askBoardToUpdate,
  /** How long to wait for it before saying it must be done by hand. */
  boardWaitMs: 15 * 60_000,
  /** What this board itself has going on there, by name. */
  reasons: (machine) => idleReasons().reasons.filter((r) => r.machine === machine),
  upgrading: () => upgradeRunning(),
  loginBusy: () => false,
  now: () => Date.now(),
  pollMs: 5_000,
  /** How long a restarted runner may take to answer on the new code. */
  restartMs: 90_000,
};

const pendingFile = () => path.join(DATA_DIR, 'restart-runner.json');

export function readPending() {
  try {
    const v = JSON.parse(readFileSync(pendingFile(), 'utf8'));
    return SHA_RE.test(String(v?.target)) ? v : null;
  } catch {
    return null;
  }
}

// How the restart went: restart.ps1 writes `restart-result.json`; on Linux it
// is the finished job of `upgrade-local.mjs --restart`.
const resultFile = () => path.join(DATA_DIR, 'restart-result.json');
const jobResultFile = () => path.join(DATA_DIR, 'upgrade-restart.json');
const readJson = (file) => {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
};

/** `{ ok, reason }` once the script has judged the restart, else null. */
export function readVerdict() {
  const script = readJson(resultFile());
  if (typeof script?.ok === 'boolean') return { ok: script.ok, reason: String(script.reason ?? '') };
  const j = readJson(jobResultFile());
  if (j?.state === 'done') return { ok: true, reason: '' };
  if (j?.state === 'failed') return { ok: false, reason: String(j.error ?? '') };
  return null;
}

export function clearVerdict() {
  rmSync(resultFile(), { force: true });
  rmSync(jobResultFile(), { force: true });
}

/** Written by the old board right before it hands over; read by the new one. */
export function writePending(value) {
  const tmp = `${pendingFile()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, pendingFile());
}

export const clearPending = () => rmSync(pendingFile(), { force: true });

const base = (p) => String(p ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '?';

/**
 * What a restart would end. `signature` names the sessions and servers (not
 * the short `exec` calls, which come and go by themselves): a forced restart
 * is confirmed against it. Both are null when the runner does not say.
 */
export function cutOf(info, reasons = []) {
  const h = readHosting(info);
  const named = reasons.map((r) => ({ kind: 'task', what: `${r.issue != null ? `#${r.issue} ` : ''}${r.text ?? ''}`.trim() }));
  if (!h) return { idle: false, cut: null, signature: 'unknown' };
  const cut = [
    ...named,
    ...h.claude.map((c) => ({ kind: 'session', what: base(c.cwd) })),
    ...h.daemons.map((d) => ({ kind: 'server', what: `${d.bin ?? '?'} (${base(d.cwd)})` })),
    ...h.exec.map((e) => ({ kind: 'command', what: base(e.cwd) })),
  ];
  const signature = [...h.claude.map((c) => `c${c.pid}`), ...h.daemons.map((d) => `d${d.pid}`)].sort().join(',');
  // The board's own tasks on that machine count too: between two runner calls a
  // pipeline looks like nothing hosted, and restarting then cuts it.
  return { idle: h.idle && named.length === 0, cut, signature };
}

const shell = (m, env = RUNNER_ENV) => (script, { cwd, timeoutMs = 120_000 } = {}) => m.exec('sh', ['-c', script], { cwd, env, timeoutMs });
const tail = (r) => String(r.stderr || r.stdout || `code ${r.code}`).trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 300);
const fail = (message) => { throw new Error(message); };

/** Brings a runner's own checkout to `target`; puts it back if `npm ci` fails. */
async function pullRunner(m, sh, dir, target) {
  const dirty = await sh('git status --porcelain --untracked-files=no', { cwd: dir });
  if (!dirty.ok) fail(`git status failed: ${tail(dirty)}`);
  if (dirty.stdout.trim()) fail(`there are uncommitted changes in ${dir}`);
  const head = (await sh('git rev-parse HEAD', { cwd: dir })).stdout.trim();
  if (!SHA_RE.test(head)) fail('could not read HEAD');
  const fetched = await sh('timeout 60 git fetch --quiet origin main', { cwd: dir, timeoutMs: 90_000 });
  if (!fetched.ok) fail(`git fetch failed: ${tail(fetched)}`);
  if ((await sh(`git merge-base --is-ancestor ${target} HEAD`, { cwd: dir })).ok) return;
  const merged = await sh(`git merge --quiet --ff-only ${target}`, { cwd: dir });
  if (!merged.ok) fail(`git merge --ff-only failed: ${tail(merged)}`);
  const lock = await sh(`git diff --name-only ${head} HEAD -- server/package-lock.json`, { cwd: dir });
  if (lock.ok && !lock.stdout.trim()) return;
  const server = m.path.join(dir, 'server');
  const ci = await sh('npm ci --omit=dev', { cwd: server, timeoutMs: 900_000 });
  if (!ci.ok) {
    await sh(`git reset --keep ${head}`, { cwd: dir });
    await sh('npm ci --omit=dev', { cwd: server, timeoutMs: 900_000 });
    fail(`npm ci failed: ${tail(ci)}`);
  }
}

export function createRunnerRestart(hooks = runnerHooks) {
  let statuses = new Map();
  let timer = null;
  let chain = Promise.resolve();
  const restarting = new Map(); // machine → { deadline, pid before }
  const askedBoard = new Map(); // machine → when the local board was asked to update
  const waitingBoard = new Map(); // machine → when it first had to wait for that board (asked or not)
  const serial = (fn) => { const next = chain.then(fn); chain = next.catch(() => {}); return next; };

  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  const forget = () => { stop(); clearPending(); statuses = new Map(); restarting.clear(); askedBoard.clear(); waitingBoard.clear(); };

  const isCurrent = async (info, target) => {
    if (info?.commit === target) return true;
    return SHA_RE.test(String(info?.commit)) && (await codeHooks.git(['merge-base', '--is-ancestor', target, info.commit])).ok;
  };

  const status = (machine, s, extra = {}) => ({ machine, status: s, cut: null, signature: null, ...extra });

  /** One runner: what it is now, after doing what can be done. */
  async function one({ m, shared }, target, { force = false, signature = null, holdUntil = 0 } = {}) {
    const asked = restarting.get(m.name);
    const deadline = asked?.deadline;
    let info;
    try {
      info = await m.info();
    } catch (e) {
      if (deadline && hooks.now() < deadline) return status(m.name, 'restarting');
      return status(m.name, 'offline', { error: e.message });
    }
    if (await isCurrent(info, target)) { restarting.delete(m.name); return status(m.name, 'done'); }
    // The updater has a restart of its own scheduled: give it time.
    if (!force && !deadline && hooks.now() < holdUntil) return status(m.name, 'restarting');
    let what = cutOf(info, hooks.reasons(m.name));
    if (deadline) {
      if (hooks.now() < deadline) return status(m.name, 'restarting');
      restarting.delete(m.name);
      // Same process and busy: the last look before the restart kept it.
      if (info.pid === undefined || info.pid !== asked.pid || what.idle) {
        return status(m.name, 'error', { error: 'the runner did not come back on the new code' });
      }
    }
    const busy = () => status(m.name, 'busy', { cut: what.cut, signature: what.signature });
    if (!force && !what.idle) return busy();
    if (force && signature !== what.signature) return { ...busy(), changed: true };
    const sh = shell(m);
    try {
      const dir = await hooks.locate(m, info, sh);
      if (!dir) fail('the runner folder was not found');
      const lock = await sh(LOCK_CHECK, { cwd: dir, timeoutMs: 15_000 });
      if (lock.code === 3) return status(m.name, 'locked');
      if (!shared) {
        // A local board on that very checkout (dev-worker1) is the only one
        // that updates it: never a merge or an install under it.
        const board = validBoard(info.board, dir);
        const local = board || (await sh(RUNNER_BOARD_CHECK, { cwd: dir, timeoutMs: 15_000 })).stdout.trim();
        if (!local) await pullRunner(m, sh, dir, target);
        else if (!(await sh(`git merge-base --is-ancestor ${target} HEAD`, { cwd: dir })).ok) {
          // Looked at again on every sweep: that board brings it, asked once.
          const byHand = (error) => status(m.name, 'error', { error });
          if (!board) return byHand(`a local board runs from ${dir} and cannot be asked: update it by hand on dev-worker1`);
          if (!waitingBoard.has(m.name)) waitingBoard.set(m.name, hooks.now());
          if (!askedBoard.has(m.name)) {
            const r = await hooks.askBoard(m, board.port);
            if (r.outcome === 'refused') return byHand(`the local board on ${dir} did not take the update (${r.detail}): update it by hand`);
            if (r.outcome === 'current') return byHand(`the local board on ${dir} says it is up to date but the folder lacks the new code: check it by hand`);
            // A board that did not answer, or is restarting, is asked again on the next sweep.
            if (r.outcome === 'asked') askedBoard.set(m.name, hooks.now());
          }
          if (hooks.now() - waitingBoard.get(m.name) > hooks.boardWaitMs) {
            return byHand(`the local board on ${dir} did not update in ${Math.round(hooks.boardWaitMs / 60_000)} min: update it by hand`);
          }
          return status(m.name, 'error', { retry: true, error: 'waiting for the dev-worker1 board to update its folder; it restarts this runner once that is done' });
        }
      }
      // Looked at again: the pull takes long enough for work to start.
      what = cutOf(await m.info(), hooks.reasons(m.name));
      if (!force && !what.idle) return busy();
      const unit = runnerUnitName(info);
      // Unless forced, the transient unit looks again just before restarting
      // (`restart-if-idle.mjs`, in a checkout new enough to have it).
      let command = `systemctl --user restart ${unit}`;
      if (!force && (await sh('test -f server/restart-if-idle.mjs', { cwd: dir, timeoutMs: 15_000 })).ok) {
        const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
        command = `"$(command -v node)" ${q(m.path.join(dir, 'server', 'restart-if-idle.mjs'))} --unit ${unit} --data ${q(m.path.join(dir, 'server', 'data'))}`;
      }
      const r = await sh(`${SYSTEMD_ENV}; systemd-run --user --collect --quiet --unit=hfsmon-restart-runner-${hooks.now().toString(36)} `
        + `--timer-property=AccuracySec=1s --on-active=2s ${command}`, { timeoutMs: 30_000 });
      if (!r.ok) fail(`could not schedule the restart: ${tail(r)}`);
      restarting.set(m.name, { deadline: hooks.now() + hooks.restartMs, pid: info.pid });
      return status(m.name, 'restarting');
    } catch (e) {
      return status(m.name, 'error', { error: String(e.message).slice(0, 300) });
    }
  }

  async function sweep() {
    const pending = readPending();
    if (!pending) { stop(); return; }
    // Not judged yet: the code may still be rolled back.
    if (pending.awaits) return;
    if (hooks.upgrading() || hooks.loginBusy()) return;
    const runners = await hooks.runners();
    for (const r of runners) {
      // A failed one is left as it is until it is dismissed or forced.
      const last = statuses.get(r.m.name);
      if (last?.status === 'error' && !last.retry) continue;
      statuses.set(r.m.name, await one(r, pending.target, { holdUntil: Number(pending.holdUntil) || 0 }));
    }
    // All on the new code, or no runner to speak of: nothing left to wait for.
    if ([...statuses.values()].every((s) => s.status === 'done')) forget();
  }

  return {
    /** At boot: picks up what the board before this one asked for. */
    start() {
      if (!readPending() || timer) return;
      const tick = () => serial(sweep).catch((e) => console.error(`[restart] runner: ${e.stack ?? e.message}`));
      timer = setInterval(tick, hooks.pollMs);
      timer.unref?.();
      tick();
    },
    check: () => serial(sweep),
    /** What the web shows: the runners not yet on the new code. */
    list: () => [...statuses.values()].filter((s) => s.status !== 'done'),
    /**
     * «Forzar ahora». `signature` is what the person saw: if it changed, nothing
     * restarts and the answer says `changed` so they are asked again.
     */
    force: (machine, signature) => serial(async () => {
      const pending = readPending();
      const runner = pending && !pending.awaits && (await hooks.runners()).find((r) => r.m.name === machine);
      if (!runner) return null;
      if (statuses.get(machine)?.status === 'error') restarting.delete(machine);
      const s = await one(runner, pending.target, { force: true, signature });
      const { changed, ...kept } = s;
      statuses.set(machine, kept);
      return s;
    }),
    /** Gives up on the runners still pending; they keep the code they run. */
    dismiss: () => serial(async () => forget()),
  };
}

export const runnerRestart = createRunnerRestart();
