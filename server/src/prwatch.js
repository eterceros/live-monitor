// Comments and reviews on open PRs, for every project, on screen or not. The
// poll cycle reads them only for the projects somebody is looking at and every
// several minutes; this asks GitHub, in one call per project, when each PR last
// moved, and reads only those that did.
import { store } from './store.js';
import { prActivity } from './github.js';
import { checkChangeRequests } from './pipeline.js';

const EVERY_MS = 150_000;
// Read anyway this often: an edit to a comment does not always move the PR's date.
const REREAD_MS = 30 * 60_000;

const WAITING = ['waiting_approval', 'ready'];

/** Test seam. */
export const watchHooks = {
  tasks: () => store.all(),
  activity: prActivity,
  check: checkChangeRequests,
  now: () => Date.now(),
};

/** key -> `{ stamp, at }` of the last full read. */
const seen = new Map();
export const forgetWatched = () => seen.clear();

let busy = false;

/** One look at every open PR. Never overlaps itself and never throws. Returns how many were read. */
export async function watchOnce() {
  if (busy) return 0;
  busy = true;
  let read = 0;
  try {
    const byProject = new Map();
    for (const task of watchHooks.tasks()) {
      if (!task.prNumber || task.unassigned || !WAITING.includes(task.state)) continue;
      if (!byProject.has(task.project)) byProject.set(task.project, []);
      byProject.get(task.project).push(task);
    }
    for (const [project, tasks] of byProject) {
      const keyOfTask = (t) => `${project}#${t.issue}`;
      let stamps;
      try {
        stamps = await watchHooks.activity(tasks.map((t) => ({ key: keyOfTask(t), pr: t.prNumber, issue: t.issue })), project);
      } catch (e) {
        console.warn(`pr watch: ${project}: ${e.message}`);
        continue;
      }
      for (const task of tasks) {
        const key = keyOfTask(task);
        const stamp = stamps.get(key);
        const last = seen.get(key);
        const now = watchHooks.now();
        if (stamp === undefined || (last?.stamp === stamp && now - last.at < REREAD_MS)) continue;
        try {
          await watchHooks.check(task);
          seen.set(key, { stamp, at: now });
          read += 1;
        } catch (e) {
          store.addLog(task, 'cr', `⚠️ could not read the PR reviews: ${e.message}`);
        }
      }
    }
  } catch (e) {
    console.warn(`pr watch: ${e?.message ?? e}`);
  } finally {
    busy = false;
  }
  return read;
}

export function startPrWatch() {
  const timer = setInterval(() => { watchOnce(); }, EVERY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
