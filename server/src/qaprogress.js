/**
 * How far a Browser QA pass has got, as `GET …/qa` serves it (`progress`).
 *
 * In memory on `task.qaProgress`, only while a pass is in flight: it is read
 * from what the pass and its session are doing, never asked of the model.
 * Leaf module: it imports nothing of the board.
 */

export const QA_STAGES = ['stack', 'plan', 'explore', 'spec', 'verify', 'condense'];

/** The time each pass in flight was expected to take in all, from the history. */
const estimates = new WeakMap(); // task -> { perStepMs, runId }

/** Median time per step of the earlier pass/fail Browser QA runs, or null. */
export function stepMedianMs(runs, excludeId = null) {
  const each = (Array.isArray(runs) ? runs : [])
    .filter((r) => r.kind === 'qa' && r.id !== excludeId && r.endedAt && ['pass', 'fail'].includes(r.outcome))
    .map((r) => {
      const steps = (r.counts?.passed ?? 0) + (r.counts?.failed ?? 0) + (r.counts?.unverified ?? 0);
      return steps ? (Date.parse(r.endedAt) - Date.parse(r.startedAt)) / steps : NaN;
    })
    .filter((ms) => Number.isFinite(ms) && ms > 0)
    .sort((a, b) => a - b);
  if (!each.length) return null;
  const mid = Math.floor(each.length / 2);
  return each.length % 2 ? each[mid] : (each[mid - 1] + each[mid]) / 2;
}

/** The run id of the pass in flight, or null. */
export const progressRunId = (task) => (task.qaProgress ? estimates.get(task)?.runId ?? null : null);

/** What is left now of the estimate, or null without history. */
function leftMs(task, progress, now) {
  const perStepMs = estimates.get(task)?.perStepMs;
  if (perStepMs == null || !progress.stepsTotal) return null;
  return Math.max(0, Math.round(perStepMs * progress.stepsTotal - (now - Date.parse(progress.startedAt))));
}

/** The progress of the pass in flight, its `etaMs` as of now; null when none. */
export function progressOf(task, now = Date.now()) {
  const p = task.qaProgress;
  return p ? { ...p, etaMs: leftMs(task, p, now) } : null;
}

/**
 * The writer of one pass. The stage only moves forward and `stepsSeen` never
 * goes down; `onChange` is called when something did change.
 */
export function trackProgress(task, { runId = null, stepsTotal = 0, onChange = () => {} } = {}) {
  let ids = [];
  const write = (patch) => {
    const now = Date.now();
    const next = { ...task.qaProgress, ...patch, at: new Date(now).toISOString() };
    next.etaMs = leftMs(task, next, now);
    task.qaProgress = next;
    onChange();
  };
  const to = (stage) => {
    const stageIndex = QA_STAGES.indexOf(stage);
    if (!task.qaProgress || stageIndex <= task.qaProgress.stageIndex) return;
    // Past the live walk no step is being checked; it stays in `seen`.
    write({ stage, stageIndex, ...(stageIndex > QA_STAGES.indexOf('explore') ? { current: null } : {}) });
  };

  estimates.set(task, { perStepMs: stepMedianMs(task.runs, runId), runId });
  write({ stage: QA_STAGES[0], stageIndex: 0, stages: [...QA_STAGES], stepsTotal, stepsSeen: 0, seen: [], current: null, startedAt: new Date().toISOString() });

  return {
    to,
    /** The plan is known: how many steps, which were proven before, which are walked now. */
    plan({ total, carriedIds, freshIds }) {
      ids = freshIds;
      const seen = [...new Set([...carriedIds, ...task.qaProgress.seen])];
      write({ stepsTotal: total, seen, stepsSeen: seen.length });
    },
    /** One event of the run session (`claude.js` `onEvent`). */
    see(ev) {
      if (ev?.kind !== 'tool' || !task.qaProgress) return;
      const args = ev.args ?? {};
      if (/browser_/.test(ev.name)) {
        to('explore');
        if (/browser_take_screenshot$/.test(ev.name)) {
          const file = String(args.filename ?? '').split(/[\\/]/).pop().toLowerCase();
          const id = ids.find((x) => {
            const low = String(x).toLowerCase();
            return file.startsWith(low) && !/[a-z0-9]/.test(file.charAt(low.length));
          });
          if (id === undefined) return;
          const { seen, current, stage } = task.qaProgress;
          const next = seen.includes(id) ? seen : [...seen, id];
          const now = stage === 'explore' ? id : null;
          if (next !== seen || now !== current) write({ current: now, seen: next, stepsSeen: next.length });
        }
      } else if (['Write', 'Edit'].includes(ev.name) && /(^|[\\/])qa\.spec\.ts$/.test(String(args.file_path ?? ''))) {
        to('spec');
      } else if (ev.name === 'Bash' && /\bplaywright(\.cmd)?\s+test\b/.test(String(args.command ?? ''))) {
        to('verify');
      }
    },
    end() {
      delete task.qaProgress;
      estimates.delete(task);
      onChange();
    },
  };
}
