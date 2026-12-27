// «Listen» in the Browser QA and Demo panels, and the page's one voice. What
// is read is pure (components/panelSpeech.js); who holds the voice is pure
// (speechOwner.js); the wiring is read from the sources.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import en from '../../web/src/i18n/strings/en.js';
import es from '../../web/src/i18n/strings/es.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';

const speech = await import('../../web/src/components/panelSpeech.js');
const owner = await import('../../web/src/speechOwner.js');
const { toUtterances } = await import('../../web/src/voice.js');
const src = (p) => readFileSync(new URL(`../../web/src/${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('a step: what, «should show», what is expected and the note, each its own block', () => {
  const step = { id: 's1', what: 'Open the settings page', expect: 'The list of projects appears' };
  assert.deepEqual(speech.stepBlocks(step, { note: 'La lista apareció en 2 s.' }, { expectLabel: 'Debe verse' }),
    ['Open the settings page', 'Debe verse', 'The list of projects appears', 'La lista apareció en 2 s.']);
  assert.deepEqual(speech.stepBlocks({ id: 's2', what: 'Click' }, null, { expectLabel: 'Debe verse' }), ['Click'], 'no label without an expectation');
  // Separate blocks are detected separately: the English step is not read with the Spanish note's voice.
  const langs = toUtterances(speech.stepBlocks(step, { note: 'La página de ajustes mostró la lista de proyectos con todos los datos.' }), 'es').map((u) => u.lang);
  assert.ok(langs.includes('en') && langs.includes('es'), JSON.stringify(langs));
});

test('a scenario reads its title and then its steps; the verdict its line and the summary', () => {
  const steps = [{ id: 'a', what: 'One' }, { id: 'b', what: 'Two', expect: 'Done' }];
  const byStep = new Map([['b', { note: 'ok' }]]);
  assert.deepEqual(speech.scenarioBlocks('Login', steps, byStep, { expectLabel: 'Should show' }), ['Login', 'One', 'Two', 'Should show', 'Done', 'ok']);
  assert.deepEqual(speech.verdictBlocks('All steps passed', '  '), ['All steps passed']);
  assert.deepEqual(speech.verdictBlocks('2 steps fail', 'The save button does nothing.'), ['2 steps fail', 'The save button does nothing.']);
});

test('demo sections: split at ## outside code fences, the intro kept, the markdown intact', () => {
  const md = 'Intro line.\n\n## Preparación\n\nHaz esto.\n\n```sh\n## not a heading\n```\n\n## Pasos\n\n1. Abre.\n';
  const s = speech.demoSections(md);
  assert.deepEqual(s.map((x) => x.title), ['', 'Preparación', 'Pasos']);
  assert.match(s[1].text, /^## Preparación\n\nHaz esto\.\n\n```sh\n## not a heading\n```$/);
  assert.deepEqual(speech.sectionBlocks(s[2]), ['Pasos', '1. Abre.']);
  assert.deepEqual(speech.demoBlocks(md).slice(0, 3), ['Intro line.', 'Preparación', speech.sectionBlocks(s[1])[1]]);
  assert.deepEqual(speech.demoSections(''), []);
  assert.deepEqual(speech.demoSections(null), []);
});

test('one voice per page: a new owner silences the previous one, once', () => {
  const log = [];
  const a = { silence: () => log.push('a'), speaking: () => true };
  const b = { silence: () => log.push('b'), speaking: () => false };
  owner.claimVoice(a);
  assert.equal(owner.voiceOwner(), a);
  assert.equal(owner.someoneSpeaking(), true);
  owner.claimVoice(a);
  assert.deepEqual(log, [], 'claiming again is not silencing yourself');
  owner.claimVoice(b);
  assert.deepEqual(log, ['a'], 'the old queue is told to stop');
  owner.releaseVoice(a);
  assert.equal(owner.voiceOwner(), b, 'a stale owner cannot release the new one');
  owner.releaseVoice(b);
  assert.equal(owner.voiceOwner(), null);
  assert.equal(owner.someoneSpeaking(), false);
});

test('useSpeech: claims the voice, and the callbacks of a cancelled sentence are disowned', () => {
  const s = src('useSpeech.js');
  assert.match(s, /import \{ claimVoice, releaseVoice, someoneSpeaking, voiceOwner \} from '\.\/speechOwner\.js';/);
  const speakBody = s.slice(s.indexOf('const speak = useCallback'), s.indexOf('}, [next]);'));
  assert.match(speakBody, /claimVoice\(me\.current\);/);
  assert.match(s, /utterance\.onend = \(\) => \{ if \(current\(\)\) next\(\); \};/);
  assert.match(s, /me\.current\.silence = \(\) => \{\n\s*gen\.current \+= 1;\n\s*queue\.current = \[\];/);
  assert.match(s, /if \(mine && speechSupport\(\)\) window\.speechSynthesis\.cancel\(\);/, 'a stop elsewhere does not cut another owner');
});

test('ListenButton lives in its own file, takes blocks, and the panels use it through DialogVoice', () => {
  const lb = src('components/ListenButton.jsx');
  assert.match(lb, /export default function ListenButton\(\{ voice, id, text = null, blocks = null,/);
  assert.match(lb, /voice\.replay\(id, said\)/);
  const qd = src('components/QuestionDialog.jsx');
  assert.match(qd, /import ListenButton from '\.\/ListenButton\.jsx';/);
  assert.doesNotMatch(qd, /function ListenButton/);
  assert.match(src('components/DialogVoice.jsx'), /stopOnEscape/);
  const qa = src('components/BrowserQaPanel.jsx');
  assert.match(qa, /<DialogVoice stopOnEscape boardLang><QaPanelBody \{\.\.\.props\} \/><\/DialogVoice>/);
  assert.match(qa, /blocks=\{verdictBlocks\(verdictText, results\.summary\)\}/);
  assert.match(qa, /blocks=\{scenarioBlocks\(group\.title, group\.steps, byStep, speechLabels\)\}/);
  assert.match(qa, /blocks=\{stepBlocks\(step, r, speechLabels\)\}/);
  const demo = src('components/DemoPanel.jsx');
  assert.match(demo, /<DialogVoice stopOnEscape boardLang><DemoPanelBody \{\.\.\.props\} \/><\/DialogVoice>/);
  assert.match(demo, /blocks=\{demoBlocks\(resolved\)\}/);
  assert.match(demo, /blocks=\{sectionBlocks\(section\)\}/);
});

test('the date and time, chat style: QA run and demo steps', () => {
  const stamp = src('components/Stamp.jsx');
  assert.match(stamp, /export function DateStamp\(/);
  assert.match(stamp, /\{day\} · \{hour\}/, 'the date stays on the line');
  assert.match(src('components/BrowserQaPanel.jsx'), /<DateStamp ts=\{qa\.ranAt\} \/>/);
  const demo = src('components/DemoPanel.jsx');
  assert.match(demo, /<DateStamp ts=\{writtenAt\} \/>/);
  assert.match(demo, /setWrittenAt\(r\.demoStepsAt \?\? null\)/);
});

test('the new texts exist in the four languages, translated', () => {
  const keys = { qa: ['listenVerdict', 'listenScenario', 'listenStep', 'expectLabel'], demo: ['listenAll', 'listenSection', 'listenIntro', 'writtenAt'] };
  for (const [lang, s] of Object.entries({ en, es, fr, de })) {
    for (const [area, list] of Object.entries(keys)) {
      for (const k of list) {
        assert.equal(typeof s.card[area][k], 'string', `${lang}.card.${area}.${k}`);
        if (lang !== 'en') assert.notEqual(s.card[area][k], en.card[area][k], `${lang}.card.${area}.${k}`);
      }
    }
    assert.match(s.card.qa.listenScenario, /\{title\}/, lang);
    assert.match(s.card.qa.listenStep, /\{id\}/, lang);
  }
});

test('demo sections: a longer fence closes only on an equal or longer run of the same character', () => {
  const md = '## Uno\n\n````md\n```\n## not a heading\n```\n````\n\n## Dos\n\n~~~~\n~~~\n## still code\n~~~~~\n\n## Tres\n';
  assert.deepEqual(speech.demoSections(md).map((x) => x.title), ['Uno', 'Dos', 'Tres']);
  assert.deepEqual(speech.demoSections('## A\n```\n````\n## B\n').map((x) => x.title), ['A', 'B'], 'a longer run closes a shorter fence');
  assert.deepEqual(speech.demoSections('## A\n````\n```\n## in code\n````\n## B\n').map((x) => x.title), ['A', 'B'], 'a shorter run does not close a longer one');
  assert.deepEqual(speech.demoSections('## A\n```\n~~~\n## in code\n```\n## B\n').map((x) => x.title), ['A', 'B'], 'another character does not close it');
});

test('each screenshot and video says when it was taken (takenAt), chat style; a video as its recording time', () => {
  const qa = src('components/BrowserQaPanel.jsx');
  assert.match(qa, /const taken = \(e\) => \(parseTs\(e\.takenAt\)/, 'nothing for a file with no (or no valid) stamp');
  assert.match(qa, /\{e\.kind === 'video' \? t\.card\.qa\.recordedAt : t\.card\.qa\.takenAt\} <DateStamp ts=\{e\.takenAt\} \/>/);
  assert.match(qa, /<img src=\{url\(e\.path\)\} alt=\{e\.name\} loading="lazy" \/>\n\s*<\/button>\n\s*\{taken\(e\)\}/, 'under each screenshot');
  assert.match(qa, /\{caption\}\n\s*\{taken\(e\)\}\n\s*<\/figure>/, 'under each video');
  for (const [lang, s] of Object.entries({ en, es, fr, de })) {
    for (const k of ['takenAt', 'recordedAt']) {
      assert.equal(typeof s.card.qa[k], 'string', `${lang}.${k}`);
      if (lang !== 'en') assert.notEqual(s.card.qa[k], en.card.qa[k], `${lang}.${k}`);
    }
  }
});

test('panel speech falls back to the board\'s language; the question dialogs keep the chat\'s rule', () => {
  const dv = src('components/DialogVoice.jsx');
  assert.match(dv, /const say = \(blocks, unasked = false\) => speech\.speak\(blocks, \{ fallbackLang: boardLang \? locale\(\) : null, unasked \}\);/);
  assert.match(src('components/BrowserQaPanel.jsx'), /<DialogVoice stopOnEscape boardLang>/);
  assert.match(src('components/DemoPanel.jsx'), /<DialogVoice stopOnEscape boardLang>/);
  assert.match(src('App.jsx'), /<DialogVoice>/, 'App\'s dialogs: no boardLang');
  const sp = src('useSpeech.js');
  assert.match(sp, /toUtterances\(blocks, fallbackLang \?\? recognitionLang\(\)\.slice\(0, 2\)\.toLowerCase\(\)\)/);
  // A short label the detection cannot place takes the fallback it is given.
  assert.deepEqual(toUtterances(['Debe verse'], 'es').map((u) => u.lang), ['es']);
  assert.deepEqual(toUtterances(['Should show'], 'en').map((u) => u.lang), ['en']);
});

test('numbered-list markers are not read alone', async () => {
  const { speakable, sentences } = await import('../../web/src/voice.js');
  assert.equal(speakable('1. Abre la página.\n2. Pulsa Guardar.\n10) Cierra.'), 'Abre la página. Pulsa Guardar. Cierra.');
  assert.deepEqual(sentences('Abre la página. 2. Pulsa Guardar.'), ['Abre la página.', 'Pulsa Guardar.']);
  assert.deepEqual(sentences('Hay 2. Bien.'), ['Hay 2.', 'Bien.'], 'a number inside a sentence stays');
  assert.deepEqual(speech.demoBlocks('## Pasos\n\n1. Abre.\n2. Cierra.').flatMap((b) => toUtterances([b], 'es').map((u) => u.text)),
    ['Pasos', 'Abre.', 'Cierra.']);
});

test('list markers: only real ones go; numbers after «:» and years on wrapped lines are said', async () => {
  const { speakable, sentences } = await import('../../web/src/voice.js');
  assert.deepEqual(sentences('El puerto es: 5173'), ['El puerto es:', '5173']);
  assert.deepEqual(sentences('Fallan: 0.'), ['Fallan:', '0.']);
  assert.deepEqual(sentences('Quedan; 3.'), ['Quedan;', '3.']);
  assert.equal(speakable('El cambio llegó en\n2024. Fue bien.'), 'El cambio llegó en 2024. Fue bien.', 'a year on a hard-wrapped line');
  assert.equal(speakable('Se publicó en\n12. de mayo'), 'Se publicó en 12. de mayo', 'a paragraph is only interrupted by a list starting at 1');
  assert.equal(speakable('Texto\n1. Abre.\n2. Cierra.'), 'Texto Abre. Cierra.');
  assert.equal(speakable('1. uno\n   sigue\n2. dos'), 'uno sigue dos', 'an item\'s continuation line keeps the list going');
  assert.equal(speakable('## Pasos\n1. Abre.\n2. Cierra.'), 'Pasos Abre. Cierra.');
});
