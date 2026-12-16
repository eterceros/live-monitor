/**
 * What the «listen» buttons of the Browser QA and Demo panels read. Each field
 * is its own block, because the voice picks the language block by block
 * (`toUtterances` in voice.js): a step written in English under Spanish labels
 * is read with an English voice, and the label with the board's: what the
 * detection cannot place (a label is short) falls back to the board's
 * language, not the browser's (`DialogVoice boardLang`).
 *
 * Pure, so the tests read it as it is.
 */
const said = (s) => typeof s === 'string' && s.trim() !== '';
const keep = (blocks) => blocks.filter(said).map((s) => s.trim());

/** The verdict line in the board's language, then the run's own summary. */
export function verdictBlocks(verdictText, summary) {
  return keep([verdictText, summary]);
}

/** One step: what to do, «should show» and what is expected, then the run's note. */
export function stepBlocks(step, result, { expectLabel = '' } = {}) {
  if (!step) return [];
  return keep([step.what, said(step.expect) ? expectLabel : null, step.expect, result?.note]);
}

/** A scenario: its title, then every step of it, in order. */
export function scenarioBlocks(title, steps, byStep, labels = {}) {
  return keep([title, ...(steps ?? []).flatMap((s) => stepBlocks(s, byStep?.get?.(s.id), labels))]);
}

/**
 * The demo instructions split at their `## ` headings, so each section can be
 * listened to alone. A heading inside a fenced code block is code, not a
 * section. Whatever comes before the first heading is a section with no
 * title. Each `{ title, text }` keeps its markdown (`text` includes the
 * heading line), so the panel renders the same thing it rendered whole.
 */
export function demoSections(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/);
  const sections = [];
  let current = { title: '', lines: [] };
  // The open fence's character and length: as in CommonMark, it closes only
  // on a bare run of the same character at least as long («````» holds «```»).
  let fence = null;
  for (const line of lines) {
    const opener = /^\s*(`{3,}|~{3,})/.exec(line);
    if (opener) {
      if (!fence) fence = opener[1];
      else {
        const closer = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
        if (closer && closer[1][0] === fence[0] && closer[1].length >= fence.length) fence = null;
      }
    }
    const heading = !fence && !opener && /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      if (current.lines.some((l) => l.trim())) sections.push(current);
      current = { title: heading[1], lines: [line] };
    } else current.lines.push(line);
  }
  if (current.lines.some((l) => l.trim())) sections.push(current);
  return sections.map((s) => ({ title: s.title, text: s.lines.join('\n').trim() }));
}

/** A section's blocks: its title, then its body (the markdown is stripped by the voice). */
export function sectionBlocks(section) {
  if (!section) return [];
  const body = section.title ? section.text.split('\n').slice(1).join('\n') : section.text;
  return keep([section.title, body]);
}

/** The whole instructions, section by section. */
export function demoBlocks(markdown) {
  return demoSections(markdown).flatMap(sectionBlocks);
}
