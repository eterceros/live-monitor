import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import en from '../../web/src/i18n/strings/en.js';
import es from '../../web/src/i18n/strings/es.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';

// The web has no test runner: the Browser QA panel is read as text. What it
// must not do any more: present «the triage saw no UI» when QA is forced or
// when the triage was never told of servers to run, and swallow a refusal of
// the «Run Browser QA» button.

const WEB = path.resolve(import.meta.dirname, '..', '..', 'web');
const panel = readFileSync(path.join(WEB, 'src', 'components', 'BrowserQaPanel.jsx'), 'utf8').replace(/\r\n/g, '\n');
const CODES = ['qa_no_stack', 'qa_stack_unknown', 'qa_no_plan', 'qa_no_ui', 'qa_forced_no_steps'];

test('the new texts exist in the four languages, and differ from the Spanish where they should', () => {
  for (const [lang, s] of Object.entries({ en, es, fr, de })) {
    const qa = s.card.qa;
    for (const key of ['noUi', 'noUiUnchecked', 'forcedNote']) assert.equal(typeof qa[key], 'string', `${lang}.${key}`);
    for (const code of CODES) assert.ok(qa.errors?.[code], `${lang}.errors.${code}`);
    if (lang !== 'es') assert.notEqual(qa.noUiUnchecked, es.card.qa.noUiUnchecked, lang);
  }
  assert.match(es.card.qa.noUiUnchecked, /no pudo comprobar/);
});

test('forced: the forced note, never «no UI»; not forced: «no UI» only when the triage could tell', () => {
  assert.match(panel, /const forced = info\?\.browserQa === 'on';/);
  assert.match(panel, /qa\?\.ui === false && forced && \(\s*<p className="muted">\{t\.card\.qa\.forcedNote\}<\/p>/);
  assert.match(panel, /qa\?\.ui === false && !forced && \(\s*<p className="muted">\{info\?\.triageCouldTell === false \? t\.card\.qa\.noUiUnchecked : t\.card\.qa\.noUi\}<\/p>/);
  assert.equal((panel.match(/t\.card\.qa\.noUi\b/g) ?? []).length, 1, 'the old verdict is shown in one place only');
});

test('a refusal of the button is shown, translated by its code, with the server line as the detail', () => {
  assert.match(panel, /const known = t\.card\.qa\.errors\[e\.data\?\.code\];/);
  assert.match(panel, /setError\(known \? \{ text: known, detail: e\.message \} : \{ text: e\.message, detail: null \}\)/);
  assert.match(panel, /<p className="sp-error" role="alert">\s*\{error\.text\}/);
  const index = readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'index.js'), 'utf8');
  const route = index.slice(index.indexOf("'/api/projects/:project/tasks/:issue/qa/run'"));
  assert.match(route.slice(0, 600), /res\.status\(e\.status \?\? 400\)\.json\(errorBody\(e\)\)/, 'the route sends the code along');
});
