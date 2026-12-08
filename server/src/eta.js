// How long a running task still needs until its draft PR is ready. Pure: the
// history is what finished tasks of the same complexity took of agent work,
// blended with a starting figure while there are few of them.
import { openPhaseOf, median, workOf } from './metrics.js';

const MIN = 60_000;
/** Starting figures by triage complexity, and for before the triage has answered. */
export const BASE_MS = { simple: 12 * MIN, complex: 25 * MIN, unknown: 18 * MIN };
/** How many tasks the starting figure weighs as much as. */
const WEIGHT = 5;
const PR_MS = 3 * MIN;
/** What the optional phases add when no finished task has run them yet. */
const EXTRA_MS = { browser_qa: 25 * MIN, fix_gaps: 10 * MIN };

/** Work up to the PR: the demo is written after it, or beside it. */
const untilPr = (byPhase) => Object.entries(byPhase).reduce((a, [name, ms]) => a + (name === 'demo' ? 0 : ms), 0);
/** The same without the optional phases, which only some tasks run. */
const core = (byPhase) => untilPr(byPhase) - Object.keys(EXTRA_MS).reduce((a, name) => a + (byPhase[name] ?? 0), 0);

/** What each finished first-time task took: [{ project, complexity, ms, prMs, extra }], `ms` without the optional phases. */
export function etaHistory(tasks) {
  const out = [];
  for (const t of tasks ?? []) {
    if (t?.state !== 'done' || !t.timings?.length) continue;
    const w = workOf(t);
    const ms = core(w.byPhase);
    if (w.reworked || !(ms > 0) || !w.byPhase.pr) continue;
    out.push({ project: t.project, complexity: t.complexity, ms, prMs: w.byPhase.pr, extra: w.byPhase });
  }
  return out;
}

/**
 * `{ phases, current, remainingMs, over, at }` for a task that is running, else
 * null. `current` is -1 while the worktree is prepared. `remainingMs` is null
 * while it waits for a person. `over` marks a task past what is usual.
 */
export function etaOf(task, history, { qa = false, gaps = false, planMs = null, now = Date.now() } = {}) {
  const open = openPhaseOf(task);
  if (!open || open === 'demo') return null;
  // A change request runs triage, fixing and the tests again, and stops there.
  const request = (task.changeRequests ?? []).some((c) => ['triaging', 'fixing', 'testing'].includes(c.status));
  const optional = request ? [] : [...(qa ? ['browser_qa'] : []), ...(gaps ? ['fix_gaps'] : [])];
  const phases = ['triage', 'fixing', 'testing', ...optional, ...(request ? [] : ['pr'])];
  const out = { phases, current: phases.indexOf(open), remainingMs: null, over: false, at: new Date(now).toISOString() };
  if (task.timings.some((s) => s.kind === 'wait' && s.name === 'person' && s.endedAt == null)) return out;

  const alike = history.filter((h) => !task.complexity || h.complexity === task.complexity);
  const here = alike.filter((h) => h.project === task.project);
  const used = here.length >= WEIGHT ? here : alike;
  const base = BASE_MS[task.complexity] ?? BASE_MS.unknown;
  const typical = used.length ? (used.length * median(used.map((h) => h.ms)) + WEIGHT * base) / (used.length + WEIGHT) : base;

  const cycle = Number.isInteger(task.metricsCycle) ? task.metricsCycle : 1;
  let mine = task.timings.filter((s) => (s.meta?.cycle ?? 1) === cycle);
  // Only this request's work counts, not what the first run already spent.
  const since = request ? mine.findLast((s) => s.kind === 'phase' && s.name === 'triage') : null;
  if (since) mine = mine.filter((s) => s.startedAt >= since.startedAt);
  const prUsual = median(used.map((h) => h.prMs)) ?? PR_MS;
  const extra = optional.reduce((a, name) => a + (median(used.map((h) => h.extra?.[name]).filter((v) => v > 0)) ?? EXTRA_MS[name]), 0);
  const usual = request ? Math.max(MIN, typical - prUsual) : typical + extra;
  // The open span has no length yet: `workOf` counts it up to now.
  const spent = untilPr(workOf({ timings: mine }).byPhase);
  let remaining = usual - spent;
  if (open === 'pr') {
    const started = mine.findLast((s) => s.kind === 'phase' && s.name === 'pr' && s.endedAt == null);
    remaining = prUsual - (now - Date.parse(started.startedAt));
    out.over = remaining < 0;
  } else if (remaining < 0) {
    out.over = true;
    const longer = used.filter((h) => h.ms + extra > spent).map((h) => h.ms + extra - spent);
    remaining = longer.length >= 3 ? median(longer) : Math.min(spent, usual) / 2;
  }
  // The plan's own figure covers only the pieces running now, so it can only
  // say there is more left than the history thought, never less.
  if (open === 'fixing' && planMs != null) remaining = Math.max(remaining, planMs + (request ? 0 : prUsual));
  out.remainingMs = Math.max(MIN, Math.round(remaining));
  return out;
}
