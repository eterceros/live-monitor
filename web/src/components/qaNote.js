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
