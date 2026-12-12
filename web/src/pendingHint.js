// A rule of phrases, no model, that guesses whether a message of Claude's is
// waiting for something from you. It only guides the colour of the «Responder»
// button (amber when it probably is, grey when it probably is not): being wrong
// costs a shade of colour, never an action. Spanish and English.

/** A word boundary that also holds for accented letters, which `\b` does not. */
const START = '(?<![\\p{L}\\p{N}_])';
const END = '(?![\\p{L}\\p{N}_])';

/** A request for something from you: «dime», «confírmame», «let me know», «should I». */
const ASK = new RegExp(`${START}(d[ií]me(lo|la)?|me dices|me avisas|av[ií]same|me cuentas|conf[ií]rmame|ind[ií]came|m[aá]ndame|pega aqu[ií]|let me know|tell me (which|if|whether|when|what|how)|should i${END}|shall i${END}|(do you )?want me to|would you like|which (one|option) do you)`, 'iu'); // i18n-ok: phrases to look for in what Claude wrote, not interface text

/** The message says it is the other side's turn: «tu aprobación», «espero tu», «tú decides», «up to you». */
const WAIT = new RegExp(`(tu (visto bueno|aprobaci[oó]n|decisi[oó]n|elecci[oó]n|confirmaci[oó]n|respuesta|revisi[oó]n)|decisi[oó]n tuya|cuando (lo |la |los |las )?apruebes|esper(o|ando) tu|te espero|solo t[uú] puedes|pendiente(s)? (tuyo|de ti|de tu)|t[uú] decides|queda(n)? .{0,30}tuy[ao]s?|waiting (for|on) you|your (call|approval|decision|go-ahead|sign-off)|needs? your|up to you)`, 'iu');

/** The message says there is nothing to ask: it wins over everything else. */
const NOTHING = /no necesito nada de ti|no hay nada pendiente|nothing (is )?needed from you|nothing (is )?pending/i;

/** How much of the end of a text is looked at for a closing question. */
const WINDOW = 320;

/** A text without its fenced code, which is not a question to you even when it has a `?`. */
const withoutCode = (text) => text.replace(/```[\s\S]*?(```|$)/g, '\n');

/** A real line with a `?` near the end of the text; headings and table rows do not count. */
function closingQuestion(text) {
  const tail = withoutCode(text).slice(-WINDOW);
  return tail.split('\n').some((line) => {
    const l = line.trim();
    return l && !l.startsWith('#') && !l.startsWith('|') && l.includes('?');
  });
}

/**
 * Whether `text` (what Claude wrote, and what it said aloud when there is
 * such a thing) probably leaves something pending for you. Courtesy offers
 * («si quieres, también…») do not count.
 *
 * @param {string|string[]} text one text, or the written and the spoken ones.
 */
export function probablyAsks(text) {
  const parts = (Array.isArray(text) ? text : [text]).map((p) => String(p ?? '')).filter(Boolean);
  if (!parts.length) return false;
  const all = parts.join('\n');
  if (NOTHING.test(all)) return false;
  return parts.some(closingQuestion) || ASK.test(all) || WAIT.test(all);
}
