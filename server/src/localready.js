/**
 * «Lista en local»: a finished task whose branch nobody has published yet.
 *
 * With the project's `localReady` setting on, a run stops before the draft PR:
 * nothing is pushed and no PR is opened until the person presses «Publicar PR».
 *
 * `task.localReady` is the mark of that, and the one thing every push site asks:
 * `{ at, publish, error }`. It is there from the moment the task comes to rest
 * until its PR exists. `publish` is the person's say-so: false while the task
 * rests, true from the click to the PR. A publication that fails, is stopped or
 * is cut by a restart takes it back: the task rests again, with `error` and its
 * button. Only a wait for the account's quota keeps it.
 *
 * Pure: no board imports, so the store can use it at boot.
 */

/** Whether this task's branch must not leave the machine: nobody has said «publish». */
export const isHeldLocal = (task) => Boolean(task?.localReady) && !task.localReady.publish && !task.prNumber;

/** Whether nothing of this cycle is published yet, said so or not. */
export const isUnpublished = (task) => Boolean(task?.localReady) && !task.prNumber;

/** Whether a publication the person ordered is going on (or parked on the quota). */
export const isPublishing = (task) => isUnpublished(task) && task.localReady.publish === true;

/** The person's say-so is taken back; the task goes back to waiting for it. */
export function withdrawPublish(task, error = null) {
  task.localReady = { at: task.localReady.at, publish: false, ...(error ? { error } : {}) };
}

/** Throws a 409 when something other than «Publicar PR» is about to publish the branch. */
export function assertNotHeldLocal(task, what) {
  if (!isHeldLocal(task)) return;
  throw Object.assign(
    new Error(`${what}: the task is ready but not published, and only «Publish PR» publishes it`),
    { status: 409, code: 'LOCAL_READY' },
  );
}

/**
 * The boot fix-up. A publication the restart cut goes back to waiting: the
 * button is there, and a branch already pushed (or a PR already open) is picked
 * up by the next click. One parked on the account's quota keeps its say-so.
 */
export function settleLocalReadyOnBoot(task) {
  if (task.prNumber) {
    delete task.localReady;
    if (task.state === 'local_ready') task.state = 'pr_draft';
    return;
  }
  if (task.state === 'local_ready') task.localReady ??= { at: task.updatedAt ?? new Date().toISOString(), publish: false };
  if (task.quotaPark) return;
  if (isPublishing(task)) {
    const stopped = task.errorCode === 'stopped';
    withdrawPublish(task, stopped ? null : 'The board restarted while the task was being published');
    Object.assign(task, { state: 'local_ready', error: null, errorCode: null, errorInfo: null });
  }
  if (task.state === 'local_ready') task.phase = null;
}

// `git`, its global options, then `push`; also inside `sh -c "…"`. Not `git stash push`.
const GIT_PUSH = /\bgit(?:\.exe)?["']?(?:\s+(?:-[cC]\s+(?:"[^"]*"|'[^']*'|[^\s"']+)|--?[\w-]+(?:=(?:"[^"]*"|'[^']*'|[^\s"']+))?))*\s+(?:push|send-pack)\b/;
const PR_CREATE = /\bgh(?:\.exe)?\b[^\n;&|]*\bpr\s+(?:create|new)\b/;
const PR_API = /\bgh(?:\.exe)?\b[^\n;&|]*\bapi\b[^\n;&|]*\/pulls\b(?!\/)[^\n;&|]*\s(?:-f|-F|--field|--raw-field|--input|(?:-X|--method)[\s=]*POST)/i;

/** Whether a shell line pushes a branch or opens a PR. A belt over the prompts, not a parser. */
export const publishesWork = (command) => {
  const line = String(command ?? '').replace(/\\\r?\n/g, ' ');
  return GIT_PUSH.test(line) || PR_CREATE.test(line) || PR_API.test(line);
};
