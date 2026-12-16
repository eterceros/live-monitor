// Pure helpers for the Browser QA / demo run history and the log filtered to
// one run. No React here, so the server suite can import it.
//
// A run record (`task.runs`, served by `GET …/runs`) is metadata only:
// `{ id, kind, trigger, startedAt, endedAt, outcome, code, message, head,
// machine, counts }`. Log lines written while a run was open carry its id in
// `run` (`store.addLog`).
import { parseTs } from './time.js';

/** The lines of one run, or the whole log when no run is asked for. */
export function linesOfRun(log, runId) {
  const all = Array.isArray(log) ? log : [];
  return runId ? all.filter((e) => e?.run === runId) : all;
}

/**
 * Whether the task's log cap dropped some of this run's lines: the log is
 * trimmed from the front only, so that happened exactly when the oldest line
 * still kept is newer than the start of the run. Unknown run or empty log:
 * nothing can be said, so false.
 */
export function runLogTrimmed(log, run) {
  const first = Array.isArray(log) && log.length ? parseTs(log[0]?.ts) : null;
  const started = parseTs(run?.startedAt);
  if (!first || !started) return false;
  return first.getTime() > started.getTime();
}

/** How long a run took (or has taken so far, while running), in ms; null when unknown. */
export function runDurationMs(run, now = Date.now()) {
  const from = parseTs(run?.startedAt);
  if (!from) return null;
  const to = run.endedAt ? parseTs(run.endedAt) : new Date(now);
  return to ? Math.max(0, to.getTime() - from.getTime()) : null;
}

/** «abc1234» from a full sha; null without one. */
export const shortCommit = (sha) => (sha ? String(sha).slice(0, 7) : null);

/**
 * The tone of an outcome, for the CSS class only: the outcome is always
 * written out as text too, so colour is never the only signal.
 */
export function outcomeTone(outcome) {
  switch (outcome) {
    case 'pass': case 'done': return 'ok';
    case 'fail': case 'error': return 'bad';
    case 'running': return 'live';
    case 'skipped': return 'muted';
    default: return 'warn';   // unverified, quota, stopped, interrupted, unknown
  }
}
