/**
 * A finished task as the snapshot sends it. Hundreds of them ride in every
 * first load, and all the page shows of one is its shortened card, its tick on
 * the map and its share of the figures. So the snapshot leaves out what only an
 * opened card or panel reads, and marks the task `slim`: the page then asks for
 * the whole one (`GET /api/projects/:project/tasks/:issue`) before opening it.
 *
 * Fields are taken out by name, so a new one goes through whole until somebody
 * has checked that no shortened card needs it. `changeRequests` stays whole on
 * purpose: the ❓ and the danger line read deep into it.
 */

/** Read only by an opened card or a panel. */
const PANEL_ONLY = ['phaseModels', 'branchStatus', 'lastLine', 'workPlan'];

/** The pipeline's own bookkeeping: no part of the page reads it, slim or not. */
const SERVER_ONLY = [
  'planSessionId', 'planVersion', 'fixedAt', 'demoAt', 'e2ePassedAt', 'classifiedAt', 'slotWaitSince',
  'metricsCycle', 'metricsCycleStartedAt', 'cycleStartedAt', 'demoMigrated', 'bodyCheckedForMode', 'prevState',
  'verification', 'owedCleanup', 'handledReviews', 'fixAttempts', 'lastError', 'logLength',
  'gaps', 'conflictRun',
];

const DROPPED = new Set([...PANEL_ONLY, ...SERVER_ONLY]);

/** Whether something moves on it or waits for a person: such a task is never reduced. */
const isLive = (t) => Boolean(
  t.chatBusy || t.running || t.pipelineRunning || t.stopping || t.pending || t.planning || t.moving || t.stack
  || t.qaBusy || t.demoBusy || t.creatingWorktree || t.awaitingYou?.length
  || t.chats?.some((c) => c.busy || c.pending || c.running || c.blocked),
);

/** What the chat button counts and the task's tab reads. */
const slimChat = ({ id, title, busy, pending, closedAt }) => ({ id, title, busy, pending, closedAt });

/** What the figures over finished tasks read (`recentDurations` in kpiView.js). */
const slimTiming = ({ workMs, byPhase, costUsd, reworked, failed }) => ({ workMs, byPhase, costUsd, reworked, failed });

/** The classifier's finds are the card's fallback: for the branch without `branch`, for the PRs without `prs`. */
function slimWork(t) {
  const work = {};
  if (t.branch == null && t.existingWork.branches?.length) work.branches = t.existingWork.branches;
  if (!t.prs?.length && t.existingWork.prs?.length) work.prs = t.existingWork.prs;
  return work;
}

/** `t` is what `publicTask` builds; it is never changed. Anything not finished and at rest comes back as it is. */
export function slimTask(t) {
  if (t?.state !== 'done' || isLive(t)) return t;
  const out = {};
  for (const [key, value] of Object.entries(t)) if (!DROPPED.has(key)) out[key] = value;
  if (t.chats) out.chats = t.chats.map(slimChat);
  if (t.timing) out.timing = slimTiming(t.timing);
  if (t.existingWork) out.existingWork = slimWork(t);
  out.slim = true;
  return out;
}
