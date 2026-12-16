// What the Browser QA panel says about a running pass, from the `progress` of
// `GET …/qa`. Pure, so it is tested without a browser.

/** Stages whose step count means something: before them no step has been walked. */
const COUNTED = new Set(['explore', 'spec', 'verify', 'condense']);

/** Steps visited, not counting the one being checked: what the sections count too. */
function visitedCount({ seen, current, stepsSeen }) {
  return Array.isArray(seen) ? seen.filter((id) => id !== current).length : stepsSeen ?? 0;
}

/**
 * @param {{ stage: string, stages?: string[], stageIndex?: number, stepsTotal?: number,
 *   stepsSeen?: number, startedAt?: string|number, etaMs?: number|null }} progress
 * @param {{ now: number, seenAt: number }} clock `seenAt`: when this answer
 *   arrived, on the same clock as `now`; `etaMs` is what was left then.
 * @returns {{ stages: string[], current: number, steps: {seen: number, total: number}|null,
 *   elapsedMs: number|null, leftMs: number|null }}
 */
export function qaProgressView(progress, { now, seenAt }) {
  const stages = progress.stages?.length ? progress.stages : [progress.stage];
  const current = Number.isInteger(progress.stageIndex) ? progress.stageIndex : stages.indexOf(progress.stage);
  const total = progress.stepsTotal ?? 0;
  const steps = total > 0 && COUNTED.has(progress.stage)
    ? { seen: Math.min(visitedCount(progress), total), total }
    : null;
  const started = typeof progress.startedAt === 'number' ? progress.startedAt : Date.parse(progress.startedAt);
  // Whole seconds, and never negative: the server's clock may run ahead.
  const elapsedMs = Number.isFinite(started) ? Math.max(1, Math.floor((now - started) / 1000)) * 1000 : null;
  // A figure that has run out is no longer a figure.
  const left = progress.etaMs == null ? 0 : progress.etaMs - Math.max(0, now - seenAt);
  const leftMs = left > 0 ? Math.max(1, Math.round(left / 1000)) * 1000 : null;
  return { stages, current, steps, elapsedMs, leftMs };
}

/**
 * Where the running pass is, step by step, or `null` when the server sends no
 * list of seen steps (then nothing is marked). «Visited» is only that: whether
 * it passed is known when the pass ends.
 *
 * @param {{ seen?: string[], current?: string|null }|null|undefined} progress
 * @returns {((id: string) => 'pending'|'checking'|'visited')|null}
 */
export function qaStepStates(progress) {
  if (!Array.isArray(progress?.seen)) return null;
  const seen = new Set(progress.seen);
  return (id) => (id === progress.current ? 'checking' : seen.has(id) ? 'visited' : 'pending');
}
