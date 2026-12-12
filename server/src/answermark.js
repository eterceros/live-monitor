/**
 * The mark Claude opens a reply with when a message typed in the chat answered
 * the question it had asked with the dialog.
 *
 * The board cannot tell whether a loose line of text answers a question, and no
 * model or phrase rule guesses it: when a typed message releases a question
 * (`releaseQuestionForChat`), the message goes to Claude inside the release
 * itself, with the instruction to start its reply with this mark only if the
 * message answers the question. The board reads the mark, removes it, and the
 * card turns from «released» to «answered in the chat».
 *
 * Only at the start of the text, or right after a leading `<voz>…</voz>` (a
 * voice turn must open with the spoken summary). A mark anywhere else is not
 * the mark: it is left as written, because Claude may be quoting it.
 *
 * Pure functions.
 */

/** What Claude is told to write, exactly. */
export const ANSWER_MARK = '<respondida/>';

// The optional spoken summary first, then the mark, tolerant of case and of
// spaces inside the tag; the blank that follows the mark goes with it.
const MARK = /^(\s*(?:<voz>(?:(?!<\/voz>)[\s\S])*<\/voz>)?\s*)<\s*respondida\s*\/?\s*>\s*/i;

/**
 * The text without its leading mark, and whether it had one.
 *
 * @param {string} text what Claude said.
 * @returns {{ text: string, marked: boolean }}
 */
export function takeAnswerMark(text) {
  const s = String(text ?? '');
  const m = MARK.exec(s);
  if (!m) return { text: s, marked: false };
  const lead = m[1].trim();
  const rest = s.slice(m[0].length);
  if (!lead) return { text: rest, marked: true };
  return { text: rest ? `${lead}\n\n${rest}` : lead, marked: true };
}
