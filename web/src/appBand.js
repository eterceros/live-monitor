/**
 * The app band at the foot of every card, and the «N apps en marcha» cell of
 * the KPI strip: what a task's app (its stack, `task.stack`) is doing, read
 * once here so the card, the strip and the board count the same thing.
 *
 * Codes only, never words: the components pick the text in the user's language.
 *
 *   kind        what the band shows
 *   ----------  ----------------------------------------------------------
 *   running     solid green, port links, «Parar» (`partial`: some service
 *               does not answer yet)
 *   starting    green stripes, no button, as in the old stack box (`stopStack`
 *               does not wait for a start still in flight)
 *   stopping    grey stripes, no button
 *   error       red + triangle, the cause, «Parar stack»
 *   lost        the board restarted and lost the servers' handles (`lost`)
 *   stopFailed  a stop that left something running (`stopFailed`)
 *   stopped     «App parada» + «Iniciar app» (worktree, a stack, nothing up)
 *   null        no band: no worktree and nothing running, or no stack at all
 */

/** The band of one task, or null when it has none. */
export function appState(task) {
  const stack = task?.stack ?? null;
  if (stack) {
    const services = Object.values(stack.services ?? {});
    const base = { services, error: stack.error ?? null, canStop: stack.status !== 'starting' && stack.status !== 'stopping' };
    if (stack.status === 'running') {
      const up = services.filter((s) => s.healthy).length;
      return { ...base, kind: 'running', up, partial: services.length > 0 && up < services.length };
    }
    if (stack.status === 'starting' || stack.status === 'stopping') return { ...base, kind: stack.status };
    // `error`, and anything a newer server may send: never hidden, always stoppable.
    const kind = stack.lost ? 'lost' : stack.stopFailed ? 'stopFailed' : 'error';
    return { ...base, kind, canStop: true };
  }
  if (!task?.hasWorktree || task.hasStack === false) return null;
  return { kind: 'stopped', services: [], error: null, canStop: false, startBlocked: startBlocked(task) };
}

/**
 * Why «Iniciar app» cannot be pressed now, as a code the band turns into a
 * title, or null when it can. The same refusals as `startStack` on the server
 * (server/src/stack.js), so the button never sends what is turned down.
 */
export function startBlocked(task) {
  const m = task?.moving;
  if (m && (!m.error || m.step === 'chats')) return m.error ? 'moveHalfDone' : 'moving';
  if (task?.state === 'testing') return 'testing';
  return null;
}

/** Whether the band counts as «an app that needs a look»: red ones. */
export const isFailed = (kind) => kind === 'error' || kind === 'lost' || kind === 'stopFailed';

/**
 * The KPI cell's figures over a list of tasks: `items` (every task with a stack,
 * running first, then starting, failed, stopping) and the counts by kind.
 */
export function appSummary(tasks = []) {
  const ORDER = { running: 0, starting: 1, error: 2, lost: 2, stopFailed: 2, stopping: 3 };
  const items = [];
  for (const task of tasks) {
    const app = task?.stack ? appState(task) : null;
    if (app) items.push({ task, app });
  }
  items.sort((a, b) => (ORDER[a.app.kind] ?? 4) - (ORDER[b.app.kind] ?? 4));
  const count = (pred) => items.filter((x) => pred(x.app.kind)).length;
  return {
    items,
    running: count((k) => k === 'running'),
    starting: count((k) => k === 'starting'),
    stopping: count((k) => k === 'stopping'),
    failed: count(isFailed),
  };
}

/** The port the KPI cell shows for an app: the first service that answers, or null. */
export const answeringPort = (app) => app?.services?.find((s) => s.healthy)?.port ?? null;

/** How many tasks among `tasks` have an app serving: the badge of a hidden column. */
export const runningIn = (tasks = []) => tasks.filter((task) => task?.stack?.status === 'running').length;
