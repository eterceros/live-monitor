/**
 * Which note the Browser QA panel puts under a stored «no UI», as the key of
 * `t.card.qa`, or `null` for none. Pure, so it is tested without a browser.
 *
 * - The triage was never told of servers to run (`triageCouldTell === false`):
 *   its «no UI» says nothing about the issue — «it could not check», forced or not.
 * - Forced: «it runs anyway», but not right under an error that says it did not.
 * - Otherwise the triage's own verdict.
 *
 * @param {{ ui?: boolean }|null} qa the task's `qa`.
 * @param {{ forced: boolean, triageCouldTell?: boolean, error?: unknown }} state
 * @returns {'noUiUnchecked'|'forcedNote'|'noUi'|null}
 */
export function qaNoteKey(qa, { forced, triageCouldTell, error }) {
  if (qa?.ui !== false) return null;
  if (triageCouldTell === false) return 'noUiUnchecked';
  if (forced) return error ? null : 'forcedNote';
  return 'noUi';
}

/** Codes whose translated text leaves the server's English line nothing to add. */
const SAYS_IT_ALL = new Set(['qa_stopped']);

/**
 * Why the last Browser QA pass ended without results, as the panel shows it,
 * or `null`. The server keeps it on `task.qa.runError` once a pass from the
 * card has cleared the earlier results, so it survives a reload; the next pass
 * clears it. A known `code` reads in the person's language, with the server's
 * own line as the detail, unless that line only repeats it (`SAYS_IT_ALL`).
 *
 * @param {{ runError?: { code?: string|null, message?: string } }|null} qa
 * @param {Record<string, string>} errors `t.card.qa.errors`.
 * @returns {{ text: string, detail: string|null }|null}
 */
export function qaRunErrorOf(qa, errors) {
  const failed = qa?.runError;
  if (!failed) return null;
  const known = failed.code ? errors?.[failed.code] : null;
  const detail = SAYS_IT_ALL.has(failed.code) ? null : failed.message || null;
  return known ? { text: known, detail } : { text: failed.message || '', detail: null };
}

/**
 * What the panel says when «Stop» is refused. Never the server's own line: a
 * refusal with no translated code gets the general text.
 *
 * @param {{ data?: { code?: string } }} refusal what `api.stopQa` threw.
 * @param {Record<string, string>} errors `t.card.qa.errors`.
 * @param {string} fallback `t.card.qa.stopFailed`.
 */
export function qaStopErrorOf(refusal, errors, fallback) {
  return errors?.[refusal?.data?.code] ?? fallback;
}

/** How long a refused «Stop» stays on screen. */
export const STOP_ERROR_MS = 15_000;

/**
 * What the panel keeps of `task.qa` the moment a pass is clicked: what the
 * server keeps (`manualQaRecord` in `server/src/qa.js`), so the earlier
 * results do not linger until the next poll.
 */
export function qaClearedForRun(qa) {
  const kept = {};
  for (const key of ['initial', 'ui', 'triageStack']) if (qa?.[key] !== undefined) kept[key] = qa[key];
  return kept;
}

/**
 * What a poll brings, as the panel shows it while a pass it started is on its
 * way. The click hides the earlier results at once (`qaClearedForRun`), but
 * the server only clears them when the pass gets going — on a slow remote
 * runner, several polls later — and a poll in between would put them back on
 * screen as if they were this pass's. So while `staleRunId` is set (the
 * `runId` on screen at the click, `null` if it had none), a `qa` still
 * carrying that run is shown cleared. A different `runId` is the new pass:
 * shown as it is. `staleRunId === undefined` means nothing is hidden: the
 * panel sets it back once the click's request ends, so a refused click gets
 * the earlier results back, since nothing was deleted.
 *
 * @param {{ qa?: object|null }|null} info the answer of `GET …/qa`.
 * @param {string|null|undefined} staleRunId
 */
export function qaShownFromPoll(info, staleRunId) {
  if (staleRunId === undefined || !info?.qa) return info;
  if ((info.qa.runId ?? null) !== staleRunId) return info;
  return { ...info, qa: qaClearedForRun(info.qa) };
}
