/**
 * Finished tasks arrive reduced (`slim: true`) in the snapshot; whatever is
 * open on screen needs them whole. This asks for those, one request per task
 * at a time. No React here, so the node tests can import it.
 *
 * Three shapes of a task on this board:
 *  - full: as the server's `publicTask` makes it (every live `task` message);
 *  - `slim`: from a snapshot, with stubs; a panel waits instead of drawing it;
 *  - `stale`: full, but a later snapshot only brought a stub of it (a
 *    reconnection). It stays on screen, with a draft being typed in it, while
 *    the fresh copy comes.
 */
import { authHeaders } from './token.js';
import { readText, whileMoving } from './loadGuard.js';
import { taskKey } from './taskKey.js';
import { seqEpoch } from './taskSeq.js';

/**
 * The whole task: `{ task, seq }`. Slow is fine while bytes keep coming. The
 * message of an error is the board's own, or a key of `t.app.hydrate.reasons`.
 */
export async function fetchTask(project, issue, { idleMs } = {}) {
  let res;
  let text;
  try {
    await whileMoving(async (signal, moved) => {
      res = await fetch(`/api/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(issue)}`, { headers: authHeaders(), signal });
      moved();
      text = await readText(res, moved);
    }, { idleMs });
  } catch (e) {
    // Of a refusal, the status is enough.
    if (!res || res.ok) throw new Error(e.timeout ? 'timeout' : 'cut', { cause: e });
  }
  let data = null;
  try { data = JSON.parse(text); } catch { /* told below */ }
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  if (!data?.task || data.task.slim) throw new Error('unreadable');
  return data;
}

export const needsHydration = (task) => Boolean(task && (task.slim || task.stale));

// What a slim task lacks or carries as a stub (`server/src/slimtask.js`).
const KEPT = ['phaseModels', 'branchStatus', 'lastLine', 'workPlan', 'existingWork', 'timing'];

// A chat's live state that its stub leaves out: a task is only reduced once none
// of its chats has any (`isLive` in slimtask.js), so what was held is over.
const AT_REST = ['blocked', 'running', 'activity'];

/** The held chat with what its stub says now; an object in a stub may be partial, so the held one stays. */
function overlay(held, stub) {
  const out = { ...held };
  for (const [k, v] of Object.entries(stub)) {
    if (v !== null && typeof v === 'object') continue;
    if (v === true && held[k] !== null && typeof held[k] === 'object') continue;
    out[k] = v;
  }
  for (const k of AT_REST) if (k in out) out[k] = null;
  return out;
}

/** `slim` completed with what was held of the same task. A new chat waits for the fresh copy. */
export function keepWhileStale(held, slim) {
  const out = { ...slim, stale: true };
  delete out.slim;
  for (const k of KEPT) if (held[k] !== undefined) out[k] = held[k];
  if (Array.isArray(held.chats)) {
    const stubs = new Map((slim.chats ?? []).map((c) => [c.id, c]));
    out.chats = held.chats.filter((c) => stubs.has(c.id)).map((c) => overlay(c, stubs.get(c.id)));
  }
  return out;
}

/** The tasks of a snapshot, keeping whole the ones on screen that it brings slim. */
export function applySnapshot(prev, next, wanted) {
  if (!wanted.size) return next;
  const held = new Map(prev.filter((t) => !t.slim && wanted.has(taskKey(t))).map((t) => [taskKey(t), t]));
  return next.map((t) => (t.slim && held.has(taskKey(t)) ? keepWhileStale(held.get(taskKey(t)), t) : t));
}

/**
 * @param fetchOne  `(project, issue) => Promise<{ task, seq }>`
 * @param accept    `(key, seq) => boolean`: false when a newer copy is already held
 * @param apply     `(key, task)`: puts the full task on the board
 * @param onErrors  a fresh `Map` of key -> message whenever it changes
 */
export function createHydrator({ fetchOne = fetchTask, accept, apply, onErrors = () => {} }) {
  let tasks = [];
  let wanted = new Set();
  const inflight = new Map(); // key -> promise
  // key -> { task, message }. A failure belongs to the very object it was asked
  // for: it is asked again when a newer one arrives, on «Retry», or when the
  // panel is opened again — never by itself.
  const failed = new Map();
  const refused = new WeakSet(); // tasks whose answer was already turned down once
  const report = () => onErrors(new Map([...failed].map(([k, f]) => [k, f.message])));
  const held = (key) => tasks.find((t) => taskKey(t) === key);
  const fail = (key, task, e) => { failed.set(key, { task, message: e.message }); report(); };

  const load = (task) => {
    const key = taskKey(task);
    if (inflight.has(key)) return inflight.get(key);
    if (failed.delete(key)) report();
    const epoch = seqEpoch();
    const run = (async () => {
      try {
        const { task: full, seq } = await fetchOne(task.project, task.issue);
        inflight.delete(key);
        // Asked for before the numbering started over (a reconnection, maybe to a
        // restarted board): its `seq` cannot be compared with what is held now.
        if (epoch === seqEpoch() && accept(key, seq)) { apply(key, full); return full; }
        // Something newer landed meanwhile. A full one settles it; a slim one is asked for again.
        const now = held(key);
        if (now === task) {
          // The newer copy is not in `tasks` yet (React has not committed it): the
          // `sync` it brings decides. Twice for the same object is not that.
          if (refused.has(task)) throw new Error('outdated answer'); // i18n-ok: never expected, and it must not loop
          refused.add(task);
          return now;
        }
        if (now && !needsHydration(now)) return now;
        if (now) return load(now);
        throw new Error('not found'); // i18n-ok: as the server words it
      } catch (e) {
        inflight.delete(key);
        if (!failed.has(key)) fail(key, held(key) ?? task, e);
        throw e;
      }
    })();
    inflight.set(key, run);
    return run;
  };

  return {
    /** The board as it is and what is open on it; asks for whatever is missing. */
    sync(nextTasks, nextWanted) {
      tasks = nextTasks;
      wanted = nextWanted;
      let changed = false;
      for (const [key, f] of [...failed]) {
        if (!wanted.has(key) || held(key) !== f.task) { failed.delete(key); changed = true; }
      }
      if (changed) report();
      if (!wanted.size) return;
      for (const task of tasks) {
        const key = taskKey(task);
        if (needsHydration(task) && wanted.has(key) && !failed.has(key)) load(task).catch(() => {});
      }
    },
    retry(key) {
      const task = held(key);
      if (needsHydration(task)) load(task).catch(() => {});
    },
  };
}
