import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * «Detener» for a task's pipeline run.
 *
 * Why an async context and not a parameter: a run reaches a Claude session
 * through dozens of call sites (every phase, the plan executor, the retry
 * loops that ask again), and a stop that depends on each of them passing a
 * handle along is a stop that misses the one somebody adds next. The run is
 * started inside `runWithControl`, and `runClaude` looks the control up by
 * itself: every session the run opens registers there, whatever opened it.
 *
 * Leaf module on purpose: `claude.js` and `retry.js` import it, and neither
 * may import the pipeline.
 */

/**
 * What a run cut by the person throws. Never retried (`withRetries`), never
 * a reason for a repair round: the person asked for the run to end.
 */
export class StoppedByUser extends Error {
  constructor(message = 'stopped by the user') {
    super(message);
    this.name = 'StoppedByUser';
  }
}

export const isStoppedByUser = (e) => e instanceof StoppedByUser;

const scope = new AsyncLocalStorage();

/**
 * The control of one pipeline run. `stopped` is the request; `cut` is when
 * what runs was actually interrupted — later than the request when the board
 * held a git lock on the worktree at the time (a merge cut halfway is worse
 * than a few more seconds of run). `active` goes false when the run is over,
 * so a promise that outlived it never acts on a stale stop.
 */
export function newRunControl(task) {
  return {
    task,
    stopped: false,
    cut: false,
    active: true,
    abort: new AbortController(),
    sessions: new Set(),   // one cut function per live Claude session of the run
    plan: null,            // { record, host } of a fix plan being executed
  };
}

export const runWithControl = (ctl, fn) => scope.run(ctl, fn);

/** Runs `fn` with no run control: work it starts is nobody's run. */
export const outsideRunControl = (fn) => scope.exit(fn);

/**
 * The control of the run this code belongs to, or null. With `task`, only if
 * it is that task's run: a context that leaked into another task's work (a
 * listener fired from inside a run) must not stop it.
 */
export function currentRunControl(task = null) {
  const ctl = scope.getStore();
  if (!ctl?.active) return null;
  if (task && ctl.task && task !== ctl.task) return null;
  return ctl;
}

/** Registers a session's cut; returns the unregister. A run already cut gets none: it must not start. */
export function registerSession(ctl, cut) {
  if (!ctl) return () => {};
  ctl.sessions.add(cut);
  return () => ctl.sessions.delete(cut);
}
