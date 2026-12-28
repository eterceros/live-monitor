/**
 * The shape of a pull request body, checked before it is published.
 *
 * The body used to be assembled by the board from the issue and the commits;
 * now an agent writes it, which is the only way it can say what the change
 * actually does — and also the only way it can drift. Whether it may carry
 * images or video depends on what the project or a person asked, so that rule
 * lives in the prompt (`pr-body.md`) and is not checked here.
 *
 * So this module checks the frame, not the prose, and only what holds for any
 * format: that the body is not empty, that it closes its issue outside code,
 * and that its code fences are balanced — an unterminated ```mermaid swallows
 * the rest of the document into a grey box, and the body looks fine in the
 * editor that wrote it. What a body must look like is the project's call (its
 * own rules, then its PR template, then `DEFAULT_PR_HEADINGS`);
 * `structureProblems` compares against those headings and is a soft check.
 *
 * Language is not checked here. `publishProblems` in language.js is the gate
 * for that, it runs downstream on everything published, and duplicating it
 * would mean two answers to the same question.
 *
 * The problems come back in Spanish even though the body is English: they are
 * read on the board's log and handed back to a session whose instructions are
 * Spanish.
 */

import { markupProblems, publishProblems, quoteProperNouns } from './language.js';

/** The cap the board puts on a PR body, the same one `createDraftPr` enforces. */
const PR_BODY_MAX = 60_000;

/**
 * The structure of a body when the project states nothing: the board's own
 * format. Same shape `structureProblems` takes from a template: `{level, title}`.
 */
export const DEFAULT_PR_HEADINGS = Object.freeze([
  { level: 2, title: 'At a glance: before vs. after' },
  { level: 2, title: 'Problem' },
  { level: 2, title: 'Fix' },
  { level: 2, title: 'Tests' },
].map((h) => Object.freeze(h)));

/** A markdown heading line, outside code. */
const HEADING = /^\s{0,3}#{1,6}\s/;

/** A fence line: three or more backticks, plus whatever info string follows. */
const FENCE = /^\s{0,3}(`{3,})(.*)$/;

/** The keywords GitHub accepts to close an issue from a body. */
const CLOSES = '(?:clos(?:e|es|ed)|fix(?:es|ed)?|resolv(?:e|es|ed))';

/**
 * Reads a markdown document once: its headings, and whether a fence was left
 * open. Shared with planbrief.js, which needs the same two answers about a
 * different document and must not grow a second idea of what a heading is.
 *
 * Three things it gets right that a regex over the whole text does not:
 *
 * - HTML comments are blanked out first. `<!-- keep this -->` is how a PR
 *   template is written, and the headings inside one are not the document's.
 *   They are replaced line for line, so every index still points where it did.
 * - A `# build the image` inside a ```bash block is a shell comment.
 * - An opening fence cannot carry a backtick in its info string (CommonMark),
 *   so a line quoting ```` ```rust ```` inline does not open a block that then
 *   reads as never closed.
 */
export function scanMarkdown(raw) {
  const text = String(raw ?? '').replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ''));
  const lines = text.split(/\r?\n/);
  const headings = [];
  const prose = [];         // the lines that are not inside a fence (fence lines included in neither)
  let open = null;          // length of the backtick run that opened the fence

  lines.forEach((line, index) => {
    const fence = FENCE.exec(line);
    if (fence) {
      const ticks = fence[1].length;
      const info = fence[2];
      if (open === null) {
        if (!info.includes('`')) open = ticks;
      } else if (ticks >= open && !info.trim()) {
        // A closing fence is at least as long as the opening one and carries
        // no info string; anything else is a line of backticks inside code.
        open = null;
      }
      prose.push('');
      return;
    }
    prose.push(open === null ? line : '');
    if (open === null && HEADING.test(line)) headings.push({ title: line.trim(), index });
  });

  return { text, lines, headings, prose: prose.join('\n'), unclosed: open !== null };
}

/**
 * Why this body cannot be published, as a list of reasons. Empty means it may
 * go out.
 *
 * `issueNumber` is what the body must close. When it is missing or not a
 * number the check is skipped rather than guessed: the board knows the issue
 * of every task it publishes for, and a caller that does not is not in a
 * position to have the body rejected over it.
 */
export function prBodyProblems(body, issueNumber) {
  const problems = [];
  if (!String(body ?? '').trim()) return ['el cuerpo está vacío'];

  const { prose, unclosed } = scanMarkdown(body);
  const number = Number(issueNumber);
  if (Number.isInteger(number) && number > 0) {
    // GitHub reads the keyword without caring about case, and closes on
    // `Fixes` and `Resolves` too: rejecting those is a redraft that buys
    // nothing. What is checked is that the issue really gets closed.
    if (!new RegExp(`${CLOSES}\\s+#${number}(?!\\d)`, 'i').test(prose)) {
      problems.push(`no dice \`Closes #${number}\`, así que el PR no cerrará la issue:`
        + ` añade una línea propia con exactamente \`Closes #${number}\` (donde el formato enlace el issue, o al final del cuerpo; siempre fuera de bloques de código)`);
    }
  }

  if (unclosed) {
    problems.push('hay una valla de código ``` abierta y sin cerrar: el resto del cuerpo se traga en un bloque');
  }

  return problems;
}

/**
 * The body with a `Closes #N` line, appended when the body does not already
 * close that issue (any keyword GitHub accepts counts, exactly as in
 * `prBodyProblems`). A missing or non-numeric issue leaves the body alone.
 */
export function ensureClosesLine(body, issueNumber) {
  const original = String(body ?? '');
  const number = Number(issueNumber);
  if (!Number.isInteger(number) || number <= 0) return original;
  const { prose } = scanMarkdown(original);
  if (new RegExp(`${CLOSES}\\s+#${number}(?!\\d)`, 'i').test(prose)) return original;
  // A template's own empty slot (`- Closes #`) is filled in place instead of
  // leaving it blank and adding a second line at the end.
  const lines = original.split('\n');
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const f = /^\s*(```+|~~~+)/.exec(lines[i]);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const slot = new RegExp(`^(\\s*(?:[-*+]\\s+)?(?:\\[[ xX]\\]\\s+)?${CLOSES}\\s+)#[ \\t]*(\\r?)$`, 'i').exec(lines[i]);
    if (slot) {
      lines[i] = `${slot[1]}#${number}${slot[2]}`;
      return lines.join('\n');
    }
  }
  const trimmed = original.replace(/\s+$/, '');
  return `${trimmed}${trimmed ? '\n\n' : ''}Closes #${number}\n`;
}

/**
 * How a session labels text it writes to the person instead of to the PR:
 * «Notes for you», «Note (not part of the PR body)», «Outside the PR body», and
 * the same in Spanish. Only a label counts, at the start of its paragraph and
 * closed by punctuation or the end of the line: «Notes for reviewers», «Not
 * part of this PR: …» and a sentence that mentions the PR body are PR content.
 */
const NOTE_WORD = '(?:(?:some|a few|additional|unas|algunas)\\s+)?(?:notes?|comments?|remarks?|notas?|comentarios?|observaciones)';
const FOR_YOU = '(?:for you|to you|para ti|para usted)';
const NOT_BODY = '(?:(?:outside(?: of)?|not (?:a )?part of|not in|not for|separate from)\\s+(?:the |this )?(?:PR|pull request)(?:\'s)? (?:body|description|text)'
  + '|(?:fuera|aparte) del cuerpo(?: del (?:PR|pull request))?|no (?:es|son|forma|forman) parte del cuerpo(?: del (?:PR|pull request))?)';
const GAP = '[\\s,:;(\\u2013\\u2014-]*';
const READER_NOTE = new RegExp(
  `^(?:${NOTE_WORD}${GAP}(?:${FOR_YOU}(?:${GAP}${NOT_BODY})?|${NOT_BODY})|${NOT_BODY})\\s*(?:$|[,:;.()\\u2013\\u2014-])`,
  'i',
);
const RULE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const headingLevel = (line) => /^\s{0,3}(#{1,6})\s/.exec(line)?.[1].length ?? 0;

/** The lines before `at`, without the blank lines and the `---` that led to it. */
function linesBefore(lines, at) {
  let end = at;
  while (end > 0 && (!lines[end - 1].trim() || RULE.test(lines[end - 1].trimEnd()))) end -= 1;
  return lines.slice(0, end).join('\n');
}

/**
 * Splits off the notes a session left for the person after the PR body. `notes`
 * is null when there are none. When sections of the PR may follow the notes,
 * where they end is a guess: nothing is cut and `inside` is true, for the
 * caller to ask again.
 */
export function splitReaderNotes(body) {
  const original = String(body ?? '');
  const prose = scanMarkdown(original).prose.split('\n');
  const at = prose.findIndex((line, i) => (i === 0 || !prose[i - 1].trim() || RULE.test(prose[i - 1]))
    && READER_NOTE.test(line.trim().replace(/^[#>\s]+/, '').replace(/[*_]/g, '').trim()));
  if (at < 0) return { body: original, notes: null, inside: false };
  const level = headingLevel(prose[at]);
  const more = prose.slice(at + 1).some((line) => {
    const l = headingLevel(line);
    return l > 0 && (!level || l <= level);
  });
  const lines = original.split(/\r?\n/);
  const notes = lines.slice(at).join('\n').trim();
  return more ? { body: original, notes, inside: true } : { body: linesBefore(lines, at), notes, inside: false };
}

/** Lines that belong after the closing one: links to other issues and git trailers. */
const TRAILER = new RegExp(`^\\s*(?:[-*+]\\s+)?(?:${CLOSES}|refs?|references|related(?: to)?|part of|depends on|see also)\\s*:?\\s+(?:[\\w./-]*#\\d+|https?://\\S+)|^\\s*[\\w-]+-by:\\s`, 'i');

/**
 * Splits off what follows the closing line in the board's default format, where
 * that line is the last one. A tail with a heading is a section of the PR and
 * stays, and so do trailers. `tail` is null when nothing is out of place.
 */
export function splitAfterCloses(body, issueNumber) {
  const original = String(body ?? '');
  const lines = original.split(/\r?\n/);
  const prose = scanMarkdown(original).prose.split('\n');
  const closing = new RegExp(`^\\s*${CLOSES}\\s+#${Number(issueNumber)}\\s*\\.?\\s*$`, 'i');
  const last = prose.findLastIndex((line) => closing.test(line));
  if (last < 0 || prose.slice(last + 1).some((line) => headingLevel(line))) return { body: original, tail: null };
  const at = lines.findIndex((line, i) => i > last && line.trim() && !RULE.test(line) && !TRAILER.test(line));
  if (at < 0) return { body: original, tail: null };
  return { body: linesBefore(lines, at), tail: lines.slice(at).join('\n').trim() };
}

const normalizeTitle = (t) => String(t ?? '')
  .toLowerCase().replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().replace(/[\s.:;,!?-]+$/, '');

/** How many of `expected` appear in `found`, in order and at the same level. */
function matchedPrefix(found, expected) {
  let at = 0;
  let matched = 0;
  for (const want of expected) {
    const key = normalizeTitle(want.title);
    let i = at;
    while (i < found.length && !(found[i].level === want.level && found[i].key === key)) i += 1;
    if (i >= found.length) break;
    matched += 1;
    at = i + 1;
  }
  return matched;
}

/**
 * Whether the body follows the structure that applies, as a list of reasons
 * (empty means it does). This is a SOFT check: the caller asks the agent once
 * more and then publishes anyway, because a rule the project states explicitly
 * may depart from its own template and the board cannot know.
 *
 * `headingSets` is a list of candidate structures, each a list of
 * `{level, title}`: one per PR template, or just `[DEFAULT_PR_HEADINGS]`. The
 * body passes when it matches ANY set: its headings contain the set's, in the
 * same order and at the same level, comparing titles without case, emphasis or
 * trailing punctuation. Extra headings are fine. Empty or missing sets fall
 * back to the default format; a set with no headings places no demand.
 */
export function structureProblems(body, headingSets) {
  const given = (Array.isArray(headingSets) ? headingSets : []).filter(Array.isArray);
  const sets = given.length ? given : [DEFAULT_PR_HEADINGS];
  if (sets.some((set) => set.length === 0)) return [];

  const { headings } = scanMarkdown(body);
  const found = headings.map(({ title }) => {
    const m = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(title);
    return { level: m ? m[1].length : 0, key: normalizeTitle(m ? m[2].replace(/\s#+\s*$/, '') : title) };
  });

  let best = sets[0];
  let bestMatched = -1;
  for (const set of sets) {
    const matched = matchedPrefix(found, set);
    if (matched === set.length) return [];
    if (matched > bestMatched) { best = set; bestMatched = matched; }
  }

  const shape = best.map((h) => `${'#'.repeat(h.level)} ${h.title}`).join(' → ');
  const missing = best[bestMatched];
  return [`el cuerpo no sigue la estructura que aplica: sigue ${shape} (en ese orden y al mismo nivel; falta \`${'#'.repeat(missing.level)} ${missing.title}\`).`
    + ' Si una regla explícita del proyecto fija otras cabeceras, manda esa regla: mantén las suyas'];
}

/** What to tell the agent so it fixes the body without rewriting the work. */
export function prBodyComplaint(problems, { words = [] } = {}) {
  const list = Array.isArray(problems) ? problems : [problems];
  const named = (Array.isArray(words) ? words : [words]).filter(Boolean);
  // The gate only lists the vowels it found; without the words the model tends
  // to write the same body again.
  const wordsNote = named.length
    ? ` Las palabras rechazadas son: ${named.map((w) => `\`${w}\``).join(', ')}.`
      + ' Pon entre backticks los nombres de rol, los identificadores y cualquier término que no sea inglés'
      + ' (así: `Admisión`), o escríbelos en inglés cuando no sean un nombre propio.'
    : '';
  return `\n\nEl cuerpo del PR que escribiste no sirve todavía: ${list.join('; ')}.${wordsNote}`
    + ' Corrígelo y devuélvelo entero, con la estructura que pide el proyecto (su regla explícita o su plantilla de PR),'
    + ' cierra todas las vallas de código y deja `Closes #N` en una línea propia fuera de bloques de código.'
    + ' No rehagas el trabajo ni toques el código: sólo el texto.';
}

/** The longest triage summary worth publishing; a longer one is not a summary. */
const SUMMARY_MAX = 4000;

/** A closing keyword and what it closes: `#7`, `GH-7`, `owner/repo#7` or an issue URL. */
const CLOSING_REF = new RegExp(
  `\\b${CLOSES}\\s*:?\\s*(?:(?:#|GH-)(\\d+)|[\\w.-]+/[\\w.-]+#\\d+|https?://\\S+/issues/\\d+)`,
  'gi',
);

/** Whether GitHub could close an issue other than `issueNumber` over this text. */
const closesAnother = (text, issueNumber) => [...text.matchAll(CLOSING_REF)]
  .some(([, number]) => number === undefined || Number(number) !== Number(issueNumber));

/**
 * The body the board publishes when no agent-written body is usable: `Closes
 * #N` and the triage summary. That summary was never checked for GitHub, so it
 * goes down a ladder until a rung passes the same checks `createDraftPr`
 * applies, and the last rung depends on nothing the model wrote:
 *
 * - `summary`: the summary as it is;
 * - `quoted`: up to three accented proper nouns wrapped in backticks
 *   (`Admisión`, `Médico`); any other accented word skips this rung;
 * - `bare`: only `Closes #N`.
 *
 * In every language the summary first has to be sound, or the body is `bare`:
 * a string of at most `SUMMARY_MAX` characters (never cut: a cut can break the
 * markdown), with no closing keyword for another issue (merging would close
 * it; one inside code counts too), no `~~~` fence (`scanMarkdown` only follows
 * backtick ones) and no HTML, HTML comment or image. It is published in NFC.
 *
 * The verification note and the signature are the caller's: this returns the
 * body without them.
 */
export function fallbackPrBody({ issueNumber, summary, language = 'en' } = {}) {
  const bare = `Closes #${issueNumber}`;
  const text = typeof summary === 'string' ? summary.normalize('NFC').trim() : '';
  const sound = text && text.length <= SUMMARY_MAX
    && !closesAnother(text, issueNumber)
    && !/^ {0,3}~{3,}/m.test(text)
    && !markupProblems(text).length;
  if (!sound) return { body: bare, level: 'bare' };

  const withSummary = (s) => [bare, '', s].join('\n');
  const passes = (body) => !prBodyProblems(body, issueNumber).length
    && !publishProblems(body, { maxChars: PR_BODY_MAX, language }).length;
  if (passes(withSummary(text))) return { body: withSummary(text), level: 'summary' };
  const quoted = quoteProperNouns(text);
  if (quoted && passes(withSummary(quoted))) return { body: withSummary(quoted), level: 'quoted' };
  return { body: bare, level: 'bare' };
}
