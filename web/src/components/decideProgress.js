// What the decision window says about a proposal still being prepared, from
// `proposal.progress`. Pure, so it is tested without a browser.
import { formatMs } from '../metricsView.js';

export const PROPOSAL_STAGES = ['queued', 'changes', 'code', 'writing'];
/** Silence after which the person is offered to start over. */
export const STALL_MS = 90_000;
/** An estimate never says «almost done»: only the proposal itself does. */
const MAX_PERCENT = 95;

const seconds = (ms) => Math.max(1, Math.floor(ms / 1000)) * 1000;
/** Whole seconds: `formatMs` gives a decimal under ten. */
export const wholeTime = (ms) => (ms < 10_000 ? `${Math.round(ms / 1000)} s` : formatMs(ms));
const parse = (iso) => (iso ? Date.parse(iso) : NaN);

/**
 * @param {{ stage: string, queueAhead?: number, startedAt?: string, runningAt?: string|null, at?: string,
 *   filesRead?: number, sentAt?: string, activity?: {kind: string, target: string}|null, estimateMs?: number,
 *   estimateRough?: boolean }} progress
 * @param {{ now: number, seenAt: number, fresh?: boolean, floor?: number,
 *   elapsedFloor?: number, skew?: number|null }} clock
 *   `seenAt`: when this `at` arrived, on the same clock as `now`. `fresh`: it
 *   arrived while we were watching, so it also measures the gap between the two
 *   clocks. `floor` and `elapsedFloor`: the percentage and the time already
 *   shown. `skew`: the gap as measured from the board's `sentAt` (`boardClock.js`);
 *   without it, it is guessed from `at`.
 */
export function proposalProgressView(progress, { now, seenAt, fresh = false, floor = 0, elapsedFloor = 0, skew: measured = null }) {
  const current = Math.max(0, PROPOSAL_STAGES.indexOf(progress.stage));
  const queued = progress.stage === 'queued';
  const at = parse(progress.at);
  // How far this clock is ahead of the board's. An answer that was already there
  // may be old, so it only tells when the board is ahead (`at` in the future).
  const gap = Number.isFinite(at) ? seenAt - at : 0;
  const skew = measured ?? (fresh ? gap : Math.min(0, gap));
  const since = (iso) => {
    const from = parse(iso);
    return Number.isFinite(from) ? Math.max(0, now - skew - from) : null;
  };

  const elapsed = since(progress.startedAt);
  const running = queued ? null : since(progress.runningAt);
  const estimate = progress.estimateMs > 0 ? progress.estimateMs : null;
  const known = running != null && estimate != null;
  const percent = known ? Math.max(floor, Math.min(MAX_PERCENT, Math.floor((running / estimate) * 100))) : null;
  const over = known && running >= estimate;
  // With no measured gap, an update seen arriving times the silence on this clock alone.
  const idle = measured == null && fresh ? Math.max(0, now - seenAt) : since(progress.at);

  return {
    stages: PROPOSAL_STAGES,
    current,
    queueAhead: queued ? Math.max(0, progress.queueAhead ?? 0) : 0,
    elapsedMs: elapsed == null ? null : Math.max(elapsedFloor, seconds(elapsed)),
    percent,
    leftMs: known && !over ? seconds(estimate - running) : null,
    over,
    rough: known && Boolean(progress.estimateRough),
    // Waiting in the queue is silent by nature, and starting over would lose the place.
    stalled: !queued && idle != null && idle >= STALL_MS,
    filesRead: progress.filesRead ?? 0,
    activity: queued ? null : progress.activity ?? null,
  };
}
