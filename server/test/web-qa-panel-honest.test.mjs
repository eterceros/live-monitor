import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import en from '../../web/src/i18n/strings/en.js';
import es from '../../web/src/i18n/strings/es.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';
import { qaNoteKey } from '../../web/src/components/qaNote.js';

// The Browser QA panel must not present «the triage saw no UI» when QA is
// forced or when the triage was never told of servers to run, must not claim
// «it runs anyway» under an error that says it did not, and must say why the
// «Run Browser QA» button was refused. The decision is `qaNoteKey` (pure, run
// here); the panel's markup is only checked for using it.

const WEB = path.resolve(import.meta.dirname, '..', '..', 'web');
const panel = readFileSync(path.join(WEB, 'src', 'components', 'BrowserQaPanel.jsx'), 'utf8').replace(/\r\n/g, '\n');
const CODES = ['qa_no_stack', 'qa_stack_unknown', 'qa_invalid_recipe', 'qa_no_plan', 'qa_no_ui', 'qa_forced_no_steps'];

test('the new texts exist in the four languages, translated', () => {
  for (const [lang, s] of Object.entries({ en, es, fr, de })) {
    const qa = s.card.qa;
    for (const key of ['noUi', 'noUiUnchecked', 'forcedNote']) assert.equal(typeof qa[key], 'string', `${lang}.${key}`);
    for (const code of CODES) assert.ok(qa.errors?.[code], `${lang}.errors.${code}`);
    if (lang !== 'es') {
      assert.notEqual(qa.noUiUnchecked, es.card.qa.noUiUnchecked, lang);
      for (const code of CODES) assert.notEqual(qa.errors[code], es.card.qa.errors[code], `${lang}.errors.${code}`);
    }
  }
  assert.match(es.card.qa.noUiUnchecked, /no pudo comprobar/);
});

test('qaNoteKey: no note without a stored «no UI»', () => {
  assert.equal(qaNoteKey(null, { forced: false }), null);
  assert.equal(qaNoteKey({ ui: true }, { forced: true, triageCouldTell: false }), null);
});

test('qaNoteKey: a triage that could not tell says so, forced or not, error or not', () => {
  for (const forced of [false, true]) {
    for (const error of [null, { text: 'x' }]) {
      assert.equal(qaNoteKey({ ui: false }, { forced, triageCouldTell: false, error }), 'noUiUnchecked', JSON.stringify({ forced, error }));
    }
  }
});

test('qaNoteKey: forced says «it runs anyway» only while no error says it did not', () => {
  assert.equal(qaNoteKey({ ui: false }, { forced: true, triageCouldTell: true, error: null }), 'forcedNote');
  assert.equal(qaNoteKey({ ui: false }, { forced: true, triageCouldTell: true, error: { text: 'refused' } }), null);
  // Older answers without the field are read as «it could tell».
  assert.equal(qaNoteKey({ ui: false }, { forced: true, error: null }), 'forcedNote');
});

test('qaNoteKey: not forced, the triage\'s own verdict', () => {
  assert.equal(qaNoteKey({ ui: false }, { forced: false, triageCouldTell: true }), 'noUi');
});

test('the panel uses qaNoteKey with the error, and shows a refusal translated by its code', () => {
  // The click's own error while fresh, else the reason stored on the task by a
  // pass that had already cleared the earlier results (it survives a reload).
  assert.match(panel, /const shownError = error \?\? qaRunErrorOf\(qa, t\.card\.qa\.errors\);/);
  assert.match(panel, /const noteKey = qaNoteKey\(qa, \{ forced, triageCouldTell: info\?\.triageCouldTell, error: shownError \}\);/);
  assert.match(panel, /\{shownError && !busy && \(/);
  assert.match(panel, /\{noteKey && <p className="muted">\{t\.card\.qa\[noteKey\]\}<\/p>\}/);
  assert.doesNotMatch(panel, /t\.card\.qa\.noUi\b/, 'the verdict is only shown through qaNoteKey');
  assert.match(panel, /setError\(qaRunErrorOf\(\{ runError: \{ code: e\.data\?\.code, message: e\.message \} \}, t\.card\.qa\.errors\)\);/);
});
