import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

/**
 * The executions of a task's Browser QA and demo steps, one record each.
 *
 * Why: the log is one stream for the whole task, and a person debugging a
 * failed Browser QA needs to know which of its lines belong to which pass —
 * the pipeline's third repair round, the click from yesterday that died at
 * the plan, the demo the change request regenerated. Each pass gets a record
 * in `task.runs` (when it started and ended, who started it, how it ended),
 * and every log line written while it is open carries its `run` id.
 *
 * `task.runs` is metadata and nothing else: no results, no evidence. It is
 * never cleared by a new cycle (the history is what it is for), keeps the
 * newest {@link MAX_RUNS}, does not ride on the broadcast task (`publicTask`
 * strips it) and is served by `GET …/tasks/:issue/runs`.
 *
 * Why an async context to tag the lines: a pass reaches the log through every
 * helper it calls (the Claude logger, the stack start, the retries), and a tag
 * that each of them had to pass along would miss the one somebody adds next —
 * the same reasoning as `stop.js`. The context names the task, and a line is
 * tagged only for that task and only while the record is still open, so a
 * listener that fires inside a pass for another task, or a promise that
 * outlives the pass, writes untagged lines.
 *
 * Leaf module on purpose: `store.js` imports it, so it imports nothing of the board.
 */

export const MAX_RUNS = 50;
/**
 * Of those, at most this many may be records of passes that never got to
 * work (`started` still false when they ended: refused clicks, skips before
 * anything ran). A board refusing the same click every minute must not push
 * the real runs out of the history: the oldest of these go first.
 */
export const MAX_IDLE_RUNS = 10;
export const RUN_KINDS = ['qa', 'demo'];
export const RUN_OUTCOMES = ['running', 'pass', 'fail', 'unverified', 'done', 'skipped', 'quota', 'stopped', 'error', 'interrupted'];

const scope = new AsyncLocalStorage();

/** A new run id: 8 hex characters, the shape `task.qa.runId` always had. */
export const newRunId = () => randomBytes(4).toString('hex');

/**
 * Opens a record on `task.runs` and returns it. `id` reuses an id the caller
 * already has (Browser QA's per-pass `runId`, which also versions its evidence
 * URLs); without one a new id is drawn.
 */
export function openRun(task, { kind, trigger = 'pipeline', id = null, machine = null, now = new Date() }) {
  const record = {
    id: id ?? newRunId(),
    kind,
    trigger,
    startedAt: now.toISOString(),
    endedAt: null,
    outcome: 'running',
    code: null,
    message: null,
    head: null,
    machine,
    counts: null,
    // Set by the pass once it gets to real work (`trimRuns`).
    started: false,
  };
  if (!Array.isArray(task.runs)) task.runs = [];
  task.runs.push(record);
  trimRuns(task);
  return record;
}

/** Ended without getting to work. A record from before `started` existed is not. */
const idle = (r) => Boolean(r.endedAt) && r.outcome !== 'running' && r.started === false;

/** The caps: idle records first ({@link MAX_IDLE_RUNS}), then the whole list ({@link MAX_RUNS}). */
export function trimRuns(task) {
  const list = Array.isArray(task?.runs) ? task.runs : null;
  if (!list) return;
  let idleCount = list.filter(idle).length;
  for (let i = 0; i < list.length && idleCount > MAX_IDLE_RUNS;) {
    if (idle(list[i])) { list.splice(i, 1); idleCount -= 1; } else i += 1;
  }
  if (list.length > MAX_RUNS) list.splice(0, list.length - MAX_RUNS);
}

/** Closes a record. Fields left out keep what the pass already wrote on it. */
export function closeRun(record, { outcome, code, message, head, counts } = {}, now = new Date()) {
  if (!record || record.endedAt) return record;
  record.endedAt = now.toISOString();
  record.outcome = RUN_OUTCOMES.includes(outcome) && outcome !== 'running' ? outcome : 'error';
  if (code !== undefined) record.code = code ?? null;
  if (message !== undefined) record.message = message == null ? null : String(message).slice(0, 500);
  if (head !== undefined) record.head = head ?? null;
  if (counts !== undefined) record.counts = counts ?? null;
  return record;
}

/**
 * Runs `fn(record)` inside the record's context and closes the record with
 * what `classify` says of the result (`{ value }`) or the error (`{ error }`).
 * The error is rethrown untouched; the value is returned untouched.
 * `onChange(task)` is called after opening and after closing (persist + push).
 */
export async function withRun(task, meta, fn, { classify, onChange = () => {}, onEnd = null }) {
  const record = openRun(task, meta);
  onChange(task, record);
  let ended = null;
  try {
    const value = await scope.run({ task, record }, () => fn(record));
    ended = { value };
    return value;
  } catch (error) {
    ended = { error };
    throw error;
  } finally {
    let verdict;
    try {
      verdict = classify(ended ?? {}, record) ?? {};
    } catch {
      verdict = { outcome: 'error' };
    }
    // Still inside the run, so the line is tagged with it: the history hears
    // that a record closed even when the pass wrote nothing at the end.
    if (onEnd) {
      try { scope.run({ task, record }, () => onEnd(task, record, verdict)); } catch { /* a log line is never worth the record */ }
    }
    closeRun(record, verdict);
    trimRuns(task);
    onChange(task, record);
  }
}

/**
 * The id of the run a log line for `task` belongs to, or null: only inside a
 * run's context, only for that run's task, only while its record is open.
 */
export function currentRunId(task) {
  const ctx = scope.getStore();
  if (!ctx || ctx.record.endedAt) return null;
  if (ctx.task !== task) return null;
  return ctx.record.id;
}

/** Boot: a record the restart cut is no longer running. Returns the records it changed. */
export function interruptOpenRuns(task, now = new Date()) {
  const changed = [];
  for (const r of Array.isArray(task?.runs) ? task.runs : []) {
    if (r.endedAt && r.outcome !== 'running') continue;
    r.endedAt ??= now.toISOString();
    r.outcome = 'interrupted';
    r.code ??= 'board_restarted';
    r.message ??= 'the board restarted while this run was in progress';
    changed.push(r);
  }
  return changed;
}

/** What `GET …/runs` answers: newest first, optionally one kind. */
export function runsOf(task, kind = null) {
  const all = Array.isArray(task?.runs) ? task.runs : [];
  return all.filter((r) => !kind || r.kind === kind).slice().reverse();
}
