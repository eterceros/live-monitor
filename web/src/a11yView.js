/**
 * How the accessibility report is read: which plain explanation each axe-core
 * rule gets, and the words around a page or a place. Pure, so it is tested as
 * it is; the texts live in the `a11y` area of the catalogs.
 */

const FAMILIES = [
  ['contrast', /^(color-contrast|link-in-text-block)/],
  ['image', /(^|-)(image|img)(-redundant)?-alt$|^(area|object)-alt$/],
  ['keyboard', /^(tabindex|scrollable-region-focusable|nested-interactive|accesskeys|focus-order-semantics|frame-focusable-content|aria-hidden-focus)$/],
  ['form', /^(label|select-name|form-field-multiple-labels|autocomplete-valid|aria-(input|toggle)-field-name)|^label-/],
  ['title', /^(document-title|frame-title)/],
  ['name', /^(button|link|input-button|summary|aria-[a-z-]+)-name$/],
  ['heading', /heading/],
  ['landmark', /^(region|bypass|skip-link|landmark-)/],
  ['language', /lang/],
  ['zoom', /^(meta-viewport|css-orientation-lock|avoid-inline-spacing)/],
  ['target', /^target-size$/],
  ['media', /^(video-|audio-|no-autoplay|blink|marquee|meta-refresh)/],
  ['structure', /^(list|listitem|definition-list|dlitem|table|td-|th-|scope-attr|empty-table-header)/],
  ['aria', /^(aria-|presentation-role|duplicate-id-aria)/],
];

/** The kind of problem a rule speaks about: a key of `a11y.family`. */
export const familyOf = (rule) => FAMILIES.find(([, re]) => re.test(rule))?.[0] ?? 'generic';

/** What was said of each page, once per page (the two sizes usually agree). */
export function pageNotes(pages) {
  const seen = new Map();
  for (const p of pages ?? []) {
    const kind = p.outcome !== 'ok' ? 'skipped' : p.signIn ? 'signIn' : p.landed ? 'landed' : null;
    if (!kind) continue;
    const key = `${p.page}|${kind}|${p.outcome}`;
    if (seen.has(key)) seen.get(key).sizes.push(p.size);
    else seen.set(key, { page: p.page, kind, outcome: p.outcome, detail: p.detail ?? p.landed ?? '', sizes: [p.size] });
  }
  return [...seen.values()];
}

/** The text box as the list of pages it says. */
export const pagesOf = (text) => String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

/** Why a check did not run, as `{ text, detail }`; null without an error. */
export function a11yErrorOf(error, t) {
  if (!error) return null;
  const known = t[error.code];
  const text = String(known ?? t.unknown).replace('{detail}', error.detail ?? '');
  // The refusals of the list say it all; a failure of the tools keeps its line.
  const said = known && !['a11y_tools', 'a11y_no_browser'].includes(error.code);
  return { text, detail: said ? null : error.message ?? null };
}
