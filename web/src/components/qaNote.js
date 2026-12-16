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

/**
 * Why the last Browser QA pass ended without results, as the panel shows it,
 * or `null`. The server keeps it on `task.qa.runError` once a pass from the
 * card has cleared the earlier results, so it survives a reload; the next pass
 * clears it. A known `code` reads in the person's language, with the server's
 * own line as the detail.
 *
 * @param {{ runError?: { code?: string|null, message?: string } }|null} qa
 * @param {Record<string, string>} errors `t.card.qa.errors`.
 * @returns {{ text: string, detail: string|null }|null}
 */
export function qaRunErrorOf(qa, errors) {
  const failed = qa?.runError;
  if (!failed) return null;
  const known = failed.code ? errors?.[failed.code] : null;
  return known ? { text: known, detail: failed.message || null } : { text: failed.message || '', detail: null };
}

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
